'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { HttpServer, ServerOptions, WebApp } = require('../src');
const { onRequest, rootDir } = require('../examples/demo/server');
const { AppSession } = require('../examples/demo/engine/app-session');

function request(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function cookieJar(setCookies, jar = new Map()) {
  for (const raw of setCookies || []) {
    const pair = raw.split(';')[0];
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!val) jar.delete(name);
    else jar.set(name, val);
  }
  return jar;
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function formPost(port, urlPath, fields, jar) {
  const body = new URLSearchParams(fields).toString();
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) };
  if (jar && jar.size) headers.Cookie = cookieHeader(jar);
  return request(port, 'POST', urlPath, { headers, body });
}

function multipartPost(port, urlPath, fields, file, jar) {
  const boundary = '----demoBoundary7MA4YWxkTrZu0gW';
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`
    ));
    parts.push(file.data);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(parts);
  const headers = { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length };
  if (jar && jar.size) headers.Cookie = cookieHeader(jar);
  return request(port, 'POST', urlPath, { headers, body });
}

test('demo site proves Web-Architecture-Reference-for-nodejshttp.md', async (t) => {
  const opts = new ServerOptions();
  opts.contentRoot = rootDir;
  opts.listenHttp('127.0.0.1', 0);
  const server = new HttpServer(opts);
  await server.start(onRequest);
  const port = server.localEndpoints[0].port;
  t.after(() => server.stop());

  // 1. Public HTML page: ETag + Cache-Control: no-cache + 304 revalidation
  const home = await request(port, 'GET', '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers['cache-control'], 'no-cache');
  assert.ok(home.headers.etag);
  const home304 = await request(port, 'GET', '/', { headers: { 'If-None-Match': home.headers.etag } });
  assert.equal(home304.status, 304);

  // 2. Private folder guard
  for (const blocked of ['/app_data/login_sessions.json', '/engine/guard.js', '/rh/home-page.js']) {
    const r = await request(port, 'GET', blocked);
    assert.equal(r.status, 404);
    assert.equal(r.headers['cache-control'], 'no-store');
  }

  // 2b. The guard cannot be bypassed with ".." through a public folder
  for (const target of ['engine/guard.js', 'rh/home-page.js', 'server.js', 'app_data/login_sessions.json']) {
    for (const up of ['..%2f', '%2e%2e/', '../', '..%5c', '%2e%2e%5c', 'components/..%2f..%2f', '..%20/', '%2f..%2f']) {
      const r = await request(port, 'GET', `/js/${up}${target}`);
      assert.equal(r.status, 404, `/js/${up}${target}`);
      assert.doesNotMatch(r.body, /use strict|tokenHash/);
    }
  }

  // 3. Static files: versioned immutable vs unversioned no-cache
  const cssVer = await request(port, 'GET', '/css/site.css?v=20261224');
  assert.equal(cssVer.status, 200);
  assert.equal(cssVer.headers['cache-control'], 'public, max-age=31536000, immutable');
  const cssPlain = await request(port, 'GET', '/css/site.css');
  assert.equal(cssPlain.status, 200);
  assert.equal(cssPlain.headers['cache-control'], 'public, no-cache');

  // 4. Prefix routes
  const userPage = await request(port, 'GET', '/u/alice');
  assert.equal(userPage.status, 200);
  assert.match(userPage.body, /Alice Chen/);
  const detailPage = await request(port, 'GET', '/book/1');
  assert.equal(detailPage.status, 200);
  assert.match(detailPage.body, /Pageless Web Architecture/);

  // 5. Print-document exception: inline <style>, zero <script>
  const printPage = await request(port, 'GET', '/print/books');
  assert.equal(printPage.status, 200);
  assert.match(printPage.body, /<style>/);
  assert.doesNotMatch(printPage.body, /<script/i);

  // 6. Guard.mutating() rejects anonymous calls with 401
  const anonSave = await formPost(port, '/bookapi', { action: 'save-book', title: 'Test' });
  assert.equal(anonSave.status, 401);

  // 7. Login with remember=1 + lsid rehydration after RAM clear
  const aliceJar = new Map();
  const loginRes = await formPost(port, '/authapi', { action: 'login', username: 'alice', remember: '1' }, aliceJar);
  assert.equal(loginRes.status, 200);
  cookieJar(loginRes.headers['set-cookie'], aliceJar);
  assert.ok(aliceJar.has('ssid'));
  assert.ok(aliceJar.has('lsid'));
  assert.ok(loginRes.headers['set-cookie'].some((c) => /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));

  // Simulate process restart: wipe RAM sessions, lsid should rehydrate automatically
  AppSession._clearRamForTest();
  const whoami = await formPost(port, '/authapi', { action: 'whoami' }, aliceJar);
  assert.equal(whoami.status, 200);
  assert.equal(JSON.parse(whoami.body).data.username, 'alice');
  cookieJar(whoami.headers['set-cookie'], aliceJar);

  // 8. CRUD + ownership scoping + HTML encoding in get-books-html
  const created = await formPost(port, '/bookapi', { action: 'save-book', id: '0', title: '<script>xss</script>', author: 'Alice', stock: '2' }, aliceJar);
  assert.equal(created.status, 200);
  const createdId = JSON.parse(created.body).data.id;

  const htmlFrag = await formPost(port, '/bookapi', { action: 'get-books-html' }, aliceJar);
  assert.equal(htmlFrag.status, 200);
  assert.match(htmlFrag.body, /&lt;script&gt;xss&lt;\/script&gt;/);
  assert.doesNotMatch(htmlFrag.body, /<script>xss<\/script>/);

  // Bob's book (#3) cannot be edited by Alice
  const steal = await formPost(port, '/bookapi', { action: 'save-book', id: '3', title: 'Hijacked' }, aliceJar);
  assert.equal(steal.status, 404);

  // 9. File upload safety: reject .exe, accept .png, keep private
  const badUpload = await multipartPost(port, '/bookapi', { action: 'upload-cover', id: String(createdId) },
    { field: 'file', name: 'evil.exe', type: 'application/octet-stream', data: Buffer.from('MZ') }, aliceJar);
  assert.equal(badUpload.status, 400);

  const okUpload = await multipartPost(port, '/bookapi', { action: 'upload-cover', id: String(createdId) },
    { field: 'file', name: 'cover.png', type: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }, aliceJar);
  assert.equal(okUpload.status, 200);
  const storedName = JSON.parse(okUpload.body).data.storedName;
  assert.match(storedName, /^[0-9a-f-]+\.png$/);
  const directUpload = await request(port, 'GET', `/app_data/uploads/${storedName}`);
  assert.equal(directUpload.status, 404);

  // 10. Background work + owner-scoped polling
  const expStart = await formPost(port, '/bookapi', { action: 'start-export' }, aliceJar);
  assert.equal(expStart.status, 200);
  const taskId = JSON.parse(expStart.body).data.id;
  let status = '';
  for (let i = 0; i < 100 && status !== 'done'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const expPoll = await formPost(port, '/bookapi', { action: 'task-status', taskId }, aliceJar);
    assert.equal(expPoll.status, 200);
    status = JSON.parse(expPoll.body).data.status;
  }
  assert.equal(status, 'done');

  // Cleanup created book
  const del = await formPost(port, '/bookapi', { action: 'delete-book', id: String(createdId) }, aliceJar);
  assert.equal(del.status, 200);
});
