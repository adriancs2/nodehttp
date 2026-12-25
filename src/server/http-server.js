'use strict';
// The listening server (port of cshttp HttpServer) on top of node:http and node:https.
// Node parses requests (llhttp) and manages sockets, keep-alive and pipelining. This class
// adds the cshttp rules: limits, error pages, forwarded headers, graceful shutdown, and the
// hand-off to the application handler.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { HttpRequest } = require('../web/request');
const { HttpResponse } = require('../web/response');
const { HttpContext } = require('../web/context');
const { HttpException, HttpResponseEndException } = require('../web/errors');
const { HttpStatus } = require('../core/headers');
const { htmlEncode } = require('../web/encoding');
const { WebApp } = require('../webapp');
const { checkRequest, parserProblem, toHead, readBody, connectionInfo } = require('./adapter');

const SEND_PIECE = 64 * 1024;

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
    this._busy = new Map(); // open socket (TLSSocket for HTTPS) -> requests being answered on it
    this._refused = new WeakSet(); // sockets with a refused request: nothing after it is answered
    this._responses = new WeakMap(); // socket -> node's latest ServerResponse on it
    this._served = new WeakMap(); // socket -> requests served on it
    this._tlsTimers = [];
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
      this._clearTlsTimers();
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
      // Node looks for connections over headersTimeout only this often (its default is 30 s).
      connectionsCheckingInterval: Math.min(Math.max(Math.floor(o.requestHeadersTimeoutMs / 4), 250), 5000),
      keepAliveTimeout: o.keepAliveTimeoutMs,
      requestTimeout: 0, // total time is not capped; body pacing is enforced in readBody
    };
    const listener = (req, res) => { this._onRequest(req, res, binding); };
    let srv;
    if (binding.isHttps) {
      const tls = this._loadTls(binding.tls);
      srv = https.createServer({ ...tls, ...nodeOptions, handshakeTimeout: o.tlsHandshakeTimeoutMs }, listener);
      this._watchTls(srv, binding, tls);
    } else {
      srv = http.createServer(nodeOptions, listener);
    }

    srv.maxConnections = o.maxConnections;
    srv.on('connection', (socket) => {
      // srv.maxConnections counts one listener only; the limit covers all of them together.
      if (o.maxConnections > 0 && this._sockets.size >= o.maxConnections) {
        socket.destroy();
        return;
      }
      this._totalConnections++;
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });
    // The socket requests arrive on: for HTTPS that is the TLS socket, not the TCP one.
    srv.on(binding.isHttps ? 'secureConnection' : 'connection', (socket) => {
      if (socket.destroyed) return;
      if (this.stopping) { socket.destroy(); return; }
      this._busy.set(socket, 0);
      socket.once('close', () => this._busy.delete(socket));
    });
    srv.on('clientError', (e, socket) => this._onClientError(e, socket));
    srv.on('connect', (req, socket) => this._refuseRaw(socket, { status: 501, message: 'CONNECT is not supported.' }));
    srv.on('tlsClientError', (e) => this.logMessage(`TLS handshake failed on ${binding}: ${e.message}`));
    return srv;
  }

  /** Returns node:tls options with certFile / keyFile read into cert / key. */
  _loadTls({ certFile, keyFile, ...tls }) {
    const read = (file) => fs.readFileSync(path.resolve(WebApp.applicationPhysicalPath, file));
    if (certFile) tls.cert = read(certFile);
    if (keyFile) tls.key = read(keyFile);
    return tls;
  }

  /**
   * Checks certFile / keyFile regularly and switches to a renewed certificate (Let's Encrypt)
   * without a restart. While the new files are unusable the old certificate stays in use.
   */
  _watchTls(srv, binding, current) {
    const interval = this.options.tlsReloadIntervalMs;
    if (!(interval > 0) || !(binding.tls.certFile || binding.tls.keyFile)) return;
    let lastError = null;
    const timer = setInterval(() => {
      try {
        const next = this._loadTls(binding.tls);
        if (String(next.cert) !== String(current.cert) || String(next.key) !== String(current.key)) {
          srv.setSecureContext(next); // throws when the certificate and key do not match
          current = next;
          this.logMessage(`Reloaded the TLS certificate for ${binding}`);
        }
        lastError = null;
      } catch (ex) {
        if (ex.message === lastError) return; // report each problem once, not on every check
        lastError = ex.message;
        const message = `Could not reload the TLS certificate for ${binding}, still using the old one: ${ex.message}`;
        if (typeof this.options.log === 'function') this.logMessage(message);
        else console.error(`[nodehttp] ${message}`);
      }
    }, interval);
    timer.unref();
    this._tlsTimers.push(timer);
  }

  _clearTlsTimers() {
    for (const t of this._tlsTimers) clearInterval(t);
    this._tlsTimers = [];
  }

  /**
   * Graceful stop: stops accepting, closes idle connections, lets running requests finish,
   * destroys the rest, then cancels background work and waits for it. The whole stop takes
   * at most shutdownTimeoutMs.
   */
  stop() {
    if (this._stopPromise) return this._stopPromise;
    this.stopping = true;
    this._clearTlsTimers();
    const deadline = Date.now() + this.options.shutdownTimeoutMs;
    this._stopPromise = (async () => {
      const closed = Promise.all(this._servers.map((s) => new Promise((resolve) => {
        s.close(() => resolve());
      })));
      // Not closeIdleConnections(): it misses connections that become idle just afterwards and
      // ones that never sent a request. Busy connections are closed in _trackRequest.
      for (const [socket, count] of [...this._busy]) if (count === 0) socket.destroySoon();
      const timer = setTimeout(() => {
        for (const socket of this._sockets) socket.destroy();
      }, this.options.shutdownTimeoutMs);
      await closed;
      clearTimeout(timer);
      if (this._started) await WebApp.initiateShutdown(Math.max(0, deadline - Date.now()));
    })();
    return this._stopPromise;
  }

  dispose() {
    return this.stop();
  }

  // ---- request pipeline ----

  /** Counts the request on its socket; during stop() the socket closes after its last response. */
  _trackRequest(socket, res) {
    if (!this._busy.has(socket)) return;
    this._busy.set(socket, this._busy.get(socket) + 1);
    res.once('close', () => {
      if (!this._busy.has(socket)) return;
      const count = this._busy.get(socket) - 1;
      this._busy.set(socket, count);
      if (this.stopping && count === 0) socket.destroySoon(); // sends what is still queued first
    });
  }

  /** Requests that Node's parser refused, and connections that took too long to send one. */
  _onClientError(err, socket) {
    const answered = this._responses.get(socket);
    const silent = err.code === 'ERR_HTTP_REQUEST_TIMEOUT' && socket.bytesRead === 0;
    const isHttp = err.code === 'ERR_HTTP_REQUEST_TIMEOUT' || String(err.code).startsWith('HPE_');
    // Nothing to answer: not an HTTP problem, no request at all, or an answer is already on its way.
    if (!isHttp || silent || !socket.writable || (answered && answered.headersSent && !answered.writableFinished)) {
      socket.destroy();
      return;
    }
    this._refuseRaw(socket, parserProblem(err));
  }

  /** Answers without a ServerResponse, then closes. */
  _refuseRaw(socket, { status, message }) {
    if (this._refused.has(socket)) return;
    this._refused.add(socket);
    socket.on('error', () => {});
    const body = `${status} ${HttpStatus.reasonPhrase(status)}: ${message}\r\n`;
    socket.end(`HTTP/1.1 ${status} ${HttpStatus.reasonPhrase(status)}\r\nDate: ${new Date().toUTCString()}\r\n`
      + `Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    // Not at once: closing with unread data resets the connection and the client may lose the answer.
    setTimeout(() => socket.destroy(), 500).unref();
  }

  /** Answers a request that Node accepted but checkRequest did not, then closes. */
  _refuseRequest(req, res, { status, message }) {
    this._refused.add(req.socket);
    const body = `${status} ${HttpStatus.reasonPhrase(status)}: ${message}\r\n`;
    res.writeHead(status, HttpStatus.reasonPhrase(status), {
      'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), Connection: 'close',
    });
    res.end(body);
  }

  async _onRequest(req, res, binding) {
    if (this._refused.has(req.socket)) return; // pipelined after a refused request
    this._responses.set(req.socket, res);
    const problem = checkRequest(req);
    if (problem) {
      this._refuseRequest(req, res, problem);
      return;
    }
    this._trackRequest(req.socket, res);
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
    /** Resolves when the client accepted the queued data, or closes the connection after sendTimeoutMs. */
    const drained = () => new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        res.removeListener('drain', done);
        res.removeListener('close', done);
        resolve();
      };
      if (this.options.sendTimeoutMs > 0) {
        timer = setTimeout(() => {
          this.logMessage(`Closed ${req.method} ${req.url}: the client stopped receiving the response.`);
          req.socket.destroy();
        }, this.options.sendTimeoutMs);
      }
      res.on('drain', done);
      res.on('close', done);
    });
    return {
      start(status, reason, headers) {
        const flat = [];
        for (const h of headers) flat.push(h.name, h.value);
        res.writeHead(status, reason, flat);
      },
      async write(buf) {
        // In pieces, so that the send timeout measures progress and not the size of the response.
        for (let i = 0; i < buf.length && !res.destroyed; i += SEND_PIECE) {
          if (!res.write(buf.subarray(i, i + SEND_PIECE))) await drained();
        }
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
    const message = `Unhandled exception for ${method} ${target}: ${ex && ex.stack ? ex.stack : ex}`;
    // Never lose an error silently: use the console when the application set no handler.
    if (typeof h !== 'function' && typeof this.options.log !== 'function') console.error(`[nodehttp] ${message}`);
    else this.logMessage(message);
  }
}

module.exports = { HttpServer };
