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
2. `checkRequest()` refuses what `llhttp` tolerates but RFC 9112 does not, then closes the connection: repeated or invalid `Host` (`400`), fragments, userinfo or a relative target (`400`), `Transfer-Encoding` in HTTP/1.0 (`400`) or with codings other than `chunked` (`501`), HTTP/2.0 (`505`). Requests that `llhttp` itself refuses get `400`, `408`, `414`, `431`, `501`, or `505`. `CONNECT` gets `501`. After that, `HttpServer._onRequest()` checks `maxRequestsPerConnection` and constructs the request head and `HttpResponse`.
3. `readBody()` reads the request body, enforcing:
   - `maxRequestBodySize` (rejects with `413 Content Too Large`)
   - `bodyReadTimeoutMs` (rejects with `408 Request Timeout`)
   - `minRequestBodyBytesPerSecond` after `minDataRateGracePeriodMs` (rejects slow uploads with `408 Request Timeout`)
   - Early client disconnect (rejects with `400 Bad Request`)
4. `HttpContext.run(ctx, () => handler(ctx))` invokes the application handler.
5. `HttpResponseEndException` (from `Response.end()`) is caught silently; `HttpException` renders an error page with its status code; unhandled errors render `500 Internal Server Error`. Unhandled errors and any `HttpException` with status 500 or higher are also reported (see `onUnhandledException` below). If the headers were already sent, the connection is closed instead.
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
| `maxConnections` | `10000` | Max concurrent TCP connections over all listeners together; extra ones are closed. |
| `maxRequestsPerConnection` | `0` (unlimited) | Closes keep-alive connection after N requests when `> 0`. |
| `keepAliveTimeoutMs` | `60000` (60s) | Idle keep-alive timeout. |
| `requestHeadersTimeoutMs` | `30000` (30s) | Timeout waiting for complete request headers. |
| `bodyReadTimeoutMs` | `30000` (30s) | Idle timeout while reading request body. |
| `minRequestBodyBytesPerSecond` | `240` | Minimum average upload rate after grace period (`408` if slower). |
| `minDataRateGracePeriodMs` | `5000` (5s) | Grace period before enforcing `minRequestBodyBytesPerSecond`. |
| `sendTimeoutMs` | `60000` (60s) | Longest wait for the client to accept the next 64 KB of a response; then the connection is closed (`0` = never). |
| `tlsHandshakeTimeoutMs` | `10000` (10s) | TLS handshake timeout for `listenHttps`. |
| `tlsReloadIntervalMs` | `600000` (10 min) | How often `certFile` / `keyFile` are checked for a renewed certificate (`0` = never). |
| `shutdownTimeoutMs` | `30000` (30s) | Total time `stop()` may take: active requests first, then background work. |
| `trustedProxies` | `[]` | Peer IPs allowed to supply `X-Forwarded-For` and `X-Forwarded-Proto`. |
| `serverHeader` | `null` | Optional `Server` response header (omitted when `null`). |
| `contentRoot` | Entry script dir | Base directory for `WebApp.mapPath()` and relative static folders. |
| `detailedErrors` | `false` | Include stack traces in error pages (development only). |
| `onUnhandledException` | `null` | `(ctx, ex) => ...`, called for unhandled errors and `HttpException` with status 500 or higher. |
| `log` | `null` | `(message) => ...`, receives errors and diagnostics (TLS handshake failures, certificate reloads). |

When both `onUnhandledException` and `log` are `null`, those errors are written to `console.error`.

---

## Response Buffering, Streaming & Static Files

- **Buffered by default**: `Response.write()` and `Response.binaryWrite()` buffer segments until the handler finishes, then send an exact `Content-Length`.
- **Chunked streaming**: Calling `await Response.flush()` or setting `Response.bufferOutput = false` sends headers early and switches to `Transfer-Encoding: chunked` on HTTP/1.1.
- **File streaming (`Response.transmitFile`)**: Streams files from disk in 64 KB chunks via `fs.createReadStream` with backpressure (`drain`), automatic MIME type lookup (`MimeTypes`), `ETag`, `Last-Modified`, `304 Not Modified`, `Accept-Ranges: bytes`, and single byte-range (`206` / `416` with `If-Range`). It returns `false` when the file does not exist, its type is unknown, or its name starts with `.`.
  - Set `Response.contentType` first to send any file. `Cache-Control` then stays `private` unless you change it; otherwise files are sent as `public`.
  - The whole file is sent, without validators or ranges, when output was already written, the status is not `200`, or you set your own `ETag`, `Last-Modified`, `Accept-Ranges`, `Content-Range`, or `Content-Length` header.
- **Dot files**: `StaticFiles.tryServe()` does not serve files or folders whose name starts with `.` (such as `.git`), except `.well-known`. The Windows "hidden" attribute is not checked, because Node does not expose it.
- **Path-traversal protection**: Both helpers reject `..` segments, colons, null bytes and other control characters, and segments ending with a dot or space (which Windows strips).
  - `StaticFiles.safeCombine(folder, relativePath)` keeps a request path inside one folder and returns `null` when it is unsafe. It also rejects backslashes and empty segments. Use it (or `StaticFiles.tryServe()`) for paths that come from a URL.
  - `WebApp.mapPath(virtualPath)` maps a path under the application root and throws `HttpException` (`400`) when it is unsafe. Backslashes are treated as `/`. It does not know which of your folders are private.
  - `Response.transmitFile(path)` sends the physical path it is given, with no containment check. Pass it only paths built with one of the helpers above.

---

## Listening, HTTPS & Graceful Shutdown

- **Listening address**: `127.0.0.1` by default, so only the local machine can connect. Set `WebApp.address = '0.0.0.0'` before `WebApp.run()` to accept connections from other machines. `options.listenHttp(port)` and `options.listenHttps(port, tls)` use the same default; pass an address first to change it.
- **Dynamic port**: `WebApp.run(0, handler)` lets the operating system choose a free port. After `run()` resolves, `WebApp.port` holds the real port of the first listener and `server.localEndpoints` lists all of them.
- **HTTPS**: `WebApp.useHttps({ port, certFile, keyFile })` adds an HTTPS listener (default port `443`) to `WebApp.run()`. Relative paths start at the application root. `cert` and `key` accept PEM contents instead, and other properties are passed to `node:tls`. Bindings added with `WebApp.options.listenHttps()` are kept too. With either, `WebApp.run([], handler)` listens for HTTPS only.
- **Certificate renewal**: `certFile` and `keyFile` are re-read every `tlsReloadIntervalMs`, and a changed certificate is used for new connections without a restart. If the new files cannot be used, the old certificate stays active and the problem is reported once.
- **Environment ports**: When `WebApp.useEnvironmentPort` is `true` (default), `WebApp.run()` checks `ASPNETCORE_PORT`, `HTTP_PLATFORM_PORT`, `ASPNETCORE_URLS`, and `PORT` in order, and trusts loopback proxies (`127.0.0.1`, `::1`) when an environment binding is active. The environment port replaces the HTTP ports passed to `run()`; HTTPS listeners stay. `PORT` listens on all interfaces (`0.0.0.0`); `ASPNETCORE_PORT` and `HTTP_PLATFORM_PORT` listen on `127.0.0.1`; `ASPNETCORE_URLS` uses the host in the URL.
- **Graceful shutdown**: `SIGINT` and `SIGTERM` trigger `server.stop()`, which stops accepting new connections, closes idle connections, waits for in-flight requests, and then aborts and awaits all `WebApp.backgroundWork(signal => ...)` tasks. The whole stop takes at most `shutdownTimeoutMs`; whatever is still running then is abandoned. `WebApp.run()` installs these signal handlers. If you create an `HttpServer` yourself, call `server.stop()` yourself.

---

## Module Layout

```text
src/
  index.js              Public exports
  webapp.js             WebApp facade: run, useHttps, env bindings, mapPath, backgroundWork, encoders
  core/
    chars.js            RFC 9110/9112 character validation (header-injection guards)
    headers.js          HttpHeaders, HttpStatus, HttpDate, validateHeader
  server/
    http-server.js      node:http / node:https listeners, TLS reload, request pipeline, error pages, graceful stop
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
