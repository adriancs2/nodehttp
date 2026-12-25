'use strict';
// Server configuration (cshttp ServerOptions / ServerBinding).
// Timeouts are in milliseconds.

const net = require('node:net');

class ServerBinding {
  constructor(address, port, tls = null) {
    this.address = address;
    this.port = port;
    this.tls = tls; // { certFile, keyFile } or { cert, key } makes the binding HTTPS
  }

  get isHttps() {
    return this.tls !== null;
  }

  toString() {
    return `${this.isHttps ? 'https' : 'http'}://${this.address}:${this.port}`;
  }
}

class ServerOptions {
  constructor() {
    /** @type {ServerBinding[]} */
    this.bindings = [];

    /** Wire-level header size limit (passed to node:http maxHeaderSize). */
    this.parser = {
      maxHeaderBytes: 32768,
    };

    /** Form / multipart limits. */
    this.request = {
      maxCollectionKeys: 1000,
      maxMultipartParts: 1000,
      maxMultipartHeaderBytes: 16384,
    };

    /** Largest request body accepted; larger gives 413. Default 30 MB. */
    this.maxRequestBodySize = 30 * 1024 * 1024;
    /** Concurrent connections over all listeners; extra connections are closed immediately. */
    this.maxConnections = 10000;
    /** 0 = unlimited. */
    this.maxRequestsPerConnection = 0;

    this.keepAliveTimeoutMs = 60000;
    this.requestHeadersTimeoutMs = 30000;
    this.bodyReadTimeoutMs = 30000;
    /** Minimum average body upload rate after the grace period; slower clients get 408. */
    this.minRequestBodyBytesPerSecond = 240;
    this.minDataRateGracePeriodMs = 5000;
    /** Longest wait for the client to accept the next 64 KB of a response; then the connection closes. 0 = never. */
    this.sendTimeoutMs = 60000;
    this.tlsHandshakeTimeoutMs = 10000;
    /** How often certFile / keyFile are checked for a renewed certificate. 0 = never. */
    this.tlsReloadIntervalMs = 600000;
    /** Total time stop() may take: running requests first, then background work. */
    this.shutdownTimeoutMs = 30000;

    /** Peer addresses whose X-Forwarded-For / X-Forwarded-Proto headers are believed. */
    this.trustedProxies = [];
    /** Server response header value; null omits it. */
    this.serverHeader = null;
    /** Application root for mapPath and relative static folders. */
    this.contentRoot = null;
    /** Include exception details in 500 pages. Development only. */
    this.detailedErrors = false;
    /**
     * (ctx, ex) => void. Called for unhandled exceptions and HttpExceptions with status 500 or
     * higher, in addition to the error page. When this and `log` are both null, those errors
     * are written to console.error.
     */
    this.onUnhandledException = null;
    /** (message) => void. Diagnostic messages from the server. */
    this.log = null;
  }

  /** listenHttp(port) listens on 127.0.0.1; use listenHttp('0.0.0.0', port) for all interfaces. */
  listenHttp(address, port) {
    if (typeof address === 'number') {
      port = address;
      address = '127.0.0.1';
    }
    this.bindings.push(new ServerBinding(address, port));
    return this;
  }

  /**
   * listenHttps(port, tls) listens on 127.0.0.1; listenHttps(address, port, tls) on the address.
   * tls: { certFile, keyFile } (PEM paths, reloaded when the files change) or { cert, key }
   * (PEM contents), plus any other node:tls option.
   */
  listenHttps(address, port, tls) {
    if (typeof address === 'number') {
      tls = port;
      port = address;
      address = '127.0.0.1';
    }
    if (!tls || !(tls.key || tls.keyFile) || !(tls.cert || tls.certFile)) {
      throw new TypeError('HTTPS needs certFile and keyFile (paths), or cert and key (PEM contents).');
    }
    this.bindings.push(new ServerBinding(address, port, tls));
    return this;
  }
}

module.exports = { ServerOptions, ServerBinding, isIP: net.isIP };
