'use strict';
// Membership site: register, log in, members list, profiles. Built on nodehttp's
// Request / Response facades (see examples/reference-app for the conventions).
//
// Security basics: passwords are scrypt-hashed, session ids are random and HttpOnly,
// the session id is replaced at login, every POST form carries a CSRF token, and all
// user text is HTML-encoded.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebApp, Request, Response, HttpCookie, HttpContext, SameSite } = require('../../src');
const { UserStore, verifyPassword } = require('./store');

const PUBLIC_DIR = path.join(__dirname, 'public');
const USERNAME_RULE = /^[a-z0-9_]{3,20}$/;
const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
const PHOTO_EXTS = ['jpg', 'png', 'gif', 'webp'];

/** Identifies an image by its file signature. The browser's Content-Type is not trusted. */
function sniffImage(buf) {
  const head = (n) => buf.toString('latin1', 0, n);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 6 && (head(6) === 'GIF87a' || head(6) === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && head(4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}
const esc = (value) => WebApp.htmlEncode(String(value ?? ''));
const token = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');

// ---------- page shell ----------

function layout({ title, user, csrf, body }) {
  const nav = user
    ? `<a href="/demos">Demos</a>
       <a href="/search">Search</a>
       <a href="/members">Members</a>
       <a href="/profile">My profile</a>
       <form method="post" action="/logout" class="inline">
         <input type="hidden" name="csrf" value="${esc(csrf)}">
         <button type="submit" class="link">Log out (${esc(user.displayName)})</button>
       </form>`
    : `<a href="/demos">Demos</a>
       <a href="/search">Search</a>
       <a href="/login">Log in</a>
       <a href="/register">Register</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)} · Members</title>
  <link rel="stylesheet" href="/site.css?v=1">
</head>
<body>
  <header>
    <a class="brand" href="/">Members</a>
    <nav>${nav}</nav>
  </header>
  <main>
${body}
  </main>
</body>
</html>`;
}

function errorList(errors) {
  if (!errors || errors.length === 0) return '';
  return `<ul class="errors">${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`;
}

function field({ name, label, type = 'text', value = '', hint = '', autocomplete = '' }) {
  return `<label>${esc(label)}
    <input name="${esc(name)}" type="${type}" value="${esc(value)}"
      ${autocomplete ? `autocomplete="${autocomplete}"` : ''}>
    ${hint ? `<small>${esc(hint)}</small>` : ''}
  </label>`;
}

// ---------- the app ----------

function createApp({ dataFile = null } = {}) {
  const store = new UserStore(dataFile);
  // Photos sit beside the user file; without one (tests) they go to a temp folder.
  const photoDir = dataFile
    ? path.join(path.dirname(dataFile), 'photos')
    : fs.mkdtempSync(path.join(os.tmpdir(), 'membership-photos-'));
  fs.mkdirSync(photoDir, { recursive: true });
  const sessions = new Map(); // sid -> { sid, userId, csrf }

  // Session helpers ------------------------------------------------------

  function setSidCookie(value, expire = false) {
    const c = new HttpCookie('sid', value);
    c.path = '/';
    c.httpOnly = true;
    c.sameSite = SameSite.Lax;
    if (expire) c.expires = new Date(0);
    Response.setCookie(c);
  }

  /**
   * The current session; with create=true an anonymous one is made (for CSRF on forms).
   * Cached per request, so a page never sees a different session from the one it created.
   */
  function session(create = true) {
    const ctx = HttpContext.current;
    const cached = ctx ? ctx.items.get('session') : undefined;
    if (cached) return cached;
    const c = Request.cookies.get('sid');
    let s = c ? sessions.get(c.value) : undefined;
    if (!s && create) {
      s = { sid: token(), userId: null, csrf: token(16) };
      sessions.set(s.sid, s);
      setSidCookie(s.sid);
    }
    if (s && ctx) ctx.items.set('session', s);
    return s || null;
  }

  function currentUser() {
    const s = session(false);
    return s && s.userId ? store.findById(s.userId) : null;
  }

  /** New session id on login, so a session id seen before login is never trusted afterwards. */
  function logIn(user) {
    const old = session(false);
    if (old) sessions.delete(old.sid);
    const s = { sid: token(), userId: user.id, csrf: token(16) };
    sessions.set(s.sid, s);
    setSidCookie(s.sid);
    const ctx = HttpContext.current;
    if (ctx) ctx.items.set('session', s);
  }

  function logOut() {
    const s = session(false);
    if (s) sessions.delete(s.sid);
    setSidCookie('', true);
    const ctx = HttpContext.current;
    if (ctx) ctx.items.delete('session');
  }

  function checkCsrf() {
    const s = session(false);
    if (!s || Request.form.get('csrf') !== s.csrf) {
      Response.statusCode = 403;
      Response.contentType = 'text/plain; charset=utf-8';
      Response.write('Your form has expired. Reload the page and try again.');
      Response.end();
    }
  }

  function requireUser() {
    const user = currentUser();
    if (!user) Response.redirect('/login');
    return user;
  }

  // Rendering ------------------------------------------------------------

  function send(status, title, body, user = null) {
    const s = session(true);
    Response.statusCode = status;
    Response.contentType = 'text/html; charset=utf-8';
    Response.cacheControl = 'no-store';
    Response.write(layout({ title, user, csrf: s.csrf, body }));
  }

  // Pages ----------------------------------------------------------------

  function homePage() {
    const user = currentUser();
    const body = user
      ? `<h1>Welcome back, ${esc(user.displayName)}</h1>
         <p>You are signed in. See <a href="/members">the members list</a>
         or update <a href="/profile">your profile</a>.</p>`
      : `<h1>Welcome</h1>
         <p>This is a small members-only test site. <a href="/register">Create an account</a>
         or <a href="/login">log in</a>.</p>`;
    const pages = [
      ['/register', 'Register', 'Create an account (form POST, CSRF token, password hashing)'],
      ['/login', 'Log in', 'Session cookie and session rotation at login'],
      ['/members', 'Members', 'Protected list (redirects to login when signed out)'],
      ['/profile', 'My profile', 'Protected form with a photo upload (multipart)'],
      ['/member/alice', 'Member page', 'Public profile (replace alice with a real username)'],
      ['/photo/alice', 'Photo', 'Served with transmitFile: ETag and 304 (replace alice)'],
      ['/search', 'Search', 'Query string: q, sort, page, repeated show'],
      ['/demos', 'Demos', 'Index of the form demos below'],
      ['/form-demo', 'Classic form POST', 'urlencoded body, checkbox, submit button'],
      ['/fetch-demo', 'fetch + FormData', 'JavaScript posts a FormData object, JSON reply'],
      ['/cookie-demo', 'Cookies', 'Read the Cookie header, set and delete cookies (Set-Cookie)'],
      ['/headers-demo', 'Headers', 'Read request headers, add response headers'],
    ];
    const list = pages.map(([href, title, note]) =>
      `<li><a href="${esc(href)}">${esc(title)}</a> <span class="muted">${esc(note)}</span></li>`).join('');
    const index = `
      <section>
        <h2>All pages</h2>
        <ul class="page-index">${list}</ul>
        <p class="muted">POST-only endpoints: /logout (button in the header when signed in),
        /api/fetch-demo (used by the fetch demo).</p>
      </section>`;
    send(200, 'Home', body + index, user);
  }

  function registerPage(errors = [], values = {}) {
    const s = session(true);
    const body = `
      <h1>Register</h1>
      ${errorList(errors)}
      <form method="post" action="/register">
        <input type="hidden" name="csrf" value="${esc(s.csrf)}">
        ${field({ name: 'username', label: 'Username', value: values.username, hint: '3-20 letters, digits or underscores', autocomplete: 'username' })}
        ${field({ name: 'displayName', label: 'Display name', value: values.displayName, hint: 'Optional, up to 50 characters' })}
        ${field({ name: 'password', label: 'Password', type: 'password', hint: '8-200 characters', autocomplete: 'new-password' })}
        <button type="submit">Create account</button>
      </form>
      <p>Already a member? <a href="/login">Log in</a></p>`;
    send(errors.length ? 400 : 200, 'Register', body, null);
  }

  function loginPage(errors = [], values = {}) {
    const s = session(true);
    const body = `
      <h1>Log in</h1>
      ${errorList(errors)}
      <form method="post" action="/login">
        <input type="hidden" name="csrf" value="${esc(s.csrf)}">
        ${field({ name: 'username', label: 'Username', value: values.username, autocomplete: 'username' })}
        ${field({ name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' })}
        <button type="submit">Log in</button>
      </form>
      <p>No account yet? <a href="/register">Register</a></p>`;
    send(errors.length ? 401 : 200, 'Log in', body, null);
  }

  function membersPage(user) {
    const rows = store.list().map((m) => `
      <tr>
        <td><a href="/member/${esc(m.username)}">${esc(m.displayName)}</a></td>
        <td>@${esc(m.username)}</td>
        <td>${esc(m.joined.slice(0, 10))}</td>
      </tr>`).join('');
    send(200, 'Members', `
      <h1>Members (${store.users.length})</h1>
      <table>
        <thead><tr><th>Name</th><th>Username</th><th>Joined</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`, user);
  }

  function memberPage(username, user) {
    const m = store.findByName(username);
    if (!m) return notFound(user);
    send(200, m.displayName, `
      <h1>${esc(m.displayName)}</h1>
      ${m.photoExt ? `<img class="avatar" src="/photo/${esc(m.username)}" alt="">` : ''}
      <p class="muted">@${esc(m.username)} · joined ${esc(m.joined.slice(0, 10))}</p>
      <p>${esc(m.bio) || '<em>No bio yet.</em>'}</p>
      <p><a href="/members">Back to members</a></p>`, user);
  }

  function profilePage(user, errors = [], message = '') {
    const s = session(true);
    send(errors.length ? 400 : 200, 'My profile', `
      <h1>My profile</h1>
      ${message ? `<p class="notice">${esc(message)}</p>` : ''}
      ${errorList(errors)}
      <form method="post" action="/profile" enctype="multipart/form-data">
        <input type="hidden" name="csrf" value="${esc(s.csrf)}">
        ${field({ name: 'displayName', label: 'Display name', value: user.displayName })}
        <label>Bio
          <textarea name="bio" rows="4" maxlength="300">${esc(user.bio)}</textarea>
        </label>
        <div class="photo-field">
          ${user.photoExt
            ? `<img class="avatar" src="/photo/${esc(user.username)}" alt="Your photo">`
            : '<p class="muted">No photo yet.</p>'}
          <label>Photo <small>JPEG, PNG, GIF or WebP, up to 2 MB</small>
            <input name="photo" type="file" accept="image/jpeg,image/png,image/gif,image/webp">
          </label>
        </div>
        <button type="submit">Save</button>
      </form>
      <p class="muted">Username: @${esc(user.username)} (cannot be changed)</p>`, user);
  }

  /**
   * Query-string demo. Reads ?q=, ?sort=, ?page=, and repeated ?show= values, validates
   * each one, and shows what the server received. Two members per page, on purpose,
   * so paging is visible with a few test users.
   */
  function searchPage(user) {
    const qs = Request.queryString;
    const notes = [];
    const PER_PAGE = 2;
    const COLUMNS = ['username', 'joined'];

    const q = String(qs.get('q') ?? '').trim().slice(0, 50);

    let sort = qs.get('sort') ?? 'name';
    if (sort !== 'name' && sort !== 'joined') {
      notes.push(`Unknown sort "${sort}", using name.`);
      sort = 'name';
    }

    let page = 1;
    if (qs.has('page')) {
      const n = Number(qs.get('page'));
      if (Number.isInteger(n) && n >= 1) page = n;
      else notes.push(`Page "${qs.get('page')}" is not a whole number, showing page 1.`);
    }

    // Repeated parameter: ?show=username&show=joined. getValues returns every occurrence.
    const requested = qs.getValues('show') ?? COLUMNS;
    const shown = requested.filter((c) => COLUMNS.includes(c));
    if (shown.length !== requested.length) notes.push('Ignored unknown column names in show=.');

    let matches = store.list().filter((m) =>
      !q || m.username.includes(q.toLowerCase()) || m.displayName.toLowerCase().includes(q.toLowerCase()));
    if (sort === 'name') matches = matches.sort((a, b) => a.displayName.localeCompare(b.displayName));

    const pages = Math.max(1, Math.ceil(matches.length / PER_PAGE));
    if (page > pages) {
      notes.push(`There are only ${pages} page(s), showing the last one.`);
      page = pages;
    }
    const slice = matches.slice((page - 1) * PER_PAGE, page * PER_PAGE);

    // Builds a link to this page with some parameters changed.
    const link = (changes = {}) => {
      const p = new URLSearchParams();
      p.set('q', changes.q ?? q);
      p.set('sort', changes.sort ?? sort);
      for (const c of shown) p.append('show', c);
      p.set('page', String(changes.page ?? page));
      return '/search?' + p.toString();
    };

    const headers = shown.map((c) => `<th>${c === 'username' ? 'Username' : 'Joined'}</th>`).join('');
    const rows = slice.map((m) => `<tr><td><a href="/member/${esc(m.username)}">${esc(m.displayName)}</a></td>${
      shown.map((c) => `<td>${esc(c === 'username' ? '@' + m.username : m.joined.slice(0, 10))}</td>`).join('')}</tr>`).join('');

    const checks = COLUMNS.map((c) => `<label class="inline-check"><input type="checkbox" name="show" value="${c}"
        ${shown.includes(c) ? 'checked' : ''}> ${c}</label>`).join(' ');

    const params = [...qs.entries()].map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')
      || '<tr><td colspan="2"><em>No query parameters.</em></td></tr>';

    const body = `
      <h1>Search members</h1>
      <p class="muted">This page is a demo of reading the query string.</p>
      ${notes.length ? `<ul class="notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      <form method="get" action="/search">
        <label>Name contains <input name="q" value="${esc(q)}"></label>
        <label>Sort by
          <select name="sort">
            <option value="name"${sort === 'name' ? ' selected' : ''}>name</option>
            <option value="joined"${sort === 'joined' ? ' selected' : ''}>joined</option>
          </select>
        </label>
        <fieldset><legend>Columns</legend>${checks}</fieldset>
        <button type="submit">Search</button>
      </form>

      <h2>Results (${matches.length})</h2>
      ${slice.length ? `<table><thead><tr><th>Name</th>${headers}</tr></thead><tbody>${rows}</tbody></table>`
        : '<p>No members match.</p>'}
      <p class="pager">
        ${page > 1 ? `<a href="${esc(link({ page: page - 1 }))}">&larr; Previous</a>` : ''}
        <span>Page ${page} of ${pages}</span>
        ${page < pages ? `<a href="${esc(link({ page: page + 1 }))}">Next &rarr;</a>` : ''}
      </p>

      <h2>What the server received</h2>
      <p><code>${esc(Request.httpMethod)} ${esc(Request.rawUrl)}</code></p>
      <p>Parameter names: ${qs.count} distinct (${qs.keys.map((k) => esc(k)).join(', ') || 'none'})</p>
      <table>
        <thead><tr><th>Name</th><th>Value</th></tr></thead>
        <tbody>${params}</tbody>
      </table>`;
    send(200, 'Search', body, user);
  }

  // Form demos: classic POST, and fetch + FormData --------------------------

  /** Reads the demo fields the way a handler normally would. */
  function readDemoForm() {
    const f = Request.form;
    return {
      name: String(f.get('name') ?? '').trim(),
      tel: String(f.get('tel') ?? '').trim(),
      // An unchecked checkbox is not sent at all, so has() is the test.
      isMember: f.has('is_member'),
      submit: f.get('submit'),
      all: [...f.entries()],
    };
  }

  function demoFormHtml(action, extra = '') {
    return `
      <form method="post" action="${action}" ${extra}>
        <label>Name <input name="name"></label>
        <label>Tel <input name="tel"></label>
        <label class="inline-check"><input type="checkbox" name="is_member"> I am a member</label>
        <button type="submit" name="submit" value="submit">Submit</button>
      </form>`;
  }

  function demosPage(user) {
    send(200, 'Demos', `
      <h1>Demos</h1>
      <ul>
        <li><a href="/search?q=&amp;sort=name">Query string</a> · reads ?q=, ?sort=, ?page=, repeated ?show=</li>
        <li><a href="/form-demo">Classic form POST</a> · urlencoded body, checkbox, submit button</li>
        <li><a href="/fetch-demo">fetch + FormData</a> · sends a FormData object from JavaScript</li>
        <li><a href="/cookie-demo">Cookies</a> · reads the Cookie header, sets and deletes Set-Cookie</li>
        <li><a href="/headers-demo">Headers</a> · reads request headers and adds response headers</li>
      </ul>`, user);
  }

  function formDemoPage(user, received = null) {
    const result = received ? `
      <h2>Server received</h2>
      <table>
        <tbody>
          <tr><td>name</td><td>${esc(received.name)}</td></tr>
          <tr><td>tel</td><td>${esc(received.tel)}</td></tr>
          <tr><td>is_member</td><td>${received.isMember ? 'yes (checked)' : 'no (not sent)'}</td></tr>
          <tr><td>submit</td><td>${esc(received.submit ?? '(not sent)')}</td></tr>
          <tr><td>Content-Type</td><td>${esc(Request.contentType)}</td></tr>
        </tbody>
      </table>
      <p>Every field the browser sent:</p>
      <table><tbody>${received.all.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('') || '<tr><td>none</td></tr>'}</tbody></table>`
      : '';
    send(200, 'Classic form', `
      <h1>Classic form POST</h1>
      <p class="muted">The browser sends the form as application/x-www-form-urlencoded.</p>
      ${demoFormHtml('/form-demo')}
      ${result}`, user);
  }

  function fetchDemoPage(user) {
    send(200, 'fetch + FormData', `
      <h1>fetch + FormData</h1>
      <p class="muted">JavaScript builds a FormData object and posts it with fetch. The server replies with JSON.</p>
      <form id="demo-form">
        <label>Name <input name="name"></label>
        <label>Tel <input name="tel"></label>
        <label class="inline-check"><input type="checkbox" name="is_member"> I am a member</label>
        <button type="submit">Send with fetch</button>
      </form>
      <pre id="demo-out" class="notice">Nothing sent yet.</pre>
      <script>
        document.getElementById('demo-form').addEventListener('submit', async (event) => {
          event.preventDefault();
          const data = new FormData(event.target); // unchecked checkboxes are left out
          const out = document.getElementById('demo-out');
          out.textContent = 'Sending...';
          try {
            const res = await fetch('/api/fetch-demo', { method: 'POST', body: data });
            out.textContent = res.status + ' ' + res.statusText + '\\n' + await res.text();
          } catch (err) {
            out.textContent = 'Request failed: ' + err.message;
          }
        });
      </script>`, user);
  }

  // Cookie demo ----------------------------------------------------------

  const COOKIE_NAME = /^[A-Za-z0-9_-]{1,30}$/;
  const COOKIE_VALUE = /^[A-Za-z0-9_.~-]{0,100}$/;
  const SAME_SITE_CHOICES = [SameSite.Lax, SameSite.Strict, SameSite.None, SameSite.Unspecified];

  function cookieDemoPage(user, notice = null, setCookieHeader = null) {
    const rows = [...Request.cookies]
      .map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.value)}</td></tr>`).join('')
      || '<tr><td colspan="2"><em>No cookies were sent.</em></td></tr>';
    send(notice && notice.error ? 400 : 200, 'Cookies', `
      <h1>Cookies</h1>
      <p class="muted">The browser sends cookies in the <code>Cookie</code> request header.
      The server answers with <code>Set-Cookie</code> headers, which the browser stores.</p>
      ${notice ? `<p class="${notice.error ? 'notes' : 'notice'}">${esc(notice.text)}</p>` : ''}

      <h2>What the server received</h2>
      <p><code>Cookie: ${esc(Request.headers.get('cookie') ?? '(no Cookie header)')}</code></p>
      <table>
        <thead><tr><th>Name</th><th>Value</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${setCookieHeader ? `<h2>What the server sent</h2>
        <p><code>Set-Cookie: ${esc(setCookieHeader)}</code></p>` : ''}

      <h2>Set a cookie</h2>
      <form method="post" action="/cookie-demo/set">
        <label>Name <input name="name" value="theme"></label>
        <label>Value <input name="value" value="dark"></label>
        <label>Lifetime
          <select name="lifetime">
            <option value="0">session (until the browser closes)</option>
            <option value="60">60 seconds</option>
            <option value="86400">1 day</option>
          </select>
        </label>
        <label class="inline-check"><input type="checkbox" name="httpOnly" checked> HttpOnly (hidden from JavaScript)</label>
        <label>SameSite
          <select name="sameSite">
            ${SAME_SITE_CHOICES.map((s) => `<option value="${s}"${s === SameSite.Lax ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
        </label>
        <button type="submit">Set cookie</button>
      </form>

      <h2>Delete a cookie</h2>
      <form method="post" action="/cookie-demo/delete">
        <label>Name <input name="name" value="theme"></label>
        <button type="submit">Delete cookie</button>
      </form>
      <p class="muted">The server reads a cookie with <code>Request.cookies.get('name')</code>.
      Browsers reject <code>SameSite=None</code> unless <code>Secure</code> is also set, and this demo does not set it.</p>`, user);
  }

  function cookieSetPost() {
    const name = String(Request.form.get('name') ?? '').trim();
    const value = String(Request.form.get('value') ?? '');
    const lifetime = Number(Request.form.get('lifetime') ?? 0); // "0" or missing = session cookie
    const sameSite = String(Request.form.get('sameSite') ?? SameSite.Lax);
    const user = currentUser();
    if (!COOKIE_NAME.test(name)) {
      return cookieDemoPage(user, { error: true, text: 'Cookie names use letters, digits, _ or - (1-30 characters).' });
    }
    if (!COOKIE_VALUE.test(value)) {
      return cookieDemoPage(user, { error: true, text: 'Cookie values use letters, digits and _ . ~ - (up to 100 characters).' });
    }
    const c = new HttpCookie(name, value);
    c.path = '/';
    c.httpOnly = Request.form.has('httpOnly');
    c.sameSite = SAME_SITE_CHOICES.includes(sameSite) ? sameSite : SameSite.Lax;
    if (lifetime > 0) c.expires = new Date(Date.now() + lifetime * 1000);
    Response.setCookie(c);
    return cookieDemoPage(user, { text: `Cookie "${name}" set.` }, c.toSetCookieHeader());
  }

  function cookieDeletePost() {
    const name = String(Request.form.get('name') ?? '').trim();
    const user = currentUser();
    if (!COOKIE_NAME.test(name)) {
      return cookieDemoPage(user, { error: true, text: 'Enter the name of the cookie to delete.' });
    }
    // A cookie is deleted by sending the same name and path with an expiry date in the past.
    const c = new HttpCookie(name, '');
    c.path = '/';
    c.expires = new Date(0);
    Response.setCookie(c);
    return cookieDemoPage(user, { text: `Cookie "${name}" deleted.` }, c.toSetCookieHeader());
  }

  // Headers demo ---------------------------------------------------------

  const HEADER_NAME = /^[A-Za-z0-9-]{1,50}$/;
  const HEADER_VALUE = /^[\x20-\x7e]{0,200}$/;
  // Framing and cookie headers are managed by the server, so the demo refuses them.
  const RESERVED_HEADERS = ['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie'];

  function headersDemoPage(user, notice = null) {
    const reqRows = [...Request.headers.entries()]
      .map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('');
    // Response.headers holds the custom headers queued for this response.
    const resRows = [...Response.headers]
      .map((h) => `<tr><td>${esc(h.name)}</td><td>${esc(h.value)}</td></tr>`).join('')
      || '<tr><td colspan="2"><em>No custom headers queued yet.</em></td></tr>';
    send(notice && notice.error ? 400 : 200, 'Headers', `
      <h1>Headers</h1>
      <p class="muted">Request headers come from the browser. Response headers are set by the server.</p>
      ${notice ? `<p class="${notice.error ? 'notes' : 'notice'}">${esc(notice.text)}</p>` : ''}

      <h2>Read from the request</h2>
      <ul>
        <li>User-Agent: <code>${esc(Request.userAgent ?? '(none)')}</code></li>
        <li>Accept types: <code>${esc((Request.acceptTypes ?? []).join(', ') || '(none)')}</code></li>
        <li>Accept-Language: <code>${esc((Request.userLanguages ?? []).join(', ') || '(none)')}</code></li>
        <li>Content-Type: <code>${esc(Request.contentType || '(none)')}</code></li>
        <li>Host: <code>${esc(Request.head.host ?? '(none)')}</code></li>
      </ul>
      <p>All request headers (names are case-insensitive; repeated headers are joined with a comma):</p>
      <table>
        <thead><tr><th>Name</th><th>Value</th></tr></thead>
        <tbody>${reqRows}</tbody>
      </table>

      <h2>Add a response header</h2>
      <p class="muted">The server adds this header to the response for this page. Open the browser's
      developer tools (Network tab) to see it on the response.</p>
      <form method="post" action="/headers-demo/set">
        <label>Name <input name="name" value="X-Demo"></label>
        <label>Value <input name="value" value="hello"></label>
        <button type="submit">Add header</button>
      </form>
      <p>Response headers queued by the server on this page:</p>
      <table>
        <thead><tr><th>Name</th><th>Value</th></tr></thead>
        <tbody>${resRows}</tbody>
      </table>
      <p class="muted">Date, Content-Type, Cache-Control and Content-Length are added by the server automatically.</p>`, user);
  }

  function headersSetPost() {
    const name = String(Request.form.get('name') ?? '').trim();
    const value = String(Request.form.get('value') ?? '');
    const user = currentUser();
    if (!HEADER_NAME.test(name)) return headersDemoPage(user, { error: true, text: 'Header names use letters, digits and hyphens.' });
    if (RESERVED_HEADERS.includes(name.toLowerCase())) {
      return headersDemoPage(user, { error: true, text: `"${name}" is managed by the server and cannot be set here.` });
    }
    if (!HEADER_VALUE.test(value)) return headersDemoPage(user, { error: true, text: 'Values must be printable ASCII, up to 200 characters.' });
    Response.appendHeader(name, value);
    return headersDemoPage(user, { text: `Header "${name}" added to this response.` });
  }

  function notFound(user = null) {
    send(404, 'Not found', '<h1>Page not found</h1><p><a href="/">Home</a></p>', user);
  }

  // Handlers -------------------------------------------------------------

  async function registerPost() {
    checkCsrf();
    const username = String(Request.form.get('username') ?? '').trim().toLowerCase();
    const displayName = String(Request.form.get('displayName') ?? '').trim() || username;
    const password = String(Request.form.get('password') ?? '');
    const values = { username, displayName };

    const errors = [];
    if (!USERNAME_RULE.test(username)) errors.push('Username must be 3-20 letters, digits or underscores.');
    if (displayName.length > 50) errors.push('Display name must be 50 characters or fewer.');
    if (password.length < 8 || password.length > 200) errors.push('Password must be 8-200 characters.');
    if (errors.length === 0 && store.findByName(username)) errors.push('That username is taken.');
    if (errors.length) return registerPage(errors, values);

    try {
      const user = await store.create(username, password, displayName);
      logIn(user);
    } catch (ex) {
      if (ex.message === 'taken') return registerPage(['That username is taken.'], values);
      throw ex;
    }
    Response.redirect('/members');
  }

  async function loginPost() {
    checkCsrf();
    const username = String(Request.form.get('username') ?? '').trim().toLowerCase();
    const password = String(Request.form.get('password') ?? '');
    const user = store.findByName(username);
    const ok = !!user && await verifyPassword(password, user.passwordHash);
    if (!ok) return loginPage(['Invalid username or password.'], { username });
    logIn(user);
    Response.redirect('/members');
  }

  function logoutPost() {
    checkCsrf();
    logOut();
    Response.redirect('/');
  }

  /** Reads the uploaded photo (if any) and validates it. Nothing is saved yet. */
  async function readPhoto() {
    const file = Request.files.get('photo');
    if (!file || file.contentLength === 0) return { none: true };
    if (file.contentLength > PHOTO_MAX_BYTES) return { error: 'Photo must be 2 MB or smaller.' };
    const bytes = Buffer.from(await file.toBuffer());
    const ext = sniffImage(bytes);
    if (!ext) return { error: 'Photo must be a JPEG, PNG, GIF or WebP image.' };
    return { bytes, ext };
  }

  function storePhoto(user, photo) {
    for (const e of PHOTO_EXTS) fs.rmSync(path.join(photoDir, `${user.id}.${e}`), { force: true });
    fs.writeFileSync(path.join(photoDir, `${user.id}.${photo.ext}`), photo.bytes);
    store.update(user.id, { photoExt: photo.ext });
  }

  async function profilePost() {
    const user = requireUser();
    checkCsrf();
    const displayName = String(Request.form.get('displayName') ?? '').trim();
    const bio = String(Request.form.get('bio') ?? '').trim();
    const errors = [];
    if (displayName.length < 1 || displayName.length > 50) errors.push('Display name must be 1-50 characters.');
    if (bio.length > 300) errors.push('Bio must be 300 characters or fewer.');
    const photo = await readPhoto();
    if (photo.error) errors.push(photo.error);
    if (errors.length) return profilePage({ ...user, displayName, bio }, errors);

    store.update(user.id, { displayName, bio });
    if (!photo.none) storePhoto(user, photo);
    return profilePage(store.findById(user.id), [], 'Profile saved.');
  }

  function servePhoto(username, user) {
    const m = store.findByName(username);
    if (!m || !m.photoExt) return notFound(user);
    // no-cache + ETag: browsers revalidate and get 304 until the photo changes.
    Response.setHeader('Cache-Control', 'public, no-cache');
    if (!Response.transmitFile(path.join(photoDir, `${m.id}.${m.photoExt}`))) notFound(user);
  }

  function serveStatic(file) {
    const full = path.join(PUBLIC_DIR, file);
    if (!full.startsWith(PUBLIC_DIR + path.sep)) return notFound();
    Response.setHeader('Cache-Control', 'public, no-cache');
    if (!Response.transmitFile(full)) notFound();
  }

  const routes = {
    'GET /': () => homePage(),
    'GET /register': () => registerPage(),
    'POST /register': registerPost,
    'GET /login': () => loginPage(),
    'POST /login': loginPost,
    'POST /logout': logoutPost,
    'GET /members': () => membersPage(requireUser()),
    'GET /search': () => searchPage(currentUser()),
    'GET /demos': () => demosPage(currentUser()),
    'GET /form-demo': () => formDemoPage(currentUser()),
    'POST /form-demo': () => formDemoPage(currentUser(), readDemoForm()),
    'GET /fetch-demo': () => fetchDemoPage(currentUser()),
    'GET /cookie-demo': () => cookieDemoPage(currentUser()),
    'POST /cookie-demo/set': cookieSetPost,
    'POST /cookie-demo/delete': cookieDeletePost,
    'GET /headers-demo': () => headersDemoPage(currentUser()),
    'POST /headers-demo/set': headersSetPost,
    'POST /api/fetch-demo': () => {
      const received = readDemoForm();
      Response.statusCode = 200;
      Response.contentType = 'application/json; charset=utf-8';
      Response.cacheControl = 'no-store';
      Response.write(JSON.stringify({
        contentType: Request.contentType.split(';')[0],
        name: received.name,
        tel: received.tel,
        isMember: received.isMember,
        fieldCount: received.all.length,
      }));
    },
    'GET /profile': () => profilePage(requireUser()),
    'POST /profile': profilePost,
  };

  return async function membershipApp() {
    const method = Request.httpMethod;
    const p = Request.path;

    if (method === 'GET' && p === '/site.css') return serveStatic('site.css');

    const photo = /^\/photo\/([a-z0-9_]{3,20})$/i.exec(p);
    if (photo && method === 'GET') return servePhoto(photo[1].toLowerCase(), currentUser());

    const member = /^\/member\/([a-z0-9_]{3,20})$/i.exec(p);
    if (member && method === 'GET') return memberPage(member[1].toLowerCase(), currentUser());

    const handler = routes[`${method} ${p}`];
    if (!handler) return notFound(currentUser());
    return handler();
  };
}

module.exports = { createApp };
