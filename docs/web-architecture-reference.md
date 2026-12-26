# Node.js Web Architecture Reference for nodehttp

## Overview & Core Principles

This reference defines the **Pageless Web Architecture** for building fast, zero-dependency Node.js web applications on **`nodehttp`** (Node.js 18+).

*   **Core Model**: Full HTML documents are rendered directly in JavaScript using template literals (or string arrays) + `Response.write`, dispatched from a central `onRequest()` router in `server.js` (or `Program.js`).
*   **No Heavy Framework Layer**: No JSX/EJS/Pug template engines, no Express middleware chains, no bundler or build step, and zero `node_modules` dependencies required by the server.
*   **Dual Hosting**: The same architecture runs as a standalone web server (`WebApp.run(port, onRequest)`), a background daemon/service, or an embedded local server (`new HttpServer(options).start(...)`).

### Architectural Constraints & Compensations
*   **Process-Local Session**: In-memory session state is lost on process restart --> `lsid` cookie rehydration restores logged-in users from the database automatically.
*   **Single-Threaded Event Loop**: Unlike `cshttp` (which runs synchronous handlers on OS worker threads), Node.js runs JavaScript on a single-threaded event loop. Handlers may be synchronous or `async`. Always use async I/O for database/network calls, never block the event loop with heavy synchronous work, and offload long-running jobs to `WebApp.backgroundWork(signal => ...)`.
*   **HTTP-Free Business Logic**: Keep database access and reusable business logic in plain repository/service modules with no `Request`/`Response` dependency so core logic can be tested directly outside HTTP.

---

## Entry Point, Static Files & Routing (`server.js`)

Every incoming request enters `onRequest()`. Put **all** public static files (shared and per-module `css/`, `js/`, `images/`) inside a single `/assets/` folder so static routing is **one single `if` check** instead of scanning a list of folders on every dynamic request. Then restore user session state and route via `switch (path)`. Every feature uses **two routes**: a page handler (`/books`) and an API handler (`/bookapi`).

```js
'use strict';

const { WebApp, Request, Response, StaticFiles } = require('@adriancs/nodehttp');
const { AppSession } = require('./engine/app-session');
const HomePage = require('./rh/home-page');
const BookPage = require('./rh/book-page');
const BookPageApi = require('./rh/book-page-api');
const UserProfilePage = require('./rh/user-profile-page');
const BookDetailPage = require('./rh/book-detail-page');
const NotFoundPage = require('./rh/not-found-page');

WebApp.options.maxRequestBodySize = 10 * 1024 * 1024; // 10 MB upload cap

async function onRequest() {
  let path = Request.path.toLowerCase().trim().replace(/\/+$/, '');
  if (!path) path = '/';

  // 1. Block private/internal folders
  if (path.startsWith('/app_data') || path.startsWith('/data') || path.startsWith('/engine') || path.startsWith('/rh')) {
    return NotFoundPage.handleRequest();
  }

  // 2. Single static file branch: all public folders live under /assets/
  //    (safeCombine returns null if the path leaves the assets folder)
  if (path.startsWith('/assets/')) {
    const filePath = StaticFiles.safeCombine(WebApp.mapPath('~/assets'), path.slice(8));
    const hasVersion = !!Request.queryString.get('v');
    Response.setHeader('Cache-Control', hasVersion
      ? 'public, max-age=31536000, immutable'
      : 'public, no-cache');
    if (!Response.transmitFile(filePath)) {
      NotFoundPage.handleRequest();
    }
    return;
  }

  // 3. Rehydrate persistent login session if needed
  await AppSession.tryRestoreFromCookie();

  // 4. Application route switch
  switch (path) {
    case '/':
    case '/home':        return HomePage.handleRequest();
    case '/books':       return BookPage.handleRequest();
    case '/bookapi':     return BookPageApi.handleRequest();
    case '/favicon.ico': Response.transmitFile(WebApp.mapPath('~/assets/images/favicon.ico')); return;
  }

  // 5. Prefix routes for parameterized URLs (avoid query strings on page URLs)
  if (path.startsWith('/u/'))    return UserProfilePage.handleRequest(path.slice(3));
  if (path.startsWith('/book/')) return BookDetailPage.handleRequest(path.slice(6));

  return NotFoundPage.handleRequest();
}

WebApp.run(8080, onRequest).catch((ex) => {
  console.error(ex);
  process.exit(1);
});
```

> **Why one `/assets/` folder instead of multiple static prefixes?** Grouping `assets/css/`, `assets/js/`, `assets/images/`, and module folders like `assets/acc/js/` or `assets/hostel/css/` under one `/assets/` prefix means every dynamic request does **1 prefix check** instead of N, creates one clear security boundary (public inside `assets/`, private everywhere else), and maps to a single `location /assets/` rule in Nginx or a CDN.

> **Checking the start of the URL is not enough.** `Request.path` is already percent-decoded, so a request for `/assets/..%2fengine/guard.js` arrives as `/assets/../engine/guard.js`: it passes the private-folder check and still starts with `/assets/`. Always resolve static files against their own folder with `StaticFiles.safeCombine()` (or serve them with `StaticFiles.tryServe()`), never against the application root. `transmitFile()` sends whatever physical path it is given and does no containment check of its own.

---

## Custom Session State (`AppSession`)

*   **Architecture Model**: `ssid` cookie -> in-process `Map<string, StateObject>` (RAM) -> persistent `login_sessions` DB record referenced by the `lsid` cookie.
*   **Fast Path**: Normal requests resolve the random hex `ssid` cookie directly against the in-memory `Map`.
*   **Persistent Login Recovery**: RAM state is cleared when the process restarts. A logged-in user presenting a valid `lsid` cookie is rehydrated from the DB-backed `login_sessions` table (storing a SHA-256 hash of the token) by `await AppSession.tryRestoreFromCookie()` at the start of `onRequest()`. Anonymous RAM-only state is not durable.
*   **Cookie Flags**: Use `HttpCookie` with `httpOnly = true`, `secure = Request.isSecureConnection`, and `sameSite = SameSite.Lax`.
*   **Lifecycle**: Issue a new `ssid` on login (`crypto.randomBytes(16).toString('hex')`). Roll expiry forward only when remaining lifetime is less than 1/12 of the window.
*   **Facade Access**:
    ```js
    if (!AppSession.isLoggedIn) {
      Response.redirect('/login');
      return;
    }
    const me = AppSession.loginUser;
    ```

---

## Module Conventions & File Structure

*   **One Handler Per File**: Maintain exactly 1 request handler per `.js` file inside `/rh/`.
*   **Data Model Convention**: Keep plain data objects consistent with your database column naming (`snake_case`) or explicit model classes in `/engine/models/`.

```text
/server.js                    <-- Entry point, static files & routing switch
/engine/
    config.js                 <-- Connection string & app settings
    api-helper.js             <-- Shared JSON/HTML response & Cache-Control helpers
    guard.js                  <-- Auth / ownership guards
    static-asset.js           <-- Cache-busting asset tag generator
    page-template.js          <-- Master HTML shell
    app-session.js            <-- ssid/lsid session store
    repos/
        book-repo.js          <-- HTTP-free database / business logic
/rh/
    home-page.js              <-- Page Handlers
    book-page.js
    book-page-api.js          <-- API Handlers
    not-found-page.js
/assets/                      <-- Single public static root (1 if-check in onRequest)
    css/    (site.css, books.css, components/book-picker.css)
    js/     (site.js, books.js, components/book-picker.js)
    images/ (favicon.ico, logo.png)
    acc/    (optional per-module subfolders: css/, js/, images/)
/app_data/uploads/            <-- Private uploaded files (never served directly)
```

---

## API & JSON Standards

*   **Engine**: Built-in `JSON.stringify`. Keep field names consistent with your DB/model convention across endpoints.
*   **Response Structure**: `{ "success": true, "message": "Success", "data": {}, "items": [] }`

### `ApiHelper` Utility Module
```js
'use strict';

const { Request, Response } = require('@adriancs/nodehttp');

const ApiHelper = {
  getBaseUrl() {
    const url = Request.url;
    return `${url.protocol}//${url.host}`;
  },

  writeHtml(html, statusCode = 200, publicCacheable = false) {
    Response.statusCode = statusCode;
    Response.contentType = 'text/html; charset=utf-8';
    Response.setHeader('Cache-Control', publicCacheable ? 'no-cache' : 'no-store');
    Response.write(html);
  },

  writeJson(obj, statusCode = 200) {
    Response.statusCode = statusCode;
    Response.contentType = 'application/json; charset=utf-8';
    Response.setHeader('Cache-Control', 'no-store');
    Response.write(JSON.stringify(obj));
  },

  writeSuccess(message = 'Success', data) {
    ApiHelper.writeJson(
      data === undefined ? { success: true, message } : { success: true, message, data }
    );
  },

  writeError(message, statusCode = 400) {
    ApiHelper.writeJson({ success: false, message }, statusCode);
  },
};

module.exports = { ApiHelper };
```
> `nodehttp` sends the buffered response cleanly when the handler (or its returned Promise) finishes. No manual `res.end()` boilerplate is required.

---

## HTML String Composition Rules

Compose HTML as multiline template literals (`` `...` ``) using **single-quoted attributes** (`'`). Avoid long chains of one-line string concatenations with `+`; they hide the HTML shape and make encoding mistakes easy to miss.

```js
// Avoid: HTML shape hidden, logic tangled into markup
html += "<div class='card-book' data-id='" + book.id + "'>";
html += "<strong>" + WebApp.htmlEncode(book.title) + "</strong><br>";
html += "Status: " + (book.stock > 0 ? (book.stock < 5 ? "Low stock" : "In stock") : "Sold out");
html += "</div>";
```

Work in two phases: **collect** values first (run logic, encode), then **compose** the HTML in one template literal.

```js
// Approved pattern - phase 1: collect and encode values
const title  = WebApp.htmlEncode(book.title);
const author = WebApp.htmlEncode(book.author);
const status = book.stock === 0 ? 'Sold out'
             : book.stock < 5   ? 'Low stock'
             : 'In stock';

// Approved pattern - phase 2: compose in one go
parts.push(`
<div class='card-book' data-id='${book.id}'>
    <strong>${title}</strong><br>
    Author: ${author}<br>
    Status: ${status}<br>
    <button type='button' class='btn-edit'>Edit</button>
</div>`);
```

*   **Default**: Write the whole fragment in a single multiline template literal.
*   **When to split**: Push multiple template literal blocks into a `parts` array (then `parts.join('')`) only when block-level control flow is needed (`if`/`else`, `switch`, or a loop emitting repeated items). Each block should still be a readable multiline fragment.
*   **Encoding Rules**: HTML content -> `WebApp.htmlEncode(v)`, attributes -> `WebApp.htmlAttributeEncode(v)`, URLs -> `WebApp.urlEncode(v)`, inside `<script>` -> `JSON.stringify(v)` (escape `<` as `\u003c` if untrusted strings could contain `</script>`).
*   **Button Type Rule**: Any `<button>` whose purpose is to fire JavaScript must explicitly declare `type='button'`. Use `type='submit'` only when native form submission is intentionally required.
*   **Accessibility & Separation**: Use semantic HTML and `aria-labelledby` or `aria-label`. Never interpolate raw user markup. Prefer `data-` attributes and delegated JS listeners over inline `onclick`.

---

## PageTemplate (Master Shell) & StaticAsset

### PageTemplate Surface
*   Set `title`, `description`, favicon, OG metadata, head tags, CSS links, navbar, container wrappers, script tags, and `bodyClass` (e.g., `page-books`).
*   Inject page-specific assets via `extraHeaderText` and `extraFooterText`.

```js
'use strict';

const { PageTemplate } = require('../engine/page-template');
const { StaticAsset } = require('../engine/static-asset');
const { ApiHelper } = require('../engine/api-helper');

function handleRequest() {
  const pt = new PageTemplate({
    title: 'Home',
    description: 'Welcome',
    bodyClass: 'page-home',
    extraHeaderText: StaticAsset.css('/assets/css/home.css'),
    extraFooterText: StaticAsset.script('/assets/js/home.js'),
  });

  const html = pt.generateHtmlHeader() + `
<section class='content'>
    <h1>Welcome</h1>
</section>` + pt.generateHtmlFooter();

  ApiHelper.writeHtml(html);
}

module.exports = { handleRequest };
```

### Cache-Busting (`StaticAsset`)
```js
'use strict';

const fs = require('node:fs');
const { WebApp } = require('@adriancs/nodehttp');

const StaticAsset = {
  version(urlPath) {
    const phys = WebApp.mapPath(urlPath);
    try {
      const d = new Date(fs.statSync(phys).mtimeMs);
      return d.toISOString().replace(/\D/g, '').slice(0, 14);
    } catch {
      return '0';
    }
  },
  script(urlPath) {
    return `<script src='${urlPath}?v=${StaticAsset.version(urlPath)}'></script>`;
  },
  css(urlPath) {
    return `<link rel='stylesheet' href='${urlPath}?v=${StaticAsset.version(urlPath)}' />`;
  },
  component(name) {
    return StaticAsset.css(`/assets/css/components/${name}.css`) + '\n' + StaticAsset.script(`/assets/js/components/${name}.js`);
  },
};

module.exports = { StaticAsset };
```

*   **Use `StaticAsset` for every CSS/JS reference**, including shared `site.css` / `site.js`, page files, and component files.
*   **Do not memoize `version()`** into a static cache. Reading the file's `mtimeMs` per request is an inexpensive metadata lookup and ensures edits to `.css`/`.js` files bust browser caches immediately without restarting the Node.js process.

---

## JavaScript Organization Rules

1. **Data Island Only Inline**: The server emits dynamic data into inline `<script>` globals. **All server -> browser values must cross the boundary through `JSON.stringify(value)`** (with `<` escaped as `\u003c` so `</script>` cannot break out), except values already guaranteed to be numeric. Never hand-build JavaScript string literals such as `const title = '${book.title}';`. No inline functions or business logic.

   ```js
   const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

   // Inside rendered HTML:
   // const title = ${jsonForScript(book.title)};
   // const books = ${jsonForScript(lstBook)};
   // const member_id = ${Number(member.id)};
   ```

2. **Static Behavior in External Files**: All logic and event listeners live in external `.js` files loaded via `StaticAsset.script()`.
3. **File Scoping**:
   * `/assets/js/site.js`: App-wide logic (must guard element lookups: `if (!el) return`).
   * `/assets/js/<page>.js`: Page-specific logic.
   * `/assets/js/components/<name>.js`: Reusable widgets (IIFE exposing constructor on `window`, receives data via `options`, DOM queries scoped to mount point, implements `destroy()`).
4. **Execution Timing**: Data islands precede script tags. Defer DOM execution to `document.addEventListener('DOMContentLoaded', ...)` inside the external file.
5. **Print-Document Exception**: Routes whose primary output is a printable HTML document should be server-rendered as final static HTML and contain **no JavaScript at all**, avoiding timing/race issues in browser or headless Chromium printing.

---

## CSS Organization Rules

1. **App-wide (`/assets/css/site.css`)**: Shared layout, reset, colors, navbar/footer.
2. **Page-specific (`/assets/css/<page>.css`)**: Scoped under `bodyClass` (e.g., `.page-books .card { ... }`).
3. **Component (`/assets/css/components/<name>.css`)**: Scoped by component prefix (e.g., `.bookpicker-item`).
4. **Dynamic Styles**: Emit dynamic CSS values as custom properties in inline data islands (`<style>:root { --brand: #E0F3EF; }</style>`); keep rules in `.css` files.
5. **Print-Document Exception**: For print/PDF-oriented HTML documents, prefer a **self-contained `<style>...</style>` block inside `<head>`** rather than external CSS fetches, making headless rendering deterministic. Keep normal interactive pages on versioned external CSS via `StaticAsset.css()`.

---

## Frontend Communication Patterns

### API Wrapper (`apiPost`) & Mutating Calls
```javascript
// site.js - Returns parsed JSON response object directly
async function apiPost(url, formData) {
  const res = await fetch(url, { method: 'POST', body: formData });
  if (!res.ok && res.status !== 400) throw new Error('Server error ' + res.status);
  return await res.json();
}

async function saveBook() {
  const fd = new FormData();
  fd.append('action', 'save-book');
  fd.append('id', document.getElementById('book-id').value);
  fd.append('title', document.getElementById('book-title').value);

  const data = await apiPost('/bookapi', fd);

  // Core Response Pattern: always branch on data.success
  if (data.success) {
    alert(data.message);
  } else {
    alert('Validation error: ' + data.message);
  }
}
```

### Pre-rendered HTML Fragment Consumption (`apiPostText`)
```javascript
// site.js - Helper for pre-rendered HTML fragment endpoints
async function apiPostText(url, formData) {
  const res = await fetch(url, { method: 'POST', body: formData });
  if (!res.ok && res.status !== 400) throw new Error('Server error ' + res.status);
  return await res.text();
}

async function getAllBooksHtml() {
  const fd = new FormData();
  fd.append('action', 'get-books-html');
  const html = await apiPostText('/bookapi', fd);
  document.getElementById('div-my-books').innerHTML = html;
}
```

---

## Backend API Patterns

### Request Action Dispatcher
```js
'use strict';

const { Request } = require('@adriancs/nodehttp');
const { ApiHelper } = require('../engine/api-helper');
const { Guard, GuardError } = require('../engine/guard');
const BookRepo = require('../engine/repos/book-repo');
const { AppSession } = require('../engine/app-session');

async function handleRequest() {
  const action = String(Request.form.get('action') ?? Request.queryString.get('action') ?? '').toLowerCase().trim();
  try {
    switch (action) {
      case 'get-books-json': return await getBooksJson();
      case 'get-books-html': return await getBooksHtml();
      case 'save-book':      Guard.mutating(); return await saveBook();
      case 'delete-book':    Guard.mutating(); return await deleteBook();
      default:               return ApiHelper.writeError(`Unknown action: ${action}`, 400);
    }
  } catch (ex) {
    if (ex instanceof GuardError) return ApiHelper.writeError(ex.message, ex.httpCode);
    console.error(ex);
    return ApiHelper.writeError('An error occurred', 500);
  }
}

module.exports = { handleRequest };
```

### Data Access & Ownership Scoping Rules
*   **Row Ownership**: Scope entity operations by `userId` directly in SQL (`WHERE id = ? AND user_id = ?`) or verify ownership before mutating. Return `404` on ownership failure.
*   **Unified Save Action**: `id <= 0` -> Insert; otherwise Update.
*   **Thin Handlers / HTTP-Free Core**: Handlers only read `Request` values and session context, invoke plain repository/service modules, and write the `Response`. Core modules must have no `nodehttp` dependency so they can be unit-tested or scripted directly.

```js
async function saveBook() {
  const id = parseInt(Request.form.get('id') || '0', 10) || 0;
  const title = String(Request.form.get('title') ?? '').trim();
  if (!title) return ApiHelper.writeError('Title is required');

  const userId = AppSession.loginUser.id;
  if (id > 0 && !(await BookRepo.isOwnedBy(id, userId))) {
    return ApiHelper.writeError('Not found', 404);
  }

  if (id <= 0) {
    await BookRepo.insert(userId, title);
    return ApiHelper.writeSuccess('Book added');
  }
  await BookRepo.update(id, title);
  return ApiHelper.writeSuccess('Book updated');
}
```

---

## Security Baseline

### `Guard` Module
```js
'use strict';

const { HttpException } = require('@adriancs/nodehttp');
const { AppSession } = require('./app-session');

class GuardError extends HttpException {
  constructor(message, statusCode) {
    super(statusCode, message);
  }
}

const Guard = {
  loggedIn() {
    if (!AppSession.isLoggedIn) throw new GuardError('Not signed in', 401);
  },
  mutating() {
    Guard.loggedIn();
  },
};

module.exports = { Guard, GuardError };
```

### File Upload Safety Checklist (`Request.files`)
1. Store uploaded files **outside public static routes** (e.g., `WebApp.mapPath('~/app_data/uploads')`).
2. Whitelist allowed file extensions (and verify magic bytes for images/documents) before saving.
3. Generate stored filenames via `crypto.randomUUID()` + extension (never trust `file.fileName` as a disk path).
4. Enforce upload size limits via `WebApp.options.maxRequestBodySize` and per-file `contentLength` checks.

```js
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const upload = Request.files.get('file');
if (!upload || upload.contentLength === 0) return ApiHelper.writeError('No file uploaded');

const ext = path.extname(upload.fileName).toLowerCase();
if (ext !== '.png' && ext !== '.jpg' && ext !== '.pdf') {
  return ApiHelper.writeError('File type not allowed');
}

const destDir = WebApp.mapPath('~/app_data/uploads');
fs.mkdirSync(destDir, { recursive: true });
const storedName = crypto.randomUUID() + ext;
upload.saveAs(path.join(destDir, storedName));
```

---

## HTTP Cache-Control Policy

Apply one consistent policy centrally through `ApiHelper` and the static file branch in `server.js`:

| Response | `Cache-Control` | Paired with |
| :--- | :--- | :--- |
| Public-facing HTML pages | `no-cache` | `ETag` (hash of rendered HTML) -> `If-None-Match` answered with `304 Not Modified` |
| Versioned static files (`.css`, `.js` with `?v=...`) and images | `public, max-age=31536000, immutable` | Versioned URLs via `StaticAsset` (`?v=timestamp`) |
| Unversioned static files (e.g., `/favicon.ico`, direct images) | `public, no-cache` | Revalidates on change while allowing public caching |
| Admin pages, APIs, dynamic forms, 404s, redirects | `no-store` | (none) |

```js
const crypto = require('node:crypto');

function sendPublicHtml(html) {
  const hash = crypto.createHash('sha1').update(html, 'utf8').digest('hex').slice(0, 24);
  const etag = `"${hash}"`;
  Response.setHeader('ETag', etag);
  Response.setHeader('Cache-Control', 'no-cache');

  const inm = Request.headers.get('If-None-Match') || '';
  if (inm.includes(etag)) {
    Response.statusCode = 304;
    return;
  }

  Response.contentType = 'text/html; charset=utf-8';
  Response.write(html);
}
```

---

## Background Tasks & State Tracking

### Graceful Background Work (`WebApp.backgroundWork`)
Use `nodehttp`'s built-in `WebApp.backgroundWork` for long-running jobs. The server tracks active background promises and waits for them during graceful shutdown, passing an `AbortSignal`:

```js
WebApp.backgroundWork((signal) => doWork(taskId, signal));
```

### Task State Tracking
*   Track progress in a `Map<string, TaskInfo>` keyed by task ID.
*   Authorize status polling endpoints by `ownerUserId`.
*   Polling clients should handle missing task IDs gracefully after a server restart.

---

## Request Lifecycle Diagram

```text
HTTP Request (node:http / node:https -> llhttp)
  │
  ▼
HttpServer._onRequest() -> AsyncLocalStorage (HttpContext.run)
  │
  ▼
onRequest() (server.js)
  │
  ├──► Block private folders (/app_data, /data, /engine, /rh -> 404)
  │
  ├──► Static files (single check: /assets/ -> StaticFiles.safeCombine -> Response.transmitFile + Cache-Control: public, immutable if ?v= else public, no-cache)
  │
  ├──► await AppSession.tryRestoreFromCookie() (ssid -> RAM; lsid -> DB rehydrate)
  │
  ├──► Route Switch -> prefix-route fallthrough (dispatches to /rh/ Handler)
  │      │
  │      ▼
  │    [API handler] Guard.mutating() -> validate -> authorize row -> repo call -> ApiHelper.writeJson()
  │      │
  │      ▼
  │    [Page handler] PageTemplate.generateHtmlHeader() + template body + generateHtmlFooter()
  │      │
  │      ▼
  │    ApiHelper.writeHtml() (sets Content-Type, Cache-Control, Response.write)
  │
  ▼
Handler resolves -> nodehttp flushes HTTP/1.1 Response to Client
```

---

## Node.js Performance Constraints

*   **Never Block the Event Loop**: Avoid synchronous crypto (`scryptSync`), synchronous large-file I/O, or heavy CPU loops inside request handlers. A blocked event loop stalls every concurrent connection.
*   **Use Async I/O for External Work**: Database queries, outbound HTTP calls, and password hashing (`crypto.scrypt` promisified) must be `async`/`await`.
*   **Keep Handlers Short**: Offload heavy jobs (exports, emails, batch processing) to `WebApp.backgroundWork(signal => ...)` (or `node:worker_threads` for CPU-bound work) so requests return immediately.
