'use strict';
// Beginner-friendly entry point (port of cshttp WebApp, Request/Response helpers and
// HttpUtility encoders). Start a server with WebApp.run(8080, handler).

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { HttpException } = require('./web/errors');
const { ServerOptions } = require('./web/options');
const enc = require('./web/encoding');

const state = {
  options: null,
  port: 8080,
  ports: [8080],
  address: '127.0.0.1',
  useEnvironmentPort: true,
  https: null,        // settings from useHttps()
  httpsBinding: null, // the binding run() made from them
  root: null,
  controller: new AbortController(),
  pending: new Set(),
  shuttingDown: false,
  backgroundWorkError: null,
};

function defaultBaseDir() {
  const entry = require.main ? require.main.filename : (process.argv[1] || process.cwd());
  return path.dirname(entry);
}

function getOptions() {
  if (!state.options) {
    const o = new ServerOptions();
    o.contentRoot = defaultBaseDir();
    state.options = o;
  }
  return state.options;
}

function setApplicationPhysicalPath(p) {
  if (!p) throw new TypeError('path is required.');
  const full = path.resolve(p);
  state.root = full.endsWith(path.sep) ? full : full + path.sep;
  if (state.options) state.options.contentRoot = state.root.replace(/[\\/]+$/, '');
}

function autoFindContentRoot() {
  let dir = defaultBaseDir();
  for (;;) {
    if (isDir(path.join(dir, 'css')) && isDir(path.join(dir, 'js'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return defaultBaseDir();
}

const isDir = (p) => {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
};

function validatePort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError('Port must be between 0 and 65535.');
  }
}

/** Reads ASPNETCORE_PORT, HTTP_PLATFORM_PORT, ASPNETCORE_URLS and PORT. Returns null if none is set. */
function resolveEnvironmentBinding(env = process.env) {
  const parsePort = (v) => {
    if (!v) return null;
    const t = String(v).trim();
    if (!/^\d+$/.test(t)) return null;
    const p = Number(t);
    return p > 0 && p <= 65535 ? p : null;
  };

  let p = parsePort(env.ASPNETCORE_PORT);
  if (p) return { port: p, address: '127.0.0.1', trustLoopback: true };
  p = parsePort(env.HTTP_PLATFORM_PORT);
  if (p) return { port: p, address: '127.0.0.1', trustLoopback: true };

  const urls = env.ASPNETCORE_URLS;
  if (urls) {
    for (const raw of urls.split(';').map((s) => s.trim()).filter(Boolean)) {
      if (!/^http:\/\//i.test(raw)) continue;
      let hostPort = raw.slice(7);
      const slash = hostPort.indexOf('/');
      if (slash >= 0) hostPort = hostPort.slice(0, slash);
      const colon = hostPort.lastIndexOf(':');
      if (colon <= 0 || colon === hostPort.length - 1) continue;
      const port = parsePort(hostPort.slice(colon + 1));
      if (!port) continue;
      const hostPart = hostPort.slice(0, colon).trim();
      const bare = hostPart.replace(/^\[|\]$/g, '');
      let address;
      if (['*', '+', '0.0.0.0', '::'].includes(bare)) address = '0.0.0.0';
      else if (['localhost', '127.0.0.1', '::1'].includes(bare.toLowerCase())) address = '127.0.0.1';
      else address = net.isIP(bare) ? bare : '127.0.0.1';
      return { port, address, trustLoopback: true };
    }
  }

  p = parsePort(env.PORT);
  if (p) return { port: p, address: '0.0.0.0', trustLoopback: true };
  return null;
}

/** Physical root of the application, always ending with a path separator. */
function applicationPhysicalPath() {
  if (!state.root) {
    const initial = state.options && state.options.contentRoot ? state.options.contentRoot : defaultBaseDir();
    setApplicationPhysicalPath(initial);
  }
  return state.root;
}

/**
 * Maps "~/x", "/x" or "x" to a physical path under the application root.
 * Throws HttpException(400) for ":", control characters, ".." segments (even when the result
 * would stay under the root, so "/js/../engine/x.js" cannot reach a private folder) and
 * segments ending with a dot or space, which Windows silently strips.
 * Backslashes are treated as "/".
 */
function mapPath(virtualPath) {
  const root = applicationPhysicalPath();
  const rootNoSep = root.replace(/[\\/]+$/, '');
  if (!virtualPath || virtualPath === '~' || virtualPath === '~/' || virtualPath === '/') return rootNoSep;
  if (virtualPath.includes(':')) {
    throw new HttpException(400, `'${virtualPath}' is a physical path, but a virtual path was expected.`);
  }
  if (/[\x00-\x1f]/.test(virtualPath)) throw new HttpException(400, 'The path contains control characters.');
  let v = virtualPath.replace(/\\/g, '/');
  if (v.startsWith('~/')) v = v.slice(2);
  else if (v.startsWith('/')) v = v.slice(1);
  const segments = v.split('/');
  if (segments.includes('..')) throw new HttpException(400, "The path must not contain '..' segments.");
  if (segments.some((s) => s !== '.' && /[. ]$/.test(s))) {
    throw new HttpException(400, 'Path segments must not end with a dot or space.');
  }
  const full = path.resolve(path.join(rootNoSep, ...segments));
  const rel = path.relative(rootNoSep, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HttpException(400, 'Cannot use a leading .. to exit above the top directory.');
  }
  return full;
}

function report(ex) {
  const handler = state.backgroundWorkError;
  if (typeof handler === 'function') {
    try { handler(ex); } catch { /* ignore */ }
  } else {
    console.error(`[nodehttp] Background work item failed: ${ex && ex.stack ? ex.stack : ex}`);
  }
}

/** Starts a background job tracked for graceful shutdown. fn receives an AbortSignal. */
function backgroundWork(fn) {
  if (typeof fn !== 'function') throw new TypeError('workItem is required.');
  if (state.shuttingDown) return;
  const signal = state.controller.signal;
  const p = Promise.resolve()
    .then(() => fn(signal))
    .catch((ex) => {
      if (!(signal.aborted && ex && ex.name === 'AbortError')) report(ex);
    })
    .finally(() => state.pending.delete(p));
  state.pending.add(p);
}

/** Cancels background work and waits up to timeoutMs. Resolves true if all finished. */
async function initiateShutdown(timeoutMs) {
  state.shuttingDown = true;
  state.controller.abort();
  const all = Promise.all([...state.pending]).then(() => 'done');
  const timer = new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), timeoutMs);
    t.unref();
  });
  return (await Promise.race([all, timer])) === 'done';
}

function beginHosting(physicalPath) {
  if (physicalPath) setApplicationPhysicalPath(physicalPath);
  if (state.shuttingDown) {
    state.shuttingDown = false;
    state.controller = new AbortController();
  }
}

/**
 * Makes run() listen for HTTPS as well. Call it before run().
 * certFile / keyFile are PEM paths (relative ones start at the application root) and are
 * reloaded when they change, so renewed certificates need no restart. cert / key take PEM
 * contents instead. address defaults to WebApp.address. Other properties go to node:tls.
 */
function useHttps({ port = 443, address = null, ...tls } = {}) {
  validatePort(port);
  new ServerOptions().listenHttps('127.0.0.1', port, tls); // reports missing settings right away
  state.https = { port, address, tls };
}

/**
 * Starts the server and returns it (Node keeps running while it listens).
 * Usage: WebApp.run(handler) | WebApp.run(8080, handler) | WebApp.run(8080, 9090, handler)
 *        | WebApp.run([8080, 9090], handler).
 * Port 0 lets the operating system choose a free port; read it from WebApp.port afterwards.
 * HTTPS comes from WebApp.useHttps() or WebApp.options.listenHttps(); with either of them,
 * WebApp.run([], handler) listens for HTTPS only.
 * Ctrl+C / SIGTERM stop the server gracefully.
 */
async function run(...args) {
  const handler = args.pop();
  if (typeof handler !== 'function') throw new TypeError('handler is required.');
  let ports;
  if (args.length === 0) ports = state.ports;
  else if (Array.isArray(args[0])) ports = args[0];
  else ports = args;
  const opts = getOptions();
  const secure = opts.bindings.filter((b) => b.isHttps && b !== state.httpsBinding);
  if (!ports || (ports.length === 0 && !state.https && secure.length === 0)) {
    throw new RangeError('At least one port must be specified.');
  }
  ports.forEach(validatePort);

  if (!opts.contentRoot) opts.contentRoot = defaultBaseDir();

  let bind = state.address || '127.0.0.1';
  let effective = ports;
  const env = state.useEnvironmentPort ? resolveEnvironmentBinding() : null;
  if (env) {
    effective = [env.port];
    state.ports = effective;
    bind = env.address;
    if (env.trustLoopback) {
      for (const a of ['127.0.0.1', '::1']) if (!opts.trustedProxies.includes(a)) opts.trustedProxies.push(a);
    }
  }

  const { HttpServer } = require('./server/http-server');
  opts.bindings = [];
  for (const p of effective) opts.listenHttp(bind, p);
  opts.bindings.push(...secure);
  if (state.https) {
    const { address, port, tls } = state.https;
    opts.listenHttps(address || state.address || '127.0.0.1', port, tls);
    state.httpsBinding = opts.bindings[opts.bindings.length - 1];
  }

  const server = new HttpServer(opts);
  await server.start(handler);
  // Endpoints are in binding order and hold the real port, also when port 0 was requested.
  state.port = server.localEndpoints[0].port;
  const urls = opts.bindings.map((b, i) => {
    const wildcard = b.address === '0.0.0.0' || b.address === '::';
    return `${b.isHttps ? 'https' : 'http'}://${wildcard ? '*' : 'localhost'}:${server.localEndpoints[i].port}/`;
  });
  console.log(`Server running at ${urls.join(', ')} (Press Ctrl+C to stop)`);

  const shutdown = () => { server.stop().finally(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return server;
}

const WebApp = {
  get options() { return getOptions(); },
  set options(value) { state.options = value; },

  get contentRoot() {
    const o = getOptions();
    if (!o.contentRoot || o.contentRoot === defaultBaseDir()) {
      const auto = autoFindContentRoot();
      o.contentRoot = auto;
      setApplicationPhysicalPath(auto);
    }
    return o.contentRoot;
  },
  set contentRoot(value) {
    getOptions().contentRoot = value;
    if (value) setApplicationPhysicalPath(value);
  },

  get applicationPhysicalPath() { return applicationPhysicalPath(); },
  setApplicationPhysicalPath,

  get port() { return state.port; },
  set port(value) {
    validatePort(value);
    state.port = value;
    state.ports = [value];
  },

  get ports() { return state.ports.slice(); },
  set ports(value) {
    if (!value || value.length === 0) throw new RangeError('At least one port must be specified.');
    value.forEach(validatePort);
    state.ports = value.slice();
    state.port = value[0];
  },

  get address() { return state.address; },
  set address(value) { state.address = value; },

  get useEnvironmentPort() { return state.useEnvironmentPort; },
  set useEnvironmentPort(value) { state.useEnvironmentPort = !!value; },

  get backgroundWorkError() { return state.backgroundWorkError; },
  set backgroundWorkError(value) { state.backgroundWorkError = value; },

  get shutdownInitiated() { return state.shuttingDown; },
  get shutdownSignal() { return state.controller.signal; },
  get pendingBackgroundWorkItems() { return state.pending.size; },

  run,
  useHttps,
  resolveEnvironmentBinding,
  mapPath,
  beginHosting,
  backgroundWork,
  initiateShutdown,

  htmlEncode: enc.htmlEncode,
  htmlAttributeEncode: enc.htmlAttributeEncode,
  htmlDecode: enc.htmlDecode,
  urlEncode: enc.urlEncode,
  urlPathEncode: enc.urlPathEncode,
  urlDecode: enc.urlDecode,
  javaScriptStringEncode: enc.javaScriptStringEncode,
  parseQueryString: enc.parseQueryString,
};

module.exports = { WebApp };
