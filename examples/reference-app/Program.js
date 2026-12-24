'use strict';
// Sample app that follows the conventions of
// cshttp.wiki/CSharp-Web-Architecture-Reference-for-cshttp.md ("pageless" architecture),
// ported to Node.js:
//   - one OnRequest() router with private-folder guard, static files, session, route switch
//   - pages render HTML strings with htmlEncode; APIs answer JSON {success, message, data}
//   - static assets go through StaticAsset (cache-busting ?v= from the file's mtime)
//   - Guard for auth, ssid session cookie (in memory; no database in this sample)
// Run: node examples/reference-app/Program.js   then open http://localhost:8080/

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebApp, Request, Response, HttpCookie, SameSite, HttpException, StaticFiles } = require('../../src');

// ---------- ApiHelper ----------

const ApiHelper = {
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
    ApiHelper.writeJson(data === undefined ? { success: true, message } : { success: true, message, data });
  },
  writeError(message, statusCode = 400) {
    ApiHelper.writeJson({ success: false, message }, statusCode);
  },
};

// ---------- StaticAsset (cache busting) ----------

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
  css(urlPath) {
    return `<link rel="stylesheet" href="${urlPath}?v=${StaticAsset.version(urlPath)}" />`;
  },
  script(urlPath) {
    return `<script src="${urlPath}?v=${StaticAsset.version(urlPath)}"></script>`;
  },
};

// ---------- PageTemplate (master shell) ----------

function pageShell({ title, bodyClass, extraHeader = '', extraFooter = '', content }) {
  const e = WebApp.htmlEncode;
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${e(title)}</title>
  ${StaticAsset.css('/css/site.css')}
  ${extraHeader}
</head>
<body class="${e(bodyClass)}">
  <nav><a href="/">Home</a> | <a href="/api?action=whoami">Who am I</a></nav>
  <main>
${content}
  </main>
  ${StaticAsset.script('/js/site.js')}
  ${extraFooter}
</body>
</html>`;
}

// ---------- Guard & sessions (ssid cookie, in memory) ----------

class GuardError extends HttpException {
  constructor(message, status) {
    super(status, message);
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

const sessions = new Map(); // ssid -> { user }
const USERS = new Map([['alice', { id: 1, name: 'alice' }], ['bob', { id: 2, name: 'bob' }]]);

const AppSession = {
  current() {
    const ssid = Request.cookies.get('ssid');
    return ssid ? sessions.get(ssid.value) ?? null : null;
  },
  get isLoggedIn() {
    const s = AppSession.current();
    return !!(s && s.user);
  },
  get loginUser() {
    return AppSession.current().user;
  },
  login(user) {
    const ssid = crypto.randomBytes(16).toString('hex');
    sessions.set(ssid, { user });
    const cookie = new HttpCookie('ssid', ssid);
    cookie.httpOnly = true;
    cookie.secure = Request.isSecureConnection;
    cookie.sameSite = SameSite.Lax;
    Response.setCookie(cookie);
  },
  logout() {
    const ssid = Request.cookies.get('ssid');
    if (ssid) sessions.delete(ssid.value);
    const cookie = new HttpCookie('ssid', '');
    cookie.expires = new Date(0);
    cookie.httpOnly = true;
    Response.setCookie(cookie);
  },
};

// ---------- Routes ----------

function notFoundPage() {
  Response.statusCode = 404;
  Response.cacheControl = 'no-store';
  Response.contentType = 'text/html; charset=utf-8';
  Response.write(pageShell({
    title: '404 Not Found',
    bodyClass: 'page-404',
    content: '<h1>404 Not Found</h1>',
  }));
}

function homePage() {
  const e = WebApp.htmlEncode;
  const user = AppSession.isLoggedIn ? AppSession.loginUser.name : 'guest';
  ApiHelper.writeHtml(pageShell({
    title: 'Home',
    bodyClass: 'page-home',
    extraHeader: '',
    content: `
    <section class="content">
      <h1>Welcome</h1>
      <p>Signed in as ${e(user)}.</p>
      <p><a href="/u/alice">alice</a> · <a href="/u/bob">bob</a></p>
    </section>`,
  }), 200, true);
}

function userPage(name) {
  const e = WebApp.htmlEncode;
  const user = USERS.get(String(name).toLowerCase());
  if (!user) return notFoundPage();
  ApiHelper.writeHtml(pageShell({
    title: `Member ${user.name}`,
    bodyClass: 'page-user',
    content: `<section class="content"><h1>${e(user.name)}</h1><p>Member #${user.id}</p></section>`,
  }), 200, true);
}

function apiHandler() {
  const action = String(Request.form.get('action') ?? Request.queryString.get('action') ?? '').toLowerCase().trim();
  try {
    switch (action) {
      case 'whoami':
        if (!AppSession.isLoggedIn) return ApiHelper.writeError('Not signed in', 401);
        return ApiHelper.writeSuccess('OK', { name: AppSession.loginUser.name });
      case 'login': {
        const user = USERS.get(String(Request.form.get('username') ?? '').trim().toLowerCase());
        if (!user) return ApiHelper.writeError('Unknown user', 400);
        AppSession.login(user);
        return ApiHelper.writeSuccess('Signed in', { name: user.name });
      }
      case 'logout':
        Guard.mutating();
        AppSession.logout();
        return ApiHelper.writeSuccess('Signed out');
      case 'get-time':
        return ApiHelper.writeSuccess('OK', { now: new Date().toISOString() });
      default:
        return ApiHelper.writeError(`Unknown action: ${action}`, 400);
    }
  } catch (ex) {
    if (ex instanceof HttpException) return ApiHelper.writeError(ex.message, ex.httpCode);
    throw ex;
  }
}

// ---------- OnRequest (the router) ----------

const STATIC_FOLDERS = ['css', 'js'];

function onRequest() {
  const p = Request.path.toLowerCase();

  // 1. Block private folders.
  if (p.startsWith('/app_data') || p.startsWith('/bin') || p.startsWith('/obj')) return notFoundPage();

  // 2. Static files (versioned URLs are cached for a year). safeCombine returns null for paths
  //    that leave their own folder, such as "/js/../Program.js".
  const folder = STATIC_FOLDERS.find((f) => p.startsWith(`/${f}/`));
  if (folder || p === '/favicon.ico') {
    const filePath = folder
      ? StaticFiles.safeCombine(WebApp.mapPath(`~/${folder}`), p.slice(folder.length + 2))
      : WebApp.mapPath('~/favicon.ico');
    const hasVersion = !!Request.queryString.get('v');
    Response.setHeader('Cache-Control', hasVersion ? 'public, max-age=31536000, immutable' : 'public, no-cache');
    if (!Response.transmitFile(filePath)) notFoundPage();
    return;
  }

  // 3. Route switch.
  switch (p) {
    case '/':
    case '/home':
      return homePage();
    case '/api':
      return apiHandler();
    default:
      break;
  }
  if (p.startsWith('/u/')) return userPage(p.slice(3));
  return notFoundPage();
}

if (require.main === module) {
  WebApp.run(8080, onRequest).catch((ex) => {
    console.error(ex);
    process.exit(1);
  });
}

module.exports = { onRequest, rootDir: __dirname };
