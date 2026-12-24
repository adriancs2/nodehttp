'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { HttpServer, ServerOptions } = require('../src');
const { onRequest, rootDir } = require('../examples/reference-app/Program');

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

test('reference app: serves its static folders and nothing outside them', async (t) => {
  const opts = new ServerOptions();
  opts.contentRoot = rootDir;
  opts.listenHttp('127.0.0.1', 0);
  const server = new HttpServer(opts);
  await server.start(onRequest);
  t.after(() => server.stop());
  const { port } = server.localEndpoints[0];

  assert.equal((await get(port, '/')).status, 200);
  const css = await get(port, '/css/site.css?v=1');
  assert.equal(css.status, 200);
  assert.equal(css.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal((await get(port, '/js/site.js')).status, 200);

  for (const p of ['/js/..%2fprogram.js', '/js/%2e%2e/program.js', '/css/..%5cprogram.js', '/js/..%2fcss/site.css']) {
    const r = await get(port, p);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.body, /use strict/);
  }
});
