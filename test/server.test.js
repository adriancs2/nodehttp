'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HttpServer, ServerOptions, HttpException, Request, Response, WebApp, HttpContext } = require('../src');

async function startServer(handler, configure) {
  const opts = new ServerOptions();
  opts.listenHttp('127.0.0.1', 0);
  opts.keepAliveTimeoutMs = 2000;
  if (configure) configure(opts);
  const server = new HttpServer(opts);
  await server.start(handler);
  const { port } = server.localEndpoints[0];
  return { server, port };
}

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('sync handler writes a buffered response with Content-Length', async () => {
  const { server, port } = await startServer((ctx) => {
    ctx.response.contentType = 'text/plain';
    ctx.response.write('hello ' + ctx.request.path);
  });
  try {
    const r = await request(port, { path: '/world' });
    assert.equal(r.status, 200);
    assert.equal(r.body, 'hello /world');
    assert.equal(r.headers['content-length'], String('hello /world'.length));
    assert.match(r.headers['content-type'], /text\/plain/);
  } finally {
    await server.stop();
  }
});

test('async handler and query/form parsing', async () => {
  const { server, port } = await startServer(async (ctx) => {
    await new Promise((r) => setTimeout(r, 5));
    const q = ctx.request.queryString.get('q');
    const f = ctx.request.form.get('name');
    ctx.response.write(JSON.stringify({ q, f }));
  });
  try {
    const r = await request(port, {
      method: 'POST',
      path: '/s?q=a%20b',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength('name=Zoe+K') },
      body: 'name=Zoe+K',
    });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { q: 'a b', f: 'Zoe K' });
  } finally {
    await server.stop();
  }
});

test('HttpException sets the status; other errors become 500', async () => {
  const { server, port } = await startServer((ctx) => {
    if (ctx.request.path === '/missing') throw new HttpException(404, 'nope <b>');
    throw new Error('boom');
  });
  try {
    const a = await request(port, { path: '/missing' });
    assert.equal(a.status, 404);
    assert.match(a.body, /nope &lt;b&gt;/);
    const b = await request(port, { path: '/x' });
    assert.equal(b.status, 500);
    assert.match(b.body, /500 Internal Server Error/);
  } finally {
    await server.stop();
  }
});

test('Response.end() stops the handler and still sends the response', async () => {
  let after = false;
  const { server, port } = await startServer((ctx) => {
    ctx.response.statusCode = 202;
    ctx.response.write('early');
    ctx.response.end();
    after = true;
  });
  try {
    const r = await request(port);
    assert.equal(r.status, 202);
    assert.equal(r.body, 'early');
    assert.equal(after, false);
  } finally {
    await server.stop();
  }
});

test('static file: ETag, 304 revalidation and byte ranges', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodehttp-'));
  fs.writeFileSync(path.join(dir, 'site.css'), 'body{color:red}');
  const { server, port } = await startServer((ctx) => {
    const r = ctx.response;
    if (!r.transmitFile(path.join(dir, ctx.request.path.slice(1)))) r.statusCode = 404;
  });
  try {
    const first = await request(port, { path: '/site.css' });
    assert.equal(first.status, 200);
    assert.equal(first.body, 'body{color:red}');
    assert.match(first.headers['content-type'], /text\/css/);
    const etag = first.headers.etag;
    assert.ok(etag);

    const cached = await request(port, { path: '/site.css', headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);

    const part = await request(port, { path: '/site.css', headers: { Range: 'bytes=0-3' } });
    assert.equal(part.status, 206);
    assert.equal(part.body, 'body');
    assert.equal(part.headers['content-range'], `bytes 0-3/${'body{color:red}'.length}`);
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized body gets 413', async () => {
  const { server, port } = await startServer(() => {}, (o) => { o.maxRequestBodySize = 10; });
  try {
    const r = await request(port, { method: 'POST', headers: { 'Content-Length': 100 }, body: 'x'.repeat(100) });
    assert.equal(r.status, 413);
  } finally {
    await server.stop();
  }
});

test('raw socket: keep-alive serves two pipelined requests', async () => {
  const { server, port } = await startServer((ctx) => {
    ctx.response.write('pong:' + ctx.request.path);
  });
  try {
    const result = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      let data = '';
      s.on('data', (d) => {
        data += d.toString('latin1');
        if ((data.match(/pong:/g) || []).length === 2) { s.end(); resolve(data); }
      });
      s.on('error', reject);
      s.write('GET /one HTTP/1.1\r\nHost: x\r\n\r\nGET /two HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    });
    assert.match(result, /pong:\/one/);
    assert.match(result, /pong:\/two/);
  } finally {
    await server.stop();
  }
});

test('raw socket: malformed request gets 400 and the connection closes', async () => {
  const { server, port } = await startServer(() => {});
  try {
    const text = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      let data = '';
      s.on('data', (d) => { data += d.toString('latin1'); });
      s.on('close', () => resolve(data));
      s.on('error', reject);
      s.write('GET / HTTP/1.1\nHost: x\n\n');
    });
    assert.match(text, /^HTTP\/1\.1 400 /);
  } finally {
    await server.stop();
  }
});

/** Sends raw bytes; resolves with everything received until the server closes (or after waitMs). */
function raw(port, text, waitMs = 3000) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text, 'latin1'));
    let data = '';
    const timer = setTimeout(() => { data += '[open]'; s.destroy(); }, waitMs);
    s.on('data', (d) => { data += d.toString('latin1'); });
    s.on('error', () => {});
    s.on('close', () => { clearTimeout(timer); resolve(data); });
  });
}

test('requests that llhttp accepts but RFC 9112 refuses never reach the handler', async () => {
  const seen = [];
  const { server, port } = await startServer((ctx) => { seen.push(ctx.request.rawUrl); });
  const H = 'Host: h\r\n';
  // Each is followed by a second request on the same connection, which must not be served either.
  const cases = [
    [400, 'GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n'],
    [400, 'GET / HTTP/1.1\r\nHost: a/b\r\n\r\n'],
    [400, 'GET / HTTP/1.1\r\nHost: a@b\r\n\r\n'],
    [400, `GET /a#b HTTP/1.1\r\n${H}\r\n`],
    [400, `GET * HTTP/1.1\r\n${H}\r\n`],
    [400, `GET http://user@evil/ HTTP/1.1\r\n${H}\r\n`],
    [400, 'GET http:///x HTTP/1.1\r\nHost: h\r\n\r\n'],
    [505, `GET / HTTP/2.0\r\n${H}\r\n`],
    [501, `POST / HTTP/1.1\r\n${H}Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`],
    [400, 'POST / HTTP/1.0\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n'],
    [501, `BREW / HTTP/1.1\r\n${H}\r\n`],
    [501, `CONNECT a:443 HTTP/1.1\r\n${H}\r\n`],
    [414, `GET /${'a'.repeat(70000)} HTTP/1.1\r\n${H}\r\n`],
    [431, `GET / HTTP/1.1\r\n${H}X: ${'a'.repeat(70000)}\r\n\r\n`],
  ];
  try {
    for (const [status, request] of cases) {
      const text = await raw(port, `${request}GET /second HTTP/1.1\r\n${H}\r\n`);
      const name = JSON.stringify(request.slice(0, 60));
      assert.match(text, new RegExp(`^HTTP/1\\.1 ${status} `), name);
      assert.equal(text.match(/HTTP\/1\.1 \d/g).length, 1, name);
      assert.match(text, /Connection: close/i, name);
      assert.doesNotMatch(text, /\[open\]/, name);
    }
    assert.deepEqual(seen, []);
  } finally {
    await server.stop();
  }
});

test('absolute request target: its host counts, its path is taken as sent', async () => {
  const { server, port } = await startServer((ctx) => {
    const r = ctx.request;
    ctx.response.write([r.url.host, r.headers.get('host'), r.head.path, r.path, r.queryString.get('a'), r.rawUrl].join('|'));
  });
  try {
    const text = await raw(port, 'GET http://right:81/x/%2e%2e/y?a=1 HTTP/1.1\r\nHost: wrong\r\nConnection: close\r\n\r\n');
    assert.match(text, /\r\n\r\nright:81\|right:81\|\/x\/%2e%2e\/y\|\/x\/\.\.\/y\|1\|\/x\/%2e%2e\/y\?a=1$/);
    assert.match(await raw(port, 'GET http://h?a=2 HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n'), /h\|h\|\/\|\/\|2\|\/\?a=2$/);
  } finally {
    await server.stop();
  }
});

test('request headers must arrive within requestHeadersTimeoutMs', async () => {
  const { server, port } = await startServer(() => {}, (o) => { o.requestHeadersTimeoutMs = 400; });
  try {
    assert.match(await raw(port, 'GET / HTTP/1.1\r\nHost:'), /^HTTP\/1\.1 408 /);
    assert.equal(await raw(port, ''), ''); // silent: closed without an answer
  } finally {
    await server.stop();
  }
});

test('WebApp helpers: encoders and mapPath containment', () => {
  assert.equal(WebApp.htmlEncode('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
  assert.equal(WebApp.htmlDecode('&lt;b&gt; &#65; &#x42;'), '<b> A B');
  assert.equal(WebApp.urlEncode('a b/é'), 'a+b%2f%c3%a9');
  assert.throws(() => WebApp.mapPath('../../etc/passwd'), HttpException);
});

test('mapPath: accepts normal paths, rejects ".." inside the root and other unsafe paths', () => {
  const root = WebApp.mapPath('~/');
  assert.equal(WebApp.mapPath('~/css/site.css'), path.join(root, 'css', 'site.css'));
  assert.equal(WebApp.mapPath('/css/site.css'), path.join(root, 'css', 'site.css'));
  assert.equal(WebApp.mapPath('css\\site.css'), path.join(root, 'css', 'site.css'));
  assert.equal(WebApp.mapPath('~/app_data/'), path.join(root, 'app_data', path.sep).slice(0, -1));
  assert.equal(WebApp.mapPath('./a..b/.well-known'), path.join(root, 'a..b', '.well-known'));
  for (const bad of ['/js/../engine/x.js', '/js/..\\engine\\x.js', '~/a/..', 'C:/x', '/a\0b', '/a\nb', '/a./b', '/a /b', '/js/.. /x']) {
    assert.throws(() => WebApp.mapPath(bad), (ex) => ex instanceof HttpException && ex.httpCode === 400, JSON.stringify(bad));
  }
});

test('Response facade: bufferOutput and suppressContent can be set', async () => {
  const { server, port } = await startServer(() => {
    if (Request.path === '/stream') {
      Response.bufferOutput = false;
      assert.equal(Response.bufferOutput, false);
      Response.write('a');
      Response.write('b');
    } else {
      Response.suppressContent = true;
      assert.equal(Response.suppressContent, true);
      Response.write('hidden');
    }
  });
  try {
    const s = await request(port, { path: '/stream' });
    assert.equal(s.status, 200);
    assert.equal(s.body, 'ab');
    assert.equal(s.headers['transfer-encoding'], 'chunked');
    const h = await request(port, { path: '/hidden' });
    assert.equal(h.status, 200);
    assert.equal(h.body, '');
    assert.equal(h.headers['content-length'], '0');
  } finally {
    await server.stop();
  }
});

test('setHeader replaces Content-Type and Location instead of sending them twice', async () => {
  const { server, port } = await startServer(() => {
    Response.setHeader('content-type', 'application/json');
    assert.equal(Response.contentType, 'application/json');
    Response.redirectLocation = '/old';
    Response.setHeader('Location', '/new');
    Response.write('{}');
  });
  try {
    const raw = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.rawHeaders));
      }).on('error', reject);
    });
    const values = (name) => raw.filter((_, i) => i % 2 === 1 && raw[i - 1].toLowerCase() === name);
    assert.deepEqual(values('content-type'), ['application/json; charset=utf-8']);
    assert.deepEqual(values('location'), ['/new']);
  } finally {
    await server.stop();
  }
});

test('HttpContext.current is only set inside a run', () => {
  assert.equal(HttpContext.current, null);
  assert.throws(() => Request.path, /only available during an active HTTP request/);
  assert.equal(typeof Response.write, 'function');
});
