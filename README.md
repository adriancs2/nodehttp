# @adriancs/nodehttp

![nodehttp: Node.js micro web framework and baseline library](https://raw.githubusercontent.com/adriancs2/nodehttp/main/docs/images/introduction-adriancs-nodehttp.jpg)

> **A small, lightweight, zero-dependency HTTP/1.1 micro web framework for Node.js. No build step. A practical web development baseline.**

---

## Quick Start

There are two easy ways to start:

### Option 1: Install from npm

```bash
npm install @adriancs/nodehttp
```

### Option 2: Include the source code directly

Because `nodehttp` has **zero dependencies**, installing from npm is not strictly necessary. It is just a small set of `.js` files. Copy the `src/` folder into your project (for example, as `nodehttp/`) and require it directly:

```js
const { WebApp, Request, Response } = require('./nodehttp');
```

No `package.json` or `node_modules` folder required. The examples below use the npm name, so with this option replace `require('@adriancs/nodehttp')` with `require('./nodehttp')`.

### Your first server

Create `server.js`:

```js
'use strict';

const { WebApp, Request, Response } = require('@adriancs/nodehttp');

// Listening Port: 8080
// http://localhost:8080/
WebApp.run(8080, onRequest);

function onRequest() {
  const path = Request.path.toLowerCase();

  switch (path) {
    case '/':
    case '/home':
      handleHome();
      return;
    case '/about':
      handleAbout();
      return;
    case '/contact':
      handleContact();
      return;
    default:
      handleNotFound();
      return;
  }
}

function handleHome() {
  const html = `
    <!DOCTYPE html>
    <html>
        <head>
            <title>hello</title>
        </head>
        <body>
            <h1>Welcome Home</h1>
            <a href="/">Home</a>
            <a href="/about">About</a>
            <a href="/contact">Contact</a>
        </body>
    </html>
  `;
  Response.write(html);
}

function handleAbout() {
  const html = `
    <!DOCTYPE html>
    <html>
        <head>
            <title>hello</title>
        </head>
        <body>
            <h1>About Us</h1>
            <a href="/">Home</a>
            <a href="/about">About</a>
            <a href="/contact">Contact</a>
        </body>
    </html>
  `;
  Response.write(html);
}

function handleContact() {
  const html = `
    <!DOCTYPE html>
    <html>
        <head>
            <title>Contact</title>
        </head>
        <body>
            <h1>Contact</h1>
            <a href="/">Home</a>
            <a href="/about">About</a>
            <a href="/contact">Contact</a>
        </body>
    </html>
  `;
  Response.write(html);
}

function handleNotFound() {
  const html = `
    <!DOCTYPE html>
    <html>
        <head>
            <title>404 Not Found</title>
        </head>
        <body>
            <h1>404 Not Found</h1>
            <a href="/">Home</a>
            <a href="/about">About</a>
            <a href="/contact">Contact</a>
        </body>
    </html>
  `;
  Response.statusCode = 404;
  Response.write(html);
}
```

Run it:

```bash
node server.js
```

Open `http://localhost:8080/` and your server is live. Handlers may be synchronous or `async`.

### Port and network access

- The server listens on `127.0.0.1`, so only your own machine can reach it. To accept connections from other machines or from outside a Docker container, set the address before `WebApp.run()`:

  ```js
  WebApp.address = '0.0.0.0';
  ```

- If the `PORT` environment variable is set (as many hosting platforms do), it **replaces** the port you pass to `WebApp.run()` and the server listens on all interfaces. Set `WebApp.useEnvironmentPort = false` to turn this off.

There are four ways to choose the port:

| Way | How |
| :--- | :--- |
| In code | `WebApp.run(8080, onRequest)` |
| Config file | `WebApp.run(require('./config.json').port, onRequest)` |
| Assigned by the host or reverse proxy | Automatic: read from `ASPNETCORE_PORT`, `HTTP_PLATFORM_PORT` (IIS HttpPlatformHandler), `ASPNETCORE_URLS`, or `PORT` |
| Any free port | `WebApp.run(0, onRequest)`; after `await`, read it from `WebApp.port` |

### HTTPS

HTTPS uses Node's built-in `node:https`, so it needs no extra package. Call `WebApp.useHttps()` before `WebApp.run()`:

```js
WebApp.address = '0.0.0.0';
WebApp.useHttps({
  port: 443,
  certFile: '/etc/letsencrypt/live/example.com/fullchain.pem',
  keyFile: '/etc/letsencrypt/live/example.com/privkey.pem',
});
WebApp.run(80, onRequest); // HTTP on 80 and HTTPS on 443
```

`WebApp.run([], onRequest)` listens for HTTPS only. `Request.isSecureConnection` tells you which one a request used.

**Let's Encrypt:** a tool such as [certbot](https://certbot.eff.org/) or [win-acme](https://www.win-acme.com/) (Windows, with PEM output) obtains and renews the free certificate. `nodehttp` does not request certificates itself, but it notices renewed files within 10 minutes and uses them without a restart. For the tool's "webroot" method, serve its challenge files over HTTP and redirect everything else to HTTPS:

```js
const { StaticFiles, StaticFileOptions, HttpContext } = require('@adriancs/nodehttp');

const acme = new StaticFileOptions('/.well-known/acme-challenge/', '.well-known/acme-challenge');
acme.serveUnknownFileTypes = true; // challenge files have no extension

function onRequest() {
  if (StaticFiles.tryServe(HttpContext.current, acme)) return;
  if (!Request.isSecureConnection) {
    Response.redirect('https://example.com' + Request.rawUrl);
    return;
  }
  // ... your routes
}
```

If a reverse proxy (IIS, nginx, Caddy) already handles HTTPS, you do not need `useHttps()`.

---

## Common Tasks

Call these handlers from your `onRequest()` router.

### Read a form POST and reply with JSON

```js
function handleSave() {
  if (Request.httpMethod !== 'POST') {
    Response.statusCode = 405;
    Response.setHeader('Allow', 'POST');
    return;
  }

  const title = String(Request.form.get('title') ?? '').trim();
  Response.contentType = 'application/json';
  if (!title) {
    Response.statusCode = 400;
    Response.write(JSON.stringify({ success: false, message: 'Title is required' }));
    return;
  }
  Response.write(JSON.stringify({ success: true, title }));
}
```

For a JSON request body, use `JSON.parse(Request.bodyText)`. When you put user input into HTML, encode it with `WebApp.htmlEncode(value)`.

### Receive a file upload

```js
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function handleUpload() {
  const file = Request.files.get('avatar'); // <input type="file" name="avatar">
  const ext = file ? path.extname(file.fileName).toLowerCase() : '';
  if (!['.png', '.jpg'].includes(ext)) {
    Response.statusCode = 400;
    Response.write('Please choose a .png or .jpg file');
    return;
  }

  // Never use file.fileName as a disk path: it comes from the client.
  const folder = WebApp.mapPath('~/app_data/uploads');
  fs.mkdirSync(folder, { recursive: true });
  file.saveAs(path.join(folder, crypto.randomUUID() + ext));
  Response.write('Uploaded');
}
```

### Serve static files

```js
const { StaticFiles, StaticFileOptions, HttpContext } = require('@adriancs/nodehttp');

const css = new StaticFileOptions('/css/', 'css'); // URL prefix, folder next to server.js

function onRequest() {
  if (StaticFiles.tryServe(HttpContext.current, css)) return;
  // ... your routes
}
```

`tryServe` never serves anything outside the folder you give it. `Response.transmitFile(path)` sends exactly the path you pass, so do not build that path from the URL yourself; use `StaticFiles.safeCombine(folder, relativePath)` first.

---

## What is the Baseline?

`nodehttp` covers the core HTTP features most web applications need in one small, zero-dependency package, without installing dozens of middleware packages or configuring a build pipeline:

- **Routing & HTTP methods**: Inspect `Request.path` and `Request.httpMethod` (`GET`, `POST`, etc.) with standard JavaScript `switch` / `if`.
- **Query string**: `Request.queryString.get('q')` and `Request.queryString.getValues('tag')`.
- **Form POST (`application/x-www-form-urlencoded`)**: `Request.form.get('title')`.
- **Multipart / `FormData` & file uploads**: Built-in `multipart/form-data` parser with `Request.form` and `Request.files.get('avatar')` (`HttpPostedFile` with `.saveAs()` and `.toBuffer()`).
- **Raw request body**: `Request.bodyText`, `Request.bodyBytes`, `Request.inputStream`, and `Request.binaryRead()`.
- **Cookies**: `Request.cookies.get('ssid')` and `Response.setCookie(cookie)` with `httpOnly`, `secure`, `expires`, and `SameSite` (`Lax`, `Strict`, `None`).
- **Headers**: Case-insensitive `Request.headers.get(...)`, `Response.setHeader(...)`, and `Response.appendHeader(...)` with CR/LF header-injection protection.
- **Responses & redirects**: Buffered output by default (automatic `Content-Length`), chunked streaming on `Response.flush()`, `Response.redirect()`, `Response.end()`, and `Response.cache` (`HttpCachePolicy`).
- **Static file serving**: `StaticFiles.tryServe(...)` (with path-traversal protection) and `Response.transmitFile(path)`, both with MIME detection, `ETag`, `Last-Modified`, `304 Not Modified`, and single byte-range (`206`/`416`).
- **Path containment & encoders**: `WebApp.mapPath('~/...')`, `WebApp.htmlEncode()`, `WebApp.htmlAttributeEncode()`, `WebApp.urlEncode()`, and `WebApp.javaScriptStringEncode()`.
- **HTTPS**: `WebApp.useHttps({ certFile, keyFile })` with automatic reload of renewed certificates.
- **Graceful shutdown & background work**: `WebApp.backgroundWork(signal => ...)` tracked during `SIGINT`/`SIGTERM` shutdown.

Under the hood, `nodehttp` runs on Node.js's built-in `node:http` and `node:https` modules (powered by the `llhttp` HTTP parser) with zero external runtime dependencies.

### What is not included

- **Request bodies are held in memory**, including uploads. The default limit is 30 MB; change it with `WebApp.options.maxRequestBodySize`.
- **No WebSocket, HTTP/2, or response compression support.** A reverse proxy can add HTTP/2 and compression.
- **No built-in sessions, login, or CSRF protection.** The examples show how to build them.

---

## Requirements

- **Node.js 18 or newer**

---

## Documentation

- **[Web Architecture Reference](docs/web-architecture-reference.md)**: Recommended Pageless Web Architecture for building structured, maintainable websites and APIs on `nodehttp`.
- **[Technical Details](docs/technical-details.md)**: Inside `nodehttp` (request pipeline, `ServerOptions` limits, `AsyncLocalStorage` context, static file serving, trusted proxies, and module layout).

---

## Examples

The examples and tests are in the GitHub repository, not in the npm package:

```bash
git clone https://github.com/adriancs2/nodehttp.git
cd nodehttp
node examples/demo/server.js
```

| Example | Address | What it shows |
| :--- | :--- | :--- |
| `examples/simple-basic-demo.js` | `http://localhost:8080/` | Minimal routing. |
| `examples/reference-app/Program.js` | `http://localhost:8080/` | Small single-file app: router, page template, JSON API, and session login. |
| `examples/demo/server.js` | `http://localhost:8089/` | Full interactive demo of the patterns in the Web Architecture Reference. |
| `examples/membership/server.js` | `http://localhost:8080/` | Membership site with `scrypt` password hashing, CSRF protection, and photo uploads. |

Run the test suite:

```bash
npm test
```

---

## License

The Unlicense (Public Domain). Free and unencumbered software released into the public domain for any commercial or non-commercial use.
