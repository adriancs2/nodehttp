# For Node.js - adriancs/nodehttp - A Zero-Dependency Micro Web Framework

Building a web application in Node.js often starts with installing a framework and then stacking separate packages for body parsing, file uploads, cookies, static files, and security helpers. **adriancs/nodehttp** (`@adriancs/nodehttp`) takes a simpler approach: zero dependencies, no build step, direct plug and play, requiring the least amount of plugins so you can jump straight into your web app development.

**GitHub:** [https://github.com/adriancs2/nodehttp](https://github.com/adriancs2/nodehttp)  
**npm:** `npm install @adriancs/nodehttp`  
**Requirements:** Node.js 18 or newer

## What You Write Is Exactly What You See

There is no translation or conversion layer. You directly emit raw HTML from your code. No structure conversion, no compilation, no build step, and no component engine.

```js
let product_name = "Pen";
let qty = "10";
let price = "0.99";

Response.write(`
<div class='product-card'>
Product: ${product_name}<br>
Qty: ${qty}<br>
Price: ${price}<br>
</div>
`);
```

## Quick Start

There are two easy ways to start:

### Option 1: Install from npm

```bash
npm install @adriancs/nodehttp
```

### Option 2: Copy-pasteable, no `node_modules` option

Because `nodehttp` has **zero dependencies** and no build step, installing from npm is not even necessary. It is just a small set of plain `.js` files that you can drop straight into your project. Copy the `src/` folder into your project (for example, as `nodehttp/`) and require it directly:

```js
const { WebApp, Request, Response } = require('./nodehttp');
```

No `package.json`, no `node_modules` folder, and no package manager required. The example below uses the npm name, so with this option replace `require('@adriancs/nodehttp')` with `require('./nodehttp')`.

### Your First Server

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
            <title>Home</title>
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
            <title>About</title>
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

Open `http://localhost:8080/` and your server is live. Handlers may be synchronous or `async`, and `Request` / `Response` are scoped per request using Node's `AsyncLocalStorage`.

## The Web Development Baseline

`adriancs/nodehttp` is built as a practical baseline that gives you everything you need for web development out of the box, powered directly by Node's built-in `node:http` and `node:https` modules.

| Feature | How to Access / Use |
| :--- | :--- |
| **HTTP Method & Path** | `Request.httpMethod` (`GET`, `POST`, etc.) and `Request.path` |
| **Query String** | `Request.queryString.get('q')` and `Request.queryString.getValues('tag')` |
| **Form POST** | `Request.form.get('title')` (`application/x-www-form-urlencoded`) |
| **Multipart / `FormData` & File Uploads** | `Request.form` and `Request.files.get('avatar')` (`HttpPostedFile` with `.saveAs()` and `.toBuffer()`) |
| **Raw Body Access** | `Request.bodyText`, `Request.bodyBytes`, `Request.inputStream`, and `Request.binaryRead()` |
| **Cookies** | `Request.cookies.get('ssid')` and `Response.setCookie(cookie)` (`httpOnly`, `secure`, `expires`, `SameSite`) |
| **Headers** | `Request.headers.get('...')`, `Response.setHeader(...)`, and `Response.appendHeader(...)` (with CR/LF injection protection) |
| **Responses & Redirects** | `Response.write(...)`, `Response.statusCode`, `Response.contentType`, `Response.flush()`, `Response.redirect(url)`, `Response.end()`, and `Response.cache` |
| **Static File Serving** | `StaticFiles.tryServe(HttpContext.current, options)` (path-traversal safe, MIME, `ETag`, `Last-Modified`, `304`, byte-range `206`/`416`) and `Response.transmitFile(path)` |
| **Path Containment & Encoders** | `WebApp.mapPath('~/...')`, `WebApp.htmlEncode()`, `WebApp.htmlAttributeEncode()`, `WebApp.urlEncode()`, and `WebApp.javaScriptStringEncode()` |
| **HTTPS** | `WebApp.useHttps({ port, certFile, keyFile })` (auto-reloads renewed certificates without restart) |
| **Graceful Shutdown & Background Work** | `WebApp.backgroundWork(signal => ...)` tracked automatically during `SIGINT` / `SIGTERM` |

## Know the Trade-offs

`nodehttp` stays intentionally focused on simplicity:

- **In-memory request bodies:** Request bodies (including file uploads) are held in memory. The default limit is 30 MB and can be configured via `WebApp.options.maxRequestBodySize`.
- **No WebSocket, HTTP/2, or response compression:** Pair `nodehttp` with a reverse proxy (nginx, Caddy, or IIS) if you need HTTP/2 or compression.
- **No built-in sessions, login, or CSRF:** These are left to your application, with complete working examples included in the repository.

## License

Released into the public domain under **The Unlicense**. Free and unencumbered software for any commercial or non-commercial use.
