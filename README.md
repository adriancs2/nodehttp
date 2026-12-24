# nodehttp (`@adriancs/nodehttp`)

> **A small, lightweight, zero-dependency HTTP/1.1 micro web framework for Node.js. No build step. A complete web development baseline.**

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

No `package.json` or `node_modules` folder required.

---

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

---

## What is the Baseline?

`nodehttp` gives you everything a real web application needs in one small, zero-dependency package, without installing dozens of middleware packages or configuring a build pipeline:

- **Routing & HTTP methods**: Inspect `Request.path` and `Request.httpMethod` (`GET`, `POST`, etc.) with standard JavaScript `switch` / `if`.
- **Query string**: `Request.queryString.get('q')` and `Request.queryString.getValues('tag')`.
- **Form POST (`application/x-www-form-urlencoded`)**: `Request.form.get('title')`.
- **Multipart / `FormData` & file uploads**: Built-in `multipart/form-data` parser with `Request.form` and `Request.files.get('avatar')` (`HttpPostedFile` with `.saveAs()` and `.toBuffer()`).
- **Raw request body**: `Request.bodyText`, `Request.bodyBytes`, `Request.inputStream`, and `Request.binaryRead()`.
- **Cookies**: `Request.cookies.get('ssid')` and `Response.setCookie(cookie)` with `httpOnly`, `secure`, `expires`, and `SameSite` (`Lax`, `Strict`, `None`).
- **Headers**: Case-insensitive `Request.headers.get(...)`, `Response.setHeader(...)`, and `Response.appendHeader(...)` with CR/LF header-injection protection.
- **Responses & redirects**: Buffered output by default (automatic `Content-Length`), chunked streaming on `Response.flush()`, `Response.redirect()`, `Response.end()`, and `Response.cache` (`HttpCachePolicy`).
- **Static file serving**: `Response.transmitFile(path)` and `StaticFiles.tryServe(...)` with MIME detection, `ETag`, `Last-Modified`, `304 Not Modified`, single byte-range (`206`/`416`), and path-traversal protection.
- **Path containment & encoders**: `WebApp.mapPath('~/...')`, `WebApp.htmlEncode()`, `WebApp.htmlAttributeEncode()`, `WebApp.urlEncode()`, and `WebApp.javaScriptStringEncode()`.
- **Graceful shutdown & background work**: `WebApp.backgroundWork(signal => ...)` tracked during `SIGINT`/`SIGTERM` shutdown.

Under the hood, `nodehttp` runs on Node.js's built-in `node:http` and `node:https` modules (powered by the `llhttp` HTTP parser) with zero external runtime dependencies.

---

## Requirements

- **Node.js 18 or newer**

---

## Documentation

- **[Web Architecture Reference](docs/web-architecture-reference.md)**: Recommended Pageless Web Architecture for building structured, maintainable websites and APIs on `nodehttp`.
- **[Technical Details](docs/technical-details.md)**: Inside `nodehttp` (request pipeline, `ServerOptions` limits, `AsyncLocalStorage` context, static file serving, trusted proxies, and module layout).

---

## Examples

- `examples/simple-basic-demo.js`: Minimal routing example.
- `examples/demo/server.js`: Full interactive demo implementing every pattern in the Web Architecture Reference.
- `examples/membership/server.js`: Membership site with `scrypt` password hashing, CSRF protection, and photo uploads.

Run the test suite:

```bash
npm test
```

---

## License

The Unlicense (Public Domain). Free and unencumbered software released into the public domain for any commercial or non-commercial use.
