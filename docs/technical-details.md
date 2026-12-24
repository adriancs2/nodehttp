# Technical Details

This document describes what is inside `nodehttp`, how requests flow through the server, and what configuration limits and safeguards are built in.

---

## Architecture Overview

`nodehttp` is built directly on Node.js's standard library (`node:http`, `node:https`, `node:net`, `node:fs`, `node:path`, `node:async_hooks`, `node:stream`) with zero external dependencies.

- **Wire Parsing & Connections**: Handled by Node's built-in `node:http` and `node:https` servers, which use the `llhttp` HTTP/1.1 parser and libuv event loop for socket management, keep-alive, and pipelining.
- **Adapter Layer (`src/server/adapter.js`)**: Converts Node's `IncomingMessage` into the normalized request head, collects the request body while enforcing size and slow-client limits, and resolves `X-Forwarded-For` / `X-Forwarded-Proto` for configured `trustedProxies`.
- **Per-Request Context (`src/web/context.js`, `src/web/facades.js`)**: Uses `AsyncLocalStorage` (`HttpContext.run`) so static facades (`Request.*`, `Response.*`, `HttpContext.current`) work cleanly across both synchronous and `async` handlers.
- **Web Layer (`src/web/*`)**: Provides `HttpRequest`, `HttpResponse`, `HttpCookie`, `HttpCachePolicy`, `StaticFiles`, `MimeTypes`, `NameValues`, `multipart/form-data` parsing, and HTML/URL/JS encoders.

---

## Request Lifecycle

1. `node:http` / `node:https` parses the HTTP/1.1 request head via `llhttp`.
2. `HttpServer._onRequest()` checks `maxRequestsPerConnection` and constructs the request head and `HttpResponse`.
3. `readBody()` reads the request body, enforcing:
   - `maxRequestBodySize` (rejects with `413 Content Too Large`)
   - `bodyReadTimeoutMs` (rejects with `408 Request Timeout`)
   - `minRequestBodyBytesPerSecond` after `minDataRateGracePeriodMs` (rejects slow uploads with `408 Request Timeout`)
   - Early client disconnect (rejects with `400 Bad Request`)
4. `HttpContext.run(ctx, () => handler(ctx))` invokes the application handler.
5. `HttpResponseEndException` (from `Response.end()`) is caught silently; `HttpException` renders an error page with its status code; unhandled errors render `500 Internal Server Error` and invoke `options.onUnhandledException`.
6. `response.complete()` flushes headers and buffered/streamed body segments to Node's `ServerResponse`.

---

## ServerOptions & Defaults

Configure options via `WebApp.options` or `new ServerOptions()`:

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `parser.maxHeaderBytes` | `32768` (32 KB) | Passed to `node:http` `maxHeaderSize`. |
| `request.maxCollectionKeys` | `1000` | Max keys in query string, form, or uploaded files (`400` if exceeded). |
| `request.maxMultipartParts` | `1000` | Max parts in a `multipart/form-data` body (`400` if exceeded). |
| `request.maxMultipartHeaderBytes` | `16384` (16 KB) | Max header bytes per multipart part (`400` if exceeded). |
| `maxRequestBodySize` | `31457280` (30 MB) | Max request body bytes (`413` if exceeded). |
| `maxConnections` | `10000` | Max concurrent TCP connections (`server.maxConnections`). |
| `maxRequestsPerConnection` | `0` (unlimited) | Closes keep-alive connection after N requests when `> 0`. |
| `keepAliveTimeoutMs` | `60000` (60s) | Idle keep-alive timeout. |
| `requestHeadersTimeoutMs` | `30000` (30s) | Timeout waiting for complete request headers. |
| `bodyReadTimeoutMs` | `30000` (30s) | Idle timeout while reading request body. |
| `minRequestBodyBytesPerSecond` | `240` | Minimum average upload rate after grace period (`408` if slower). |
| `minDataRateGracePeriodMs` | `5000` (5s) | Grace period before enforcing `minRequestBodyBytesPerSecond`. |
| `tlsHandshakeTimeoutMs` | `10000` (10s) | TLS handshake timeout for `listenHttps`. |
| `shutdownTimeoutMs` | `30000` (30s) | Time `stop()` waits for active requests and background work. |
| `trustedProxies` | `[]` | Peer IPs allowed to supply `X-Forwarded-For` and `X-Forwarded-Proto`. |
| `serverHeader` | `null` | Optional `Server` response header (omitted when `null`). |
| `contentRoot` | Entry script dir | Base directory for `WebApp.mapPath()` and relative static folders. |
| `detailedErrors` | `false` | Include stack traces in `500` error pages (development only). |

---

## Response Buffering, Streaming & Static Files

- **Buffered by default**: `Response.write()` and `Response.binaryWrite()` buffer segments until the handler finishes, then send an exact `Content-Length`.
- **Chunked streaming**: Calling `await Response.flush()` or setting `Response.bufferOutput = false` sends headers early and switches to `Transfer-Encoding: chunked` on HTTP/1.1.
- **File streaming (`Response.transmitFile`)**: Streams files from disk in 64 KB chunks via `fs.createReadStream` with backpressure (`drain`), automatic MIME type lookup (`MimeTypes`), `ETag`, `Last-Modified`, `304 Not Modified`, `Accept-Ranges: bytes`, and single byte-range (`206` / `416` with `If-Range`).
- **Path-traversal protection**: `WebApp.mapPath()` and `StaticFiles.safeCombine()` reject `..` escapes, null bytes, backslashes, colons, control characters, and Windows trailing dots/spaces.

---

## Environment Port Binding & Graceful Shutdown

- **Environment ports**: When `WebApp.useEnvironmentPort` is `true` (default), `WebApp.run()` checks `ASPNETCORE_PORT`, `HTTP_PLATFORM_PORT`, `ASPNETCORE_URLS`, and `PORT` in order, and trusts loopback proxies (`127.0.0.1`, `::1`) when an environment binding is active.
- **Graceful shutdown**: `SIGINT` and `SIGTERM` trigger `server.stop()`, which stops accepting new connections, closes idle connections, waits up to `shutdownTimeoutMs` for in-flight requests, and then aborts and awaits all `WebApp.backgroundWork(signal => ...)` tasks.

---

## Module Layout

```text
src/
  index.js              Public exports
  webapp.js             WebApp facade: run, env bindings, mapPath, backgroundWork, encoders
  core/
    chars.js            RFC 9110/9112 character validation (header-injection guards)
    headers.js          HttpHeaders, HttpStatus, HttpDate, validateHeader
  server/
    http-server.js      node:http / node:https listeners, request pipeline, error pages, graceful stop
    adapter.js          IncomingMessage -> request head, body limits, trusted-proxy resolution
  web/
    request.js          HttpRequest (queryString, form, files, cookies, headers, bodyText/Bytes)
    response.js         HttpResponse (buffered, chunked, transmitFile, redirects, cookies)
    context.js          HttpContext (AsyncLocalStorage)
    facades.js          Static Request / Response accessors
    encoding.js         Percent-decoding, NameValues, HTML/URL/JS encoders
    header-value.js     Media types, parameters, RFC 8187 ext-values
    cookies.js          HttpCookie, HttpCookieCollection, SameSite
    multipart.js        multipart/form-data parser, HttpPostedFile, HttpFileCollection
    cache-policy.js     HttpCachePolicy, HttpCacheability
    static-files.js     MimeTypes, StaticFileOptions, StaticFiles
    options.js          ServerOptions, ServerBinding
    errors.js           HttpException, HttpResponseEndException
```
