'use strict';
// Request-side features built on node:http: query, headers, cookies, bodies, forms, uploads.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { HttpServer, ServerOptions } = require('../src');

async function startServer(handler) {
  const opts = new ServerOptions();
  opts.listenHttp('127.0.0.1', 0);
  const server = new HttpServer(opts);
  await server.start(handler);
  return { server, port: server.localEndpoints[0].port };
}

function send(port, { method = 'GET', path = '/', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Handler that answers with JSON describing what the request layer exposed. */
function describe(ctx) {
  const r = ctx.request;
  const info = {
    method: r.httpMethod,
    path: r.path,
    rawUrl: r.rawUrl,
    q: r.queryString.get('q'),
    tags: r.queryString.getValues('tag'),
    userAgent: r.userAgent,
    accept: r.headers.get('accept'),
    cookie: r.cookies.get('theme') ? r.cookies.get('theme').value : null,
    text: r.bodyText,
    form: r.form ? Object.fromEntries([...r.form.entries()].map(([k, v]) => [k, v])) : null,
    contentType: r.contentType,
    isSecure: r.isSecureConnection,
    local: r.isLocal,
  };
  ctx.response.contentType = 'application/json';
  ctx.response.write(JSON.stringify(info));
  return info;
}

test('query string, path and raw URL', async () => {
  const { server, port } = await startServer(describe);
  try {
    const r = await send(port, { path: '/search/a%20b/?q=node&tag=a&tag=b' });
    const j = JSON.parse(r.body);
    assert.equal(j.path, '/search/a b'); // percent-decoded, trailing slash trimmed
    assert.equal(j.rawUrl, '/search/a%20b/?q=node&tag=a&tag=b');
    assert.equal(j.q, 'node');
    assert.deepEqual(j.tags, ['a', 'b']);
    assert.equal(j.isSecure, false);
    assert.equal(j.local, true);
  } finally {
    await server.stop();
  }
});

test('headers: lookup is case-insensitive and cookies are parsed', async () => {
  const { server, port } = await startServer(describe);
  try {
    const r = await send(port, {
      headers: { 'User-Agent': 'tester/1.0', Accept: 'text/html', Cookie: 'theme=dark; lang=en' },
    });
    const j = JSON.parse(r.body);
    assert.equal(j.userAgent, 'tester/1.0');
    assert.equal(j.accept, 'text/html');
    assert.equal(j.cookie, 'dark');
  } finally {
    await server.stop();
  }
});

test('text body and urlencoded form post', async () => {
  const { server, port } = await startServer(describe);
  try {
    const text = await send(port, {
      method: 'POST', path: '/x', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'hello body',
    });
    assert.equal(JSON.parse(text.body).text, 'hello body');

    const form = await send(port, {
      method: 'POST',
      path: '/f',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'name=Zoe+K&city=%E6%9D%B1%E4%BA%AC',
    });
    assert.deepEqual(JSON.parse(form.body).form, { name: 'Zoe K', city: '\u6771\u4eac' });
  } finally {
    await server.stop();
  }
});

test('multipart upload: text field and file part', async () => {
  const seen = {};
  const { server, port } = await startServer(async (ctx) => {
    const f = ctx.request.form;
    seen.title = f.get('title');
    const file = ctx.request.files.get('file');
    seen.fileName = file.fileName;
    seen.type = file.contentType;
    seen.bytes = (await file.toBuffer()).toString('utf8');
    ctx.response.write('ok');
  });
  try {
    const boundary = 'XyZ123';
    const body = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="title"',
      '',
      'My doc',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="a.txt"',
      'Content-Type: text/plain',
      '',
      'hello file',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    const r = await send(port, {
      method: 'POST',
      path: '/upload',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    assert.equal(r.status, 200);
    assert.equal(seen.title, 'My doc');
    assert.equal(seen.fileName, 'a.txt');
    assert.equal(seen.type, 'text/plain');
    assert.equal(seen.bytes, 'hello file');
  } finally {
    await server.stop();
  }
});

test('chunked request body is read completely', async () => {
  const { server, port } = await startServer(describe);
  try {
    const r = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/c', agent: false,
        headers: { 'Transfer-Encoding': 'chunked', 'Content-Type': 'text/plain' },
      }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; });
        res.on('end', () => resolve(d));
      });
      req.on('error', reject);
      req.write('Wiki');
      req.end('pedia');
    });
    assert.equal(JSON.parse(r).text, 'Wikipedia');
  } finally {
    await server.stop();
  }
});

test('request body over the limit gets 413', async () => {
  const opts = new ServerOptions();
  opts.listenHttp('127.0.0.1', 0);
  opts.maxRequestBodySize = 8;
  const server = new HttpServer(opts);
  await server.start(() => {});
  try {
    const r = await send(server.localEndpoints[0].port, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'this body is too long',
    });
    assert.equal(r.status, 413);
  } finally {
    await server.stop();
  }
});

