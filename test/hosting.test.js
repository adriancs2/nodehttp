'use strict';
// HTTPS, port selection, shutdown time, connection limit, error reporting and transmitFile.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WebApp, HttpServer, ServerOptions, HttpException, HttpContext, Request, Response, StaticFiles, StaticFileOptions } = require('../src');
const { selfSigned } = require('./helpers/self-signed');

const ENV_PORTS = ['PORT', 'ASPNETCORE_PORT', 'HTTP_PLATFORM_PORT', 'ASPNETCORE_URLS'];
for (const name of ENV_PORTS) delete process.env[name];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function send(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    lib.request(url, { method, headers, agent: false, rejectUnauthorized: false }, (res) => {
      const cn = res.socket.getPeerCertificate ? res.socket.getPeerCertificate().subject.CN : null;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), cn }));
    }).on('error', reject).end();
  });
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehttp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePair(dir, pair) {
  fs.writeFileSync(path.join(dir, 'cert.pem'), pair.cert);
  fs.writeFileSync(path.join(dir, 'key.pem'), pair.key);
}

async function start(t, handler, configure) {
  const opts = new ServerOptions();
  opts.keepAliveTimeoutMs = 500;
  if (configure) configure(opts);
  if (opts.bindings.length === 0) opts.listenHttp(0);
  const server = new HttpServer(opts);
  await server.start(handler);
  t.after(() => server.stop());
  return server;
}

function captureConsoleError(t) {
  const lines = [];
  t.mock.method(console, 'error', (m) => lines.push(String(m)));
  return lines;
}

test('WebApp.run keeps bindings added with options.listenHttps', async (t) => {
  t.mock.method(console, 'log', () => {});
  const before = WebApp.options.bindings;
  WebApp.options.bindings = [];
  t.after(() => { WebApp.options.bindings = before; });
  WebApp.options.listenHttps(0, selfSigned('options.test'));
  const server = await WebApp.run(0, () => Response.write('ok'));
  t.after(() => server.stop());
  assert.equal((await send(`https://127.0.0.1:${server.localEndpoints[1].port}/`)).cn, 'options.test');
});

test('WebApp.run: HTTPS next to HTTP, HTTPS only, and automatic ports', async (t) => {
  const dir = tempDir(t);
  writePair(dir, selfSigned('run.test'));
  WebApp.contentRoot = dir;
  const logged = [];
  t.mock.method(console, 'log', (m) => logged.push(m));
  const handler = () => Response.write(`secure=${Request.isSecureConnection}`);

  assert.throws(() => WebApp.useHttps({ port: 0 }), /certFile and keyFile/);
  await assert.rejects(WebApp.run([], handler), /At least one port/);

  WebApp.useHttps({ port: 0, certFile: 'cert.pem', keyFile: 'key.pem' });
  const both = await WebApp.run(0, handler);
  const [plain, secure] = both.localEndpoints;
  assert.ok(plain.port > 0);
  assert.equal(WebApp.port, plain.port);
  assert.equal(plain.address, '127.0.0.1');
  assert.equal(secure.address, '127.0.0.1');
  assert.ok(logged[0].includes(`http://localhost:${plain.port}/, https://localhost:${secure.port}/`), logged[0]);
  assert.equal((await send(`http://127.0.0.1:${plain.port}/`)).body, 'secure=false');
  const r = await send(`https://127.0.0.1:${secure.port}/`);
  assert.equal(r.body, 'secure=true');
  assert.equal(r.cn, 'run.test');
  await both.stop();

  const only = await WebApp.run([], handler);
  assert.equal(only.localEndpoints.length, 1);
  assert.equal((await send(`https://127.0.0.1:${only.localEndpoints[0].port}/`)).body, 'secure=true');
  await only.stop();

  // A port assigned through the environment replaces the HTTP port and keeps HTTPS.
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((ok) => probe.once('listening', ok));
  const assigned = probe.address().port;
  await new Promise((ok) => probe.close(ok));
  process.env.HTTP_PLATFORM_PORT = String(assigned);
  t.after(() => { delete process.env.HTTP_PLATFORM_PORT; });
  const env = await WebApp.run(8080, handler);
  assert.equal(env.localEndpoints[0].port, assigned);
  assert.equal(WebApp.port, assigned);
  assert.equal(env.localEndpoints.length, 2);
  await env.stop();
  delete process.env.HTTP_PLATFORM_PORT;
});

test('HTTPS: a renewed certificate is used without a restart; a broken one is not', async (t) => {
  const errors = captureConsoleError(t);
  const dir = tempDir(t);
  const first = selfSigned('first.test');
  writePair(dir, first);
  const server = await start(t, () => Response.write('ok'), (o) => {
    o.contentRoot = dir;
    o.tlsReloadIntervalMs = 20;
    o.listenHttps(0, { certFile: 'cert.pem', keyFile: 'key.pem' });
  });
  const url = `https://127.0.0.1:${server.localEndpoints[0].port}/`;
  const waitFor = async (cn) => {
    for (let i = 0; i < 100; i++) {
      if ((await send(url)).cn === cn) return;
      await sleep(20);
    }
    assert.fail(`certificate ${cn} was not loaded`);
  };
  assert.equal((await send(url)).cn, 'first.test');

  // Certificate from another key: keep serving the old one and say so once.
  fs.writeFileSync(path.join(dir, 'cert.pem'), selfSigned('broken.test').cert);
  await sleep(150);
  assert.equal((await send(url)).cn, 'first.test');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Could not reload the TLS certificate/);

  writePair(dir, selfSigned('second.test'));
  await waitFor('second.test');
});

test('listenHttp(port) listens on the local machine only', () => {
  const o = new ServerOptions().listenHttp(8080).listenHttps(8443, { cert: 'c', key: 'k' });
  assert.deepEqual(o.bindings.map(String), ['http://127.0.0.1:8080', 'https://127.0.0.1:8443']);
});

test('stop(): shutdownTimeoutMs covers requests and background work together', async (t) => {
  let entered;
  const inHandler = new Promise((r) => { entered = r; });
  let aborted = false;
  let release; // lets the job end after the test, so later stop() calls do not wait for it
  const job = new Promise((r) => { release = r; });
  t.after(() => release());
  const server = await start(t, () => {
    WebApp.backgroundWork((signal) => { signal.addEventListener('abort', () => { aborted = true; }); return job; });
    entered();
    return new Promise(() => {}); // never finishes
  }, (o) => { o.shutdownTimeoutMs = 400; });
  const pending = send(`http://127.0.0.1:${server.localEndpoints[0].port}/`).catch(() => {});
  await inHandler;
  const started = Date.now();
  await server.stop();
  const took = Date.now() - started;
  assert.ok(took >= 350 && took < 700, `took ${took} ms`);
  assert.equal(aborted, true);
  await pending;
});

test('stop() is quick when nothing is running, and lets a running response finish', async (t) => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  let entered;
  const inHandler = new Promise((r) => { entered = r; });
  const server = await start(t, async () => {
    if (Request.path !== '/slow') { Response.write('ok'); return; }
    entered();
    await sleep(150);
    Response.write(big);
  }, (o) => {
    o.keepAliveTimeoutMs = 60000;
    o.shutdownTimeoutMs = 10000;
    o.listenHttp(0).listenHttps(0, selfSigned('stop.test'));
  });
  const [plain, secure] = server.localEndpoints;
  const httpAgent = new http.Agent({ keepAlive: true });
  const httpsAgent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });
  t.after(() => { httpAgent.destroy(); httpsAgent.destroy(); });
  const load = (lib, port, p, agent) => new Promise((resolve, reject) => {
    lib.get({ host: '127.0.0.1', port, path: p, agent }, (res) => {
      let size = 0;
      res.on('data', (c) => { size += c.length; });
      res.on('end', () => resolve(size));
    }).on('error', reject);
  });
  // Idle keep-alive connections on both listeners, and one that never sends a request.
  await load(http, plain.port, '/', httpAgent);
  await load(https, secure.port, '/', httpsAgent);
  const unused = net.connect(plain.port, '127.0.0.1');
  unused.on('error', () => {});
  t.after(() => unused.destroy());
  while (server.activeConnections < 3) await sleep(5);

  const slow = load(http, plain.port, '/slow', httpAgent);
  await inHandler;
  const started = Date.now();
  await server.stop();
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.equal(await slow, big.length);
  // The TCP socket under a TLS socket reports its close slightly later.
  for (let i = 0; i < 100 && server.activeConnections > 0; i++) await sleep(10);
  assert.equal(server.activeConnections, 0);
});

test('maxConnections covers all listeners together', async (t) => {
  const server = await start(t, () => Response.write('ok'), (o) => {
    o.maxConnections = 2;
    o.listenHttp(0).listenHttp(0);
  });
  const [a, b] = server.localEndpoints;
  const sockets = [];
  const open = async (port) => {
    const s = net.connect(port, '127.0.0.1');
    sockets.push(s);
    s.closed_ = new Promise((r) => { s.on('error', () => {}); s.on('close', () => r('closed')); });
    await new Promise((r) => s.once('connect', r));
    return s;
  };
  await open(a.port);
  const second = await open(b.port);
  const third = await open(b.port);
  assert.equal(await Promise.race([third.closed_, sleep(1000)]), 'closed');
  assert.equal(server.activeConnections, 2);
  assert.equal(await Promise.race([second.closed_, sleep(50)]), undefined);
  for (const s of sockets) s.destroy();
});

test('500 errors go to console.error unless the application handles them', async (t) => {
  const errors = captureConsoleError(t);
  const handler = () => {
    if (Request.path === '/missing') throw new HttpException(404, 'nope');
    throw new Error('boom');
  };
  const silent = await start(t, handler);
  const url = (s, p) => `http://127.0.0.1:${s.localEndpoints[0].port}${p}`;
  await send(url(silent, '/missing'));
  assert.equal(errors.length, 0);
  assert.equal((await send(url(silent, '/x'))).status, 500);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /GET \/x: Error: boom/);

  const seen = [];
  const handled = await start(t, handler, (o) => { o.onUnhandledException = (ctx, ex) => seen.push(ex.message); });
  await send(url(handled, '/x'));
  assert.deepEqual(seen, ['boom']);
  assert.equal(errors.length, 1);
});

test('a client that stops receiving is disconnected; a slow one that keeps going is not', async (t) => {
  const size = 20 * 1024 * 1024;
  const body = Buffer.alloc(size, 'x');
  const logged = [];
  const server = await start(t, () => Response.binaryWrite(body), (o) => {
    o.sendTimeoutMs = 300;
    o.log = (m) => logged.push(m);
  });
  const { port } = server.localEndpoints[0];
  const connect = () => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => { s.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'); resolve(s); });
    s.on('error', () => {});
    t.after(() => s.destroy());
  });

  const stalled = await connect();
  stalled.pause();
  for (let i = 0; i < 150 && server.activeRequests > 0 || i < 10; i++) await sleep(20);
  assert.equal(server.activeRequests, 0);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /stopped receiving/);

  // Pauses shorter than the timeout; the whole transfer takes longer than the timeout.
  const slow = await connect();
  let received = 0;
  let next = 2 * 1024 * 1024;
  const started = Date.now();
  await new Promise((resolve) => {
    slow.on('data', (c) => {
      received += c.length;
      if (received >= next) { next += 2 * 1024 * 1024; slow.pause(); setTimeout(() => slow.resume(), 60); }
    });
    slow.on('close', resolve);
  });
  assert.ok(received > size, `received ${received}`);
  assert.ok(Date.now() - started > 400);
  assert.equal(logged.length, 1);
});

test('files and folders starting with "." are not served, except .well-known', async (t) => {
  const dir = tempDir(t);
  for (const d of ['.git', '.well-known']) fs.mkdirSync(path.join(dir, d));
  for (const f of ['.env.json', '.git/data.json', '.well-known/security.txt', 'a.json']) fs.writeFileSync(path.join(dir, f), 'content');
  const files = new StaticFileOptions('/', dir);
  const server = await start(t, () => {
    if (Request.queryString.get('send')) {
      if (Request.queryString.get('type')) Response.contentType = 'application/json';
      if (!Response.transmitFile(path.join(dir, Request.path.slice(1)))) Response.statusCode = 404;
      return;
    }
    StaticFiles.tryServe(HttpContext.current, files);
  });
  const status = async (p) => (await send(`http://127.0.0.1:${server.localEndpoints[0].port}${p}`)).status;
  assert.equal(await status('/a.json'), 200);
  assert.equal(await status('/.well-known/security.txt'), 200);
  assert.equal(await status('/.env.json'), 404);
  assert.equal(await status('/.git/data.json'), 404);
  assert.equal(await status('/.env.json?send=1'), 404);
  assert.equal(await status('/.env.json?send=1&type=1'), 200); // chosen by the application
});

test('transmitFile with an explicit content type: validators and ranges, private caching', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'report.dat'); // unknown extension
  fs.writeFileSync(file, '0123456789');
  const server = await start(t, () => {
    if (Request.path === '/unknown') { Response.write(String(Response.transmitFile(file))); return; }
    if (Request.path === '/error') Response.statusCode = 503;
    if (Request.path === '/own') Response.setHeader('ETag', '"mine"');
    Response.contentType = 'application/pdf';
    if (Request.path === '/length') { Response.bufferOutput = false; Response.appendHeader('Content-Length', '10'); }
    assert.equal(Response.transmitFile(file), true);
  });
  const base = `http://127.0.0.1:${server.localEndpoints[0].port}`;

  assert.equal((await send(`${base}/unknown`)).body, 'false');

  const full = await send(`${base}/`);
  assert.equal(full.body, '0123456789');
  assert.equal(full.headers['content-type'], 'application/pdf');
  assert.equal(full.headers['cache-control'], 'private');
  const { etag } = full.headers;
  assert.ok(etag);
  assert.equal((await send(`${base}/`, { headers: { 'If-None-Match': etag } })).status, 304);
  const part = await send(`${base}/`, { headers: { Range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(part.body, '234');

  // Sent whole: POST results, error pages, and responses with their own ETag.
  assert.equal((await send(`${base}/`, { method: 'POST' })).body, '0123456789');
  const err = await send(`${base}/error`, { headers: { 'If-None-Match': etag, Range: 'bytes=2-4' } });
  assert.equal(err.status, 503);
  assert.equal(err.body, '0123456789');
  const own = await send(`${base}/own`, { headers: { Range: 'bytes=2-4' } });
  assert.equal(own.status, 200);
  assert.equal(own.headers.etag, '"mine"');
  const length = await send(`${base}/length`, { headers: { Range: 'bytes=2-4' } });
  assert.equal(length.status, 200);
  assert.equal(length.body, '0123456789');
});
