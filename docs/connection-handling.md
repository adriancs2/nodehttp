# How nodehttp Handles Connections

*...and how the Node.js event loop affects your web app under load.*

[<- Back to README](../README.md)

---

## Contents

1. [The short version](#1-the-short-version)
2. [The cast: who does what](#2-the-cast-who-does-what)
3. [A day in the life of a connection](#3-a-day-in-the-life-of-a-connection)
4. [Measured: what the event loop buys you](#4-measured-what-the-event-loop-buys-you)
5. [What the event loop does not do](#5-what-the-event-loop-does-not-do)
6. [Two traps unique to a single-threaded event loop](#6-two-traps-unique-to-a-single-threaded-event-loop)
7. [Building your own dam (backpressure and limits)](#7-building-your-own-dam-backpressure-and-limits)
8. [How a server collapses from the inside out](#8-how-a-server-collapses-from-the-inside-out)
9. [The fix: long work becomes a background job](#9-the-fix-long-work-becomes-a-background-job)
10. [Questions that come up](#10-questions-that-come-up)
11. [Tuning cheat sheet](#11-tuning-cheat-sheet)

---

## 1. The short version

* `nodehttp` runs on Node.js's built-in `node:http` / `node:https` servers (`llhttp` C parser + the **libuv** event loop: IOCP on Windows, `epoll` on Linux, `kqueue` on macOS).
* There is **no HTTP worker thread pool**. **One JavaScript event-loop thread** handles every socket, parses incoming headers, collects request bodies, and runs your handler (`onRequest`).
* Because the OS kernel watches all open sockets through libuv, **idle keep-alive connections and slow-trickling clients cost 0 extra threads**. 1,500 idle browser connections add zero threads to the process.
* Unlike `rusthttp`, `zighttp`, or `pythonhttp` (which put a fixed worker-thread pool in front of your handler as an automatic **dam**), an event loop has **two opposite properties** you must respect:
  1. **Blocking synchronous code freezes every visitor at once**, because all requests share one JavaScript thread.
  2. **Async `await` work has no built-in concurrency dam**: if 2,000 requests hit a slow database query at once, Node will happily start all 2,000 in parallel unless you cap concurrency yourself.
* If your server slows down under load, the fix is almost always inside your app: keep synchronous code fast, cap concurrency to databases and external APIs, and move tasks longer than 5 to 10 seconds to a background job.

---

## 2. The cast: who does what

```text
                     +--------------------------------------------------+
 browsers --connect->|  NODE:HTTP / HTTPS   accepts TCP/TLS sockets,    |
                     |  (libuv + llhttp)    enforces maxConnections,    |
                     |                      parses HTTP/1.1 heads       |
                     +------------------------+-------------------------+
                                              v
                     +--------------------------------------------------+
                     |  ADAPTER LAYER       strict RFC 9112 checks,     |<---------+
                     |  (adapter.js)        async body read with size   |          |
                     |                      & slow-upload rate limits   |          |
                     +------------------------+-------------------------+          | keep-alive:
                                              | complete request ready             | socket stays
                                              v                                    | on libuv
                     +--------------------------------------------------+          | (0 threads)
                     |  EVENT LOOP (1 JS    HttpContext.run() via       |----------+
                     |  thread) + YOUR      AsyncLocalStorage -> runs   |
                     |  HANDLER             sync or async onRequest()   |
                     +------------------------+-------------------------+
                                              | (optional: async fs / crypto)
                                              v
                     +--------------------------------------------------+
                     |  LIBUV THREAD POOL   internal background threads |
                     |  (4 by default)      for async fs, DNS, crypto   |
                     +--------------------------------------------------+
```

| Who | Threads | Job |
|---|---|---|
| **libuv + `llhttp`** (`node:http` / `node:https`) | 1 main event loop (+ internal OS/V8 threads) | Accepts TCP/TLS connections, watches all idle and active sockets via IOCP/`epoll`/`kqueue`, parses HTTP/1.1 request heads, and manages keep-alive timers. |
| **Adapter & Request Pipeline** (`src/server/http-server.js`, `src/server/adapter.js`) | Runs on the event loop | Enforces global `maxConnections` across all listeners, runs strict RFC 9112 checks (`checkRequest`), collects the request body with size/timeout/min-rate guards (`readBody`), and streams responses in 64 KB pieces with backpressure (`_sinkFor`). |
| **Per-request Context** (`src/web/context.js`) | Zero extra threads | Uses Node's `AsyncLocalStorage` (`HttpContext.run`) so ambient `Request.*`, `Response.*`, and `HttpContext.current` stay isolated per request even when hundreds of `async` handlers are interleaved on the same JS thread. |
| **Your handler** | Runs on the 1 JS event-loop thread | Plain synchronous or `async` JavaScript: `function onRequest(ctx)` or `async function onRequest()`. |

In everyday terms: instead of a government office with 64 clerks, `nodehttp` is **one very fast clerk** juggling many folders on one desk. While a folder is waiting for the client to finish writing, or waiting for the database to answer an `await`, the clerk sets that folder aside and immediately serves the next person. Everything flies as long as the clerk never gets stuck doing heavy manual math on one folder, and as long as the clerk doesn't send 2,000 requests at once to a back-office database that can only handle 50.

---

## 3. A day in the life of a connection

### Example 1: a visitor clicks around, then leaves

```text
time      what happens                                           who holds the connection
-------   ----------------------------------------------------   ------------------------
0.000 s   Browser connects. Global maxConnections checked.       libuv event loop
0.002 s   Browser sends "GET /products". llhttp parses head.     libuv + adapter.js
0.002 s   checkRequest() passes, readBody() resolves (empty).    JS event loop
0.002 s   HttpContext.run() calls your handler. Handler awaits   suspended in AsyncLocalStorage
          a 3 ms DB query; JS thread serves other visitors.      (JS thread is free!)
0.005 s   DB answers, handler writes response, complete()        JS event loop -> socket
          flushes in 64 KB pieces.
0.005 s   Keep-alive: socket returns to libuv idle watch.        libuv (0 extra threads)
          ... user reads page for 4 seconds ...                  libuv
4.005 s   User clicks "GET /products/42". Served the same way.   JS event loop -> libuv
          ... user closes tab without closing the socket ...     libuv
64.009 s  keepAliveTimeoutMs (60 s) passes: Node closes socket.  closed
```

The JavaScript thread spent **less than 1 ms** of actual CPU time on this connection over more than a minute.

### Example 2: a client that never speaks

Someone opens a TCP connection and sends nothing. It sits in libuv's socket table until `requestHeadersTimeoutMs` (default 30 s, checked every 250 ms to 5 s via `connectionsCheckingInterval`) expires. `HttpServer._onClientError` detects `bytesRead === 0` and destroys the socket silently. **No handler runs, and no extra thread is used.**

### Example 3: a client that speaks very slowly (slowloris)

* **Slow headers:** If the full header block does not arrive within `requestHeadersTimeoutMs` (30 s), Node fires `clientError` (`ERR_HTTP_REQUEST_TIMEOUT`) and `nodehttp` replies with `408 Request Timeout` and closes the socket (with a 500 ms linger timer before `destroy()` so the client receives the response instead of a TCP reset).
* **Slow body:** `readBody()` enforces both an idle gap limit (`bodyReadTimeoutMs`, 30 s) and a minimum average upload speed (`minRequestBodyBytesPerSecond`, 240 B/s after `minDataRateGracePeriodMs`, 5 s). A trickling upload gets `408 Request Timeout`.
* **Slow download (backpressure):** `_sinkFor()` writes responses in **64 KB pieces** (`SEND_PIECE = 64 * 1024`). If the client stops reading and Node's kernel send buffer fills up, `res.write()` returns `false` and `nodehttp` waits for `drain` up to `sendTimeoutMs` (60 s). If the client stays stalled, the socket is destroyed so response buffers cannot grow without bound in RAM.

---

## 4. Measured: what the event loop buys you

Measured on the same 4-core / 8-thread Windows test machine (`Intel i7-4770S`, Node.js `v26.13.0`, `httpsuite` benchmark):

| Scenario | Throughput | Avg / p99 | Process Threads | Process RAM | Errors |
|---|---:|---:|---:|---:|---:|
| **Keep-Alive Throughput** (`GET /hello`, 32 conns) | 17,664 req/s | 1.83 ms / 4.31 ms | 12 | 124.0 MB | 0 |
| **Static File Serving** (`GET /static/site.css`, 32 conns) | 3,365 req/s | 9.55 ms / 14.88 ms | 16 | 110.1 MB | 0 |
| **Blocking / Slow Handler Burst** (`GET /slow?ms=15`, 128 clients) | 3,944 req/s | 31.74 ms / 46.45 ms | 12 | 110.7 MB | 0 |
| **Idle Keep-Alive Flood** (1,500 idle + 50 active on `/hello`) | 16,472 req/s | p99 9.97 ms | **12 (+0)** | 76.8 MB (+36.3) | 0 |

Two things stand out in those numbers:

1. **Idle connections are almost free:** Adding **1,500 idle keep-alive sockets** added **+0 OS threads** and barely moved active throughput (`17,664` -> `16,472 req/s`).
2. **High-concurrency async waits scale effortlessly:** With 128 concurrent clients each waiting 15 ms, `nodehttp` delivered **3,944 req/s** at 46 ms p99 using only 12 threads, matching `rusthttp` (3,986 req/s on 70 threads) and `cshttp` (4,104 req/s on 153 threads).

---

## 5. What the event loop does not do

The event loop makes **waiting** cheap (idle sockets, slow networks, async I/O). It does **not** make real work faster, and it does **not** multiply your CPU cores:

* **CPU-bound JavaScript runs on 1 core:** One JavaScript thread can only execute one instruction at a time. A 50 ms JSON-crunching or PDF-building function limits the entire process to `1 / 0.05 = 20 req/s`, no matter how many CPU cores your server has.
* **Downstream systems still have hard limits:** Even if `nodehttp` can accept 10,000 concurrent async requests, a database with 50 connections still finishes at most 50 queries at a time.

**Opening the front gate wider does not make slow work finish sooner.** The event loop decides how many people can *wait* cheaply. Your CPU, database, and external APIs still decide how fast they are *served*.

---

## 6. Two traps unique to a single-threaded event loop

### Trap 1: Blocking the event loop

In `rusthttp`, `zighttp`, or `pythonhttp`, a handler that runs a slow synchronous function ties up **1 of 64 workers**; the other 63 keep serving everyone else.

In `nodehttp`, a synchronous function that takes 200 ms ties up **the only JavaScript thread**:

```text
  0 ms: Request A calls fs.readFileSync(hugeFile) or a heavy CPU loop (200 ms)
  1 ms: Request B arrives ("GET /health")   -> stuck waiting
  5 ms: Request C arrives ("GET /home")     -> stuck waiting
200 ms: Request A finishes                  -> only NOW can B and C start
```

Common causes of event-loop blocking in Node.js:
* Large `fs.readFileSync` / `fs.writeFileSync` calls inside hot request handlers
* Synchronous crypto (`crypto.scryptSync`, `crypto.pbkdf2Sync`) instead of async versions (`crypto.scrypt`)
* Huge `JSON.parse` / `JSON.stringify` payloads or heavy image/PDF/zip processing on the main thread
* Catastrophic regex backtracking on untrusted input

### Trap 2: Unbounded async fan-in (no automatic dam)

Suppose an async endpoint calls a slow database query or external API that takes 5 seconds, and requests arrive at 40 per second:

```text
  capacity of DB/API:   10 requests/sec
  arriving:             40 requests/sec
  backlog growth:       +30 requests every second

  after 10 s:   300 async handlers all running at once inside your app
  after 60 s: 1,800 async handlers all running at once inside your app
```

Because `nodehttp` does not have a 64-worker thread pool standing in front of your handler, **all 1,800 requests enter your application code simultaneously**. Every one of them holds its request body buffer in RAM, opens or waits on a database connection, and hammers the external API until something times out or runs out of memory.

---

## 7. Building your own dam (backpressure and limits)

Because Node's event loop accepts async work so readily, **you** decide where the dam sits:

1. **Global socket spillway (`maxConnections`):** Built into `nodehttp` (default `10,000` across all HTTP and HTTPS listeners combined). Excess TCP connections are destroyed immediately before allocating request state.
2. **Memory limits per request:** `maxRequestBodySize` (default 30 MB) caps how much RAM each upload can hold, since `nodehttp` buffers request bodies in memory. Lower this (e.g. `2 * 1024 * 1024`) on endpoints or apps that do not need large uploads.
3. **Database connection pool:** Always use a bounded pool (e.g. 20 to 64 connections) with a short acquire timeout so excess requests fail fast with `503` instead of piling up forever.
4. **In-app concurrency semaphore for expensive async routes:** For heavy endpoints (PDF export, AI API calls, third-party webhooks), cap how many may run at once and answer `503 Service Unavailable` immediately when the cap is full:

```js
let inFlight = 0;
const MAX_CONCURRENT = 16;

async function handleExpensiveApi() {
  if (inFlight >= MAX_CONCURRENT) {
    Response.statusCode = 503;
    Response.setHeader('Retry-After', '5');
    Response.write('Server busy, please try again shortly.');
    return;
  }
  inFlight++;
  try {
    const result = await callSlowUpstream();
    Response.contentType = 'application/json';
    Response.write(JSON.stringify(result));
  } finally {
    inFlight--;
  }
}
```

A fast `503` in 1 millisecond protects every other route on your server.

---

## 8. How a server collapses from the inside out

When a server accepts more work than its CPU, database, or upstream API can finish, failure feeds on itself:

```text
   1. App slows down (blocked event loop, saturated DB pool, or rate-limited API)
        |
        v
   2. Requests take longer -> more async handlers stay in memory at once
        |
        v
   3. Browser spins with no feedback -> users hit Refresh; clients retry automatically
        |
        v
   4. More requests arrive while the server still finishes abandoned work
        |
        +-----> back to 1, worse every cycle (congestive collapse)
```

Capping concurrency (section 7) and moving slow work out of HTTP requests (section 9) breaks this loop at step 2.

### Diagnosing a slowdown

| Symptom | Where to look |
|---|---|
| Single CPU core pegged at 100%, all routes slow (even `/health`) | Synchronous CPU work or sync file/crypto calls blocking the event loop |
| CPU low, memory growing, requests timing out | Unbounded async requests waiting on a slow DB query (missing index?) or external API |
| RAM spikes during uploads | Large concurrent uploads buffered in memory; lower `maxRequestBodySize` or cap upload concurrency |
| Only one route is slow | Profile that handler or its downstream query |

---

## 9. The fix: long work becomes a background job

**Rule of thumb:** If a task predictably takes longer than **5 to 10 seconds** (report generation, bulk exports, image/video processing, multi-step API workflows), do not run it inside an HTTP request. Split it into three layers:

```text
 browser                    HTTP handler (microseconds)       background runner
 -------                    ---------------------------       -----------------
 POST /export/start  -----> create job #17 in tracker
                            enqueue #17 (bounded queue) ----> runs the 10 s job
 <-- 202 {"id":17}          returns immediately               (or in worker_threads
 connection free                                               if CPU-heavy)

 every 2 s:
 GET /export/status?id=17 -> read tracker #17                 updates progress 35% -> 70%
 <-- {"progress":35}         returns in microseconds
```

A working example is included in [`examples/demo/engine/task-tracker.js`](../examples/demo/engine/task-tracker.js), which uses `WebApp.backgroundWork(async (signal) => ...)`:

* `WebApp.backgroundWork` tracks pending jobs so graceful shutdown (`SIGINT` / `SIGTERM`) signals `signal.aborted` and waits for running jobs within `shutdownTimeoutMs` (30 s).
* **Important:** `WebApp.backgroundWork` runs on the same event loop and does not limit how many jobs run at once. For heavy **I/O** jobs, pair it with a bounded concurrency limit (e.g. max 4 running, max 100 queued, `503` when full). For heavy **CPU** jobs, offload the computation to a fixed pool of `node:worker_threads` so it never blocks the HTTP event loop.

### Housekeeping

* Expire finished jobs from an in-memory `Map` (for example after 10 minutes), or memory will grow forever.
* Verify the job's owner (session / user ID) on every status check.
* Use a database table instead of an in-memory `Map` if jobs must survive restarts or be shared across processes.

---

## 10. Questions that come up

### "Can I write synchronous handlers in `nodehttp`?"

Yes! Fast synchronous handlers (rendering HTML templates, reading small cached data, simple routing) are completely fine and even slightly faster than `async` functions because they avoid Promise allocation. Just avoid **long** synchronous operations (disk I/O on large files, slow crypto, heavy CPU loops) inside them.

### "How does `nodehttp` handle SSE (Server-Sent Events) or long-lived streaming?"

This is where `nodehttp`'s event-loop architecture actually shines compared to thread-pool servers like `rusthttp`, `zighttp`, or `pythonhttp`. Calling `await Response.flush()` switches the response to `Transfer-Encoding: chunked`, and an open SSE stream holds **0 extra OS threads** while waiting between events. Just remember two things:

* Every open SSE stream still counts toward `maxConnections` (default 10,000).
* Send periodic keep-alive comments (`: ping\n\n`) and handle `Response.isClientConnected` (or socket close) so abandoned streams are cleaned up promptly.

### "How do I use all CPU cores on a multi-core server?"

One Node.js process runs JavaScript on **one CPU core**. To scale across multiple cores:

* **Recommended for web apps:** Run multiple `nodehttp` processes on different loopback ports (or via `node:cluster`) behind Nginx, Caddy, or IIS.
* **For occasional CPU-heavy tasks:** Offload just the heavy task to a fixed `node:worker_threads` pool while keeping a single `nodehttp` process.

### "How does graceful shutdown work?"

When `SIGINT` or `SIGTERM` arrives (or you call `await server.stop()`):

1. All listening sockets stop accepting new connections, and TLS reload timers are cleared.
2. Every currently idle socket (`_busy` count === 0) is closed immediately with `socket.destroySoon()`.
3. In-flight requests are allowed to finish; as each request's response closes and its socket's `_busy` count drops to 0, that socket closes cleanly.
4. Any socket still open when `shutdownTimeoutMs` (default 30 s) expires is destroyed.
5. Remaining shutdown time is given to `WebApp.initiateShutdown(...)`, which aborts the `AbortSignal` and awaits pending `WebApp.backgroundWork` tasks.

---

## 11. Tuning cheat sheet

| Situation | Recommendation |
|---|---|
| Normal website, fast sync or async handlers (< 100 ms) | Defaults are fine |
| Many idle keep-alive visitors (1,000+) | Defaults are fine: libuv holds idle sockets with 0 extra threads |
| Slow DB or external API calls | Always use `async`/`await` + a bounded DB pool or concurrency cap (section 7) |
| Heavy CPU work (PDFs, image processing, compression) | Offload to `node:worker_threads` or a background queue; never block the main JS thread |
| Any task > 5 to 10 seconds | Background job (`202`) + status polling (section 9) |
| Need to use all CPU cores on a multi-core machine | Run multiple `nodehttp` processes behind Nginx / Caddy / IIS (or `node:cluster`) |
| Large file uploads vs RAM budget | Tune `maxRequestBodySize` (default 30 MB); request bodies are held in RAM |
| Slowloris / slow-client hardening | Tune `requestHeadersTimeoutMs` (30 s), `bodyReadTimeoutMs` (30 s), `minRequestBodyBytesPerSecond` (240 B/s), `sendTimeoutMs` (60 s) |
| Behind Nginx / Caddy / IIS reverse proxy | Add proxy IP to `options.trustedProxies` (`WebApp.run` auto-trusts loopback when `PORT` / env binding is active) |
| Cap total open sockets lower | Lower `options.maxConnections` (default 10,000 across all listeners) |

---

[<- Back to README](../README.md)
