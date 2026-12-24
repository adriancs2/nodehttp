'use strict';
// End-to-end checks of the membership site over real HTTP (no persistence file).
const test = require('node:test');
const assert = require('node:assert/strict');
const { HttpServer, ServerOptions } = require('../src');
const { createApp } = require('../examples/membership/app');

async function startSite() {
  const opts = new ServerOptions();
  opts.listenHttp('127.0.0.1', 0);
  const server = new HttpServer(opts);
  await server.start(createApp());
  return { server, base: `http://127.0.0.1:${server.localEndpoints[0].port}` };
}

/** One request. Returns status, Location, body text and the sid value if a cookie was set. */
async function call(base, path, { method = 'GET', form = null, sid = null } = {}) {
  const headers = {};
  if (sid) headers.cookie = `sid=${sid}`;
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + path, { method, headers, body, redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie') || '';
  const m = /sid=([^;]*)/.exec(setCookie);
  return {
    status: res.status,
    location: res.headers.get('location'),
    text: await res.text(),
    sid: m && m[1] ? m[1] : null,
  };
}

/** Gets an anonymous session and its CSRF token from a page form. */
async function anonymous(base, path) {
  const r = await call(base, path);
  const csrf = /name="csrf" value="([^"]+)"/.exec(r.text)[1];
  return { sid: r.sid, csrf };
}

async function register(base, username, password, displayName = '') {
  const a = await anonymous(base, '/register');
  return call(base, '/register', {
    method: 'POST',
    sid: a.sid,
    form: { csrf: a.csrf, username, password, displayName },
  });
}

test('register, then the members list shows the new member', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'alice', 'correct horse', 'Alice A.');
    assert.equal(r.status, 302);
    assert.equal(r.location, '/members');
    assert.ok(r.sid, 'a session cookie is set on registration');

    const members = await call(base, '/members', { sid: r.sid });
    assert.equal(members.status, 200);
    assert.match(members.text, /Alice A\./);
    assert.match(members.text, /@alice/);
  } finally {
    await server.stop();
  }
});

test('protected pages redirect anonymous visitors to login', async () => {
  const { server, base } = await startSite();
  try {
    for (const p of ['/members', '/profile']) {
      const r = await call(base, p);
      assert.equal(r.status, 302, p);
      assert.equal(r.location, '/login', p);
    }
  } finally {
    await server.stop();
  }
});

test('duplicate usernames are refused with a message', async () => {
  const { server, base } = await startSite();
  try {
    await register(base, 'bob', 'password123');
    const again = await register(base, 'bob', 'otherpassword');
    assert.equal(again.status, 400);
    assert.match(again.text, /That username is taken/);
  } finally {
    await server.stop();
  }
});

test('validation: bad username and short password', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'a b', 'short');
    assert.equal(r.status, 400);
    assert.match(r.text, /Username must be 3-20/);
    assert.match(r.text, /Password must be 8-200/);
  } finally {
    await server.stop();
  }
});

test('login: wrong password is refused, right password starts a session', async () => {
  const { server, base } = await startSite();
  try {
    await register(base, 'carol', 'secret-pass');

    const a1 = await anonymous(base, '/login');
    const bad = await call(base, '/login', {
      method: 'POST', sid: a1.sid, form: { csrf: a1.csrf, username: 'carol', password: 'wrong-pass' },
    });
    assert.equal(bad.status, 401);
    assert.match(bad.text, /Invalid username or password/);

    const a2 = await anonymous(base, '/login');
    const good = await call(base, '/login', {
      method: 'POST', sid: a2.sid, form: { csrf: a2.csrf, username: 'carol', password: 'secret-pass' },
    });
    assert.equal(good.status, 302);
    assert.ok(good.sid && good.sid !== a2.sid, 'session id is replaced at login');
    const profile = await call(base, '/profile', { sid: good.sid });
    assert.equal(profile.status, 200);
  } finally {
    await server.stop();
  }
});

test('POST without the CSRF token is rejected', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'dave', 'password123');
    const denied = await call(base, '/profile', {
      method: 'POST', sid: r.sid, form: { displayName: 'Hacked', bio: 'x' },
    });
    assert.equal(denied.status, 403);
    const page = await call(base, '/profile', { sid: r.sid });
    assert.doesNotMatch(page.text, /Hacked/);
  } finally {
    await server.stop();
  }
});

test('profile edit saves and shows on the public member page', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'erin', 'password123');
    const profile = await call(base, '/profile', { sid: r.sid });
    const csrf = /name="csrf" value="([^"]+)"/.exec(profile.text)[1];
    const saved = await call(base, '/profile', {
      method: 'POST', sid: r.sid, form: { csrf, displayName: 'Erin', bio: 'Loves hiking' },
    });
    assert.equal(saved.status, 200);
    assert.match(saved.text, /Profile saved/);

    const pub = await call(base, '/member/erin');
    assert.equal(pub.status, 200);
    assert.match(pub.text, /Loves hiking/);
  } finally {
    await server.stop();
  }
});

test('user text is HTML-encoded everywhere', async () => {
  const { server, base } = await startSite();
  try {
    await register(base, 'mallory', 'password123', '<img src=x onerror=alert(1)>');
    const r = await call(base, '/member/mallory');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /<img src=x/);
    assert.match(r.text, /&lt;img src=x/);
  } finally {
    await server.stop();
  }
});

test('logout ends the session', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'frank', 'password123');
    const page = await call(base, '/members', { sid: r.sid });
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.text)[1];
    const out = await call(base, '/logout', { method: 'POST', sid: r.sid, form: { csrf } });
    assert.equal(out.status, 302);
    const after = await call(base, '/members', { sid: r.sid });
    assert.equal(after.status, 302);
    assert.equal(after.location, '/login');
  } finally {
    await server.stop();
  }
});

// ---------- photo upload ----------

function multipartBody(fields, file) {
  const boundary = 'nodehttpBoundary' + Math.random().toString(16).slice(2);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
    parts.push(file.bytes);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function postProfile(base, sid, csrf, fields, file = null) {
  const m = multipartBody({ csrf, ...fields }, file);
  const res = await fetch(base + '/profile', {
    method: 'POST',
    headers: { cookie: `sid=${sid}`, 'content-type': m.contentType },
    body: m.body,
    redirect: 'manual',
  });
  return { status: res.status, text: await res.text() };
}

async function csrfFor(base, sid) {
  const page = await call(base, '/profile', { sid });
  return /name="csrf" value="([^"]+)"/.exec(page.text)[1];
}

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pretend image data'),
]);

test('photo upload: a PNG is stored, served, and revalidated with 304', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'gina', 'password123');
    const csrf = await csrfFor(base, r.sid);
    const up = await postProfile(base, r.sid, csrf, { displayName: 'Gina', bio: '' },
      { field: 'photo', name: 'me.png', type: 'image/png', bytes: PNG_BYTES });
    assert.equal(up.status, 200);
    assert.match(up.text, /Profile saved/);

    const img = await fetch(base + '/photo/gina');
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG_BYTES);

    const etag = img.headers.get('etag');
    assert.ok(etag, 'ETag is set');
    const cached = await fetch(base + '/photo/gina', { headers: { 'if-none-match': etag } });
    assert.equal(cached.status, 304);
  } finally {
    await server.stop();
  }
});

test('photo upload: bytes that are not an image are rejected whatever the file name says', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'hank', 'password123');
    const csrf = await csrfFor(base, r.sid);
    const up = await postProfile(base, r.sid, csrf, { displayName: 'Hank', bio: 'bio saved? no' },
      { field: 'photo', name: 'evil.png', type: 'image/png', bytes: Buffer.from('<script>alert(1)</script>') });
    assert.equal(up.status, 400);
    assert.match(up.text, /must be a JPEG, PNG, GIF or WebP/);
    const img = await call(base, '/photo/hank');
    assert.equal(img.status, 404);
  } finally {
    await server.stop();
  }
});

test('photo upload: a profile save without a file keeps the existing photo', async () => {
  const { server, base } = await startSite();
  try {
    const r = await register(base, 'ivy', 'password123');
    const csrf = await csrfFor(base, r.sid);
    await postProfile(base, r.sid, csrf, { displayName: 'Ivy', bio: '' },
      { field: 'photo', name: 'a.png', type: 'image/png', bytes: PNG_BYTES });
    const again = await postProfile(base, r.sid, csrf, { displayName: 'Ivy Two', bio: 'new bio' });
    assert.equal(again.status, 200);
    const img = await fetch(base + '/photo/ivy');
    assert.equal(img.status, 200);
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG_BYTES);
  } finally {
    await server.stop();
  }
});

// ---------- query string demo ----------

test('search page reads q, sort, page and repeated show values', async () => {
  const { server, base } = await startSite();
  try {
    await register(base, 'sam_one', 'password123', 'Sam One');
    await register(base, 'sam_two', 'password123', 'Sam Two');
    await register(base, 'zed_zed', 'password123', 'Zed');

    const all = await call(base, '/search?q=sam');
    assert.equal(all.status, 200);
    assert.match(all.text, /Results \(2\)/);
    assert.match(all.text, /Sam One/);
    assert.doesNotMatch(all.text, /Zed/);
    assert.match(all.text, /Page 1 of 1/);

    const onlyNames = await call(base, '/search?q=sam&show=username');
    assert.match(onlyNames.text, /<th>Username<\/th>/);
    assert.doesNotMatch(onlyNames.text, /<th>Joined<\/th>/);

    const bad = await call(base, '/search?q=sam&sort=bogus&page=abc&show=nope');
    assert.equal(bad.status, 200);
    assert.match(bad.text, /Unknown sort &quot;bogus&quot;/);
    assert.match(bad.text, /Page &quot;abc&quot; is not a whole number/);
    assert.match(bad.text, /Ignored unknown column names/);
    assert.match(bad.text, /Results \(2\)/);

    const far = await call(base, '/search?page=9');
    assert.match(far.text, /only 2 page/);
    assert.match(far.text, /Page 2 of 2/);

    const raw = await call(base, '/search?q=a%20b&x=1&x=2');
    assert.match(raw.text, /Parameter names: 2 distinct \(q, x\)/);
    assert.match(raw.text, /<td>x<\/td><td>1<\/td>/);
    assert.match(raw.text, /<td>x<\/td><td>2<\/td>/);
  } finally {
    await server.stop();
  }
});

test('search page escapes query text', async () => {
  const { server, base } = await startSite();
  try {
    const r = await call(base, '/search?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /<script>alert/);
    assert.match(r.text, /&lt;script&gt;alert/);
  } finally {
    await server.stop();
  }
});

// ---------- form demos ----------

test('classic form POST: checked checkbox and submit button are read', async () => {
  const { server, base } = await startSite();
  try {
    const r = await call(base, '/form-demo', {
      method: 'POST',
      form: { name: 'Zoe', tel: '555-0100', is_member: 'on', submit: 'submit' },
    });
    assert.equal(r.status, 200);
    assert.match(r.text, /<td>name<\/td><td>Zoe<\/td>/);
    assert.match(r.text, /<td>tel<\/td><td>555-0100<\/td>/);
    assert.match(r.text, /yes \(checked\)/);
    assert.match(r.text, /<td>submit<\/td><td>submit<\/td>/);
  } finally {
    await server.stop();
  }
});

test('classic form POST: unchecked checkbox is not sent, so it reads as no', async () => {
  const { server, base } = await startSite();
  try {
    const r = await call(base, '/form-demo', {
      method: 'POST',
      form: { name: 'Yan', tel: '' },
    });
    assert.match(r.text, /no \(not sent\)/);
    assert.match(r.text, /<td>submit<\/td><td>\(not sent\)<\/td>/);
  } finally {
    await server.stop();
  }
});

test('fetch + FormData: multipart body from JavaScript is read by the server', async () => {
  const { server, base } = await startSite();
  try {
    const fd = new FormData();
    fd.append('name', 'Xia');
    fd.append('tel', '555-0199');
    fd.append('is_member', 'on');
    const res = await fetch(base + '/api/fetch-demo', { method: 'POST', body: fd });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const j = await res.json();
    assert.equal(j.contentType, 'multipart/form-data');
    assert.equal(j.name, 'Xia');
    assert.equal(j.tel, '555-0199');
    assert.equal(j.isMember, true);
    assert.equal(j.fieldCount, 3);
  } finally {
    await server.stop();
  }
});

test('demos index lists the demo pages', async () => {
  const { server, base } = await startSite();
  try {
    const r = await call(base, '/demos');
    assert.equal(r.status, 200);
    assert.match(r.text, /href="\/form-demo"/);
    assert.match(r.text, /href="\/fetch-demo"/);
    assert.match(r.text, /href="\/search/);
  } finally {
    await server.stop();
  }
});

// ---------- cookie demo ----------

test('cookie demo: server reads the Cookie header and sets a cookie with options', async () => {
  const { server, base } = await startSite();
  try {
    const page = await call(base, '/cookie-demo', { sid: null });
    assert.equal(page.status, 200);
    assert.match(page.text, /No cookies were sent/);

    const res = await fetch(base + '/cookie-demo/set', {
      method: 'POST',
      headers: { cookie: 'theme=light', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'color', value: 'blue', lifetime: '86400', httpOnly: 'on', sameSite: 'strict' }).toString(),
      redirect: 'manual',
    });
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /^color=blue; expires=.*; path=\/; HttpOnly/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const text = await res.text();
    assert.match(text, /<td>theme<\/td><td>light<\/td>/);
    assert.match(text, /Cookie &quot;color&quot; set\./);
  } finally {
    await server.stop();
  }
});

test('cookie demo: delete sends an expired Set-Cookie', async () => {
  const { server, base } = await startSite();
  try {
    const res = await fetch(base + '/cookie-demo/delete', {
      method: 'POST',
      headers: { cookie: 'color=blue', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'color' }).toString(),
    });
    const colorCookie = res.headers.getSetCookie().find((h) => h.startsWith('color='));
    assert.equal(colorCookie, 'color=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/');
  } finally {
    await server.stop();
  }
});

test('cookie demo: invalid cookie names are refused', async () => {
  const { server, base } = await startSite();
  try {
    const r = await call(base, '/cookie-demo/set', {
      method: 'POST', form: { name: 'bad name;x', value: 'v', lifetime: '0', sameSite: 'lax' },
    });
    assert.equal(r.status, 400);
    assert.match(r.text, /Cookie names use letters/);
  } finally {
    await server.stop();
  }
});

// ---------- headers demo ----------

test('headers demo: reads request headers and adds a response header', async () => {
  const { server, base } = await startSite();
  try {
    const page = await fetch(base + '/headers-demo', { headers: { 'X-Test-Client': 'hello-there', 'Accept-Language': 'en-GB' } });
    const text = await page.text();
    assert.equal(page.status, 200);
    assert.match(text, /<td>x-test-client<\/td><td>hello-there<\/td>/i);
    assert.match(text, /Accept-Language: <code>en-GB<\/code>/);

    const set = await fetch(base + '/headers-demo/set', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: 'X-Demo', value: 'works' }).toString(),
    });
    assert.equal(set.status, 200);
    assert.equal(set.headers.get('x-demo'), 'works');
  } finally {
    await server.stop();
  }
});

test('headers demo: reserved and malformed header names are refused', async () => {
  const { server, base } = await startSite();
  try {
    const reserved = await call(base, '/headers-demo/set', { method: 'POST', form: { name: 'Content-Length', value: '0' } });
    assert.equal(reserved.status, 400);
    assert.match(reserved.text, /managed by the server/);
    const bad = await call(base, '/headers-demo/set', { method: 'POST', form: { name: 'X Bad', value: 'v' } });
    assert.equal(bad.status, 400);
  } finally {
    await server.stop();
  }
});
