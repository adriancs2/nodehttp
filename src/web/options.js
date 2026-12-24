'use strict';
// Server configuration (cshttp ServerOptions / ServerBinding).
// Timeouts are in milliseconds.

const net = require('node:net');

class ServerBinding {
  constructor(address, port, tls = null) {
    this.address = address;
    this.port = port;
    this.tls = tls; // { key, cert, ... } makes the binding HTTPS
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
    /** Concurrent connections; extra connections are closed immediately. */
    this.maxConnections = 10000;
    /** 0 = unlimited. */
    this.maxRequestsPerConnection = 0;

    this.keepAliveTimeoutMs = 60000;
    this.requestHeadersTimeoutMs = 30000;
    this.bodyReadTimeoutMs = 30000;
    /** Minimum average body upload rate after the grace period; slower clients get 408. */
    this.minRequestBodyBytesPerSecond = 240;
    this.minDataRateGracePeriodMs = 5000;
    this.tlsHandshakeTimeoutMs = 10000;
    /** Time stop() waits for running requests before forcing connections closed. */
    this.shutdownTimeoutMs = 30000;

    /** Peer addresses whose X-Forwarded-For / X-Forwarded-Proto headers are believed. */
    this.trustedProxies = [];
    /** Server response header value; null omits it. */
    this.serverHeader = null;
    /** Application root for mapPath and relative static folders. */
    this.contentRoot = null;
    /** Include exception details in 500 pages. Development only. */
    this.detailedErrors = false;
    /** Called for unhandled handler exceptions (in addition to the 500 page). */
    this.onUnhandledException = null;
    /** Diagnostic messages from the server. */
    this.log = null;
  }

  listenHttp(address, port) {
    if (typeof address === 'number') {
      port = address;
      address = '0.0.0.0';
    }
    this.bindings.push(new ServerBinding(address, port));
    return this;
  }

  /** tls: { key, cert, ... } as accepted by node:tls. */
  listenHttps(address, port, tls) {
    if (!tls || !tls.key || !tls.cert) throw new TypeError('listenHttps needs tls options with key and cert.');
    this.bindings.push(new ServerBinding(address, port, tls));
    return this;
  }
}

module.exports = { ServerOptions, ServerBinding, isIP: net.isIP };
