'use strict';
// The listening server (port of cshttp HttpServer) on top of node:http and node:https.
// Node parses requests (llhttp) and manages sockets, keep-alive and pipelining. This class
// adds the cshttp rules: limits, error pages, forwarded headers, graceful shutdown, and the
// hand-off to the application handler.

const http = require('node:http');
const https = require('node:https');
const { HttpRequest } = require('../web/request');
const { HttpResponse } = require('../web/response');
const { HttpContext } = require('../web/context');
const { HttpException, HttpResponseEndException } = require('../web/errors');
const { HttpStatus } = require('../core/headers');
const { htmlEncode } = require('../web/encoding');
const { WebApp } = require('../webapp');
const { toHead, readBody, connectionInfo } = require('./adapter');

class HttpServer {
  /** @param options ServerOptions (see web/options.js) */
  constructor(options) {
    if (!options) throw new TypeError('options is required.');
    this.options = options;
    this.handler = null;
    this.stopping = false;
    this.localEndpoints = [];
    this._servers = [];
    this._sockets = new Set();
    this._served = new WeakMap(); // socket -> requests served on it
    this._started = false;
    this._stopPromise = null;
    this._activeRequests = 0;
    this._totalConnections = 0;
    this._totalRequests = 0;
  }

  get activeConnections() { return this._sockets.size; }
  get activeRequests() { return this._activeRequests; }
  get totalConnections() { return this._totalConnections; }
  get totalRequests() { return this._totalRequests; }
  get isStopping() { return this.stopping; }

  /**
   * Binds every endpoint and starts accepting. Resolves once all listeners are up.
   * handler(ctx) is called per request; it may return a promise.
   */
  async start(handler) {
    if (typeof handler !== 'function') throw new TypeError('handler is required.');
    if (this._started) throw new Error('The server was already started.');
    if (this.options.bindings.length === 0) throw new Error('No bindings configured. Call listenHttp or listenHttps.');
    this._started = true;
    this.handler = handler;
    WebApp.beginHosting(this.options.contentRoot);

    try {
      for (const binding of this.options.bindings) {
        const srv = this._createNodeServer(binding);
        await new Promise((resolve, reject) => {
          const onError = (e) => reject(e);
          srv.once('error', onError);
          srv.listen({ port: binding.port, host: binding.address }, () => {
            srv.removeListener('error', onError);
            resolve();
          });
        });
        srv.on('error', (e) => this.logMessage(`Listener error on ${binding}: ${e.message}`));
        this._servers.push(srv);
        const a = srv.address();
        this.localEndpoints.push({ address: a.address, port: a.port });
      }
    } catch (ex) {
      for (const s of this._servers) { try { s.close(); } catch { /* ignore */ } }
      this._servers = [];
      throw ex;
    }
  }

  _createNodeServer(binding) {
    const o = this.options;
    const nodeOptions = {
      maxHeaderSize: o.parser.maxHeaderBytes,
      headersTimeout: o.requestHeadersTimeoutMs,
      keepAliveTimeout: o.keepAliveTimeoutMs,
      requestTimeout: 0, // total time is not capped; body pacing is enforced in readBody
    };
    const listener = (req, res) => { this._onRequest(req, res, binding); };
    const srv = binding.isHttps
      ? https.createServer({ ...binding.tls, ...nodeOptions, handshakeTimeout: o.tlsHandshakeTimeoutMs }, listener)
      : http.createServer(nodeOptions, listener);

    srv.maxConnections = o.maxConnections;
    srv.on('connection', (socket) => {
      this._totalConnections++;
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });
    srv.on('tlsClientError', (e) => this.logMessage(`TLS handshake failed on ${binding}: ${e.message}`));
    return srv;
  }

  /**
   * Graceful stop: stops accepting, closes idle connections, lets running requests finish
   * (up to shutdownTimeoutMs), then destroys the rest and waits for background work.
   */
  stop() {
    if (this._stopPromise) return this._stopPromise;
    this.stopping = true;
    this._stopPromise = (async () => {
      const closed = Promise.all(this._servers.map((s) => new Promise((resolve) => {
        s.close(() => resolve());
        s.closeIdleConnections();
      })));
      const timer = setTimeout(() => {
        for (const socket of this._sockets) socket.destroy();
      }, this.options.shutdownTimeoutMs);
      await closed;
      clearTimeout(timer);
      if (this._started) await WebApp.initiateShutdown(this.options.shutdownTimeoutMs);
    })();
    return this._stopPromise;
  }

  dispose() {
    return this.stop();
  }

  // ---- request pipeline ----

  async _onRequest(req, res, binding) {
    this._totalRequests++;
    this._activeRequests++;
    try {
      const max = this.options.maxRequestsPerConnection;
      const served = (this._served.get(req.socket) || 0) + 1;
      this._served.set(req.socket, served);
      const head = toHead(req, !this.stopping && !(max > 0 && served >= max));
      const response = new HttpResponse(this._sinkFor(req, res), head, this.options.serverHeader);

      let ctx = null;
      try {
        const body = await readBody(req, head, {
          maxBytes: this.options.maxRequestBodySize,
          bodyReadTimeoutMs: this.options.bodyReadTimeoutMs,
          minRate: this.options.minRequestBodyBytesPerSecond,
          graceMs: this.options.minDataRateGracePeriodMs,
        });
        const request = new HttpRequest(head, body, connectionInfo(req, binding, this.options.trustedProxies), this.options.request);
        ctx = new HttpContext(request, response);
        await HttpContext.run(ctx, () => this.handler(ctx));
      } catch (ex) {
        if (!(ex instanceof HttpResponseEndException) && !this._renderError(ctx, response, ex, head)) {
          req.socket.destroy();
          return;
        }
      }

      try {
        await response.complete();
      } catch (ex) {
        if (!this._renderError(ctx, response, ex, head)) { req.socket.destroy(); return; }
        try {
          await response.complete();
        } catch {
          req.socket.destroy();
        }
      }
    } finally {
      this._activeRequests--;
    }
  }

  /** The sink HttpResponse writes to: maps its calls onto node's ServerResponse. */
  _sinkFor(req, res) {
    return {
      start(status, reason, headers) {
        const flat = [];
        for (const h of headers) flat.push(h.name, h.value);
        res.writeHead(status, reason, flat);
      },
      write(buf) {
        if (res.destroyed) return Promise.resolve();
        if (res.write(buf)) return Promise.resolve();
        return new Promise((resolve) => {
          const done = () => {
            res.removeListener('drain', done);
            res.removeListener('close', done);
            resolve();
          };
          res.on('drain', done);
          res.on('close', done);
        });
      },
      end() {
        if (!res.destroyed) res.end();
        return Promise.resolve();
      },
      get isConnected() {
        return !res.destroyed && !req.socket.destroyed;
      },
    };
  }

  /** Writes an error page for a failed request. Returns false when it cannot be sent. */
  _renderError(ctx, response, ex, head) {
    const hx = ex instanceof HttpException ? ex : null;
    const status = hx ? hx.httpCode : 500;
    if (status >= 500) this.reportError(ctx, head, ex);
    if (response.headersWritten) return false; // too late for an error page
    try {
      response.reset();
      response.statusCode = status;
      response.contentType = 'text/html';
      response.cacheControl = 'no-store';
      const title = `${status} ${HttpStatus.reasonPhrase(status)}`;
      let detail = '';
      if (this.options.detailedErrors) detail = `<pre>${htmlEncode(ex && ex.stack ? ex.stack : String(ex))}</pre>`;
      else if (hx && status < 500) detail = `<p>${htmlEncode(hx.message)}</p>`;
      response.write(`<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${title}</h1>${detail}</body></html>`);
      return true;
    } catch {
      return false;
    }
  }

  // ---- diagnostics ----

  logMessage(message) {
    const log = this.options.log;
    if (typeof log !== 'function') return;
    try { log(message); } catch { /* logging must not break the server */ }
  }

  reportError(ctx, head, ex) {
    const h = this.options.onUnhandledException;
    if (typeof h === 'function') {
      try { h(ctx, ex); } catch { /* ignore */ }
    }
    const method = head ? head.method : '?';
    const target = head ? head.target : '?';
    this.logMessage(`Unhandled exception for ${method} ${target}: ${ex && ex.stack ? ex.stack : ex}`);
  }
}

module.exports = { HttpServer };
