'use strict';
// Per-request context (port of cshttp HttpContext). The current context follows the
// async flow of the request via AsyncLocalStorage, like cshttp's AsyncLocal.

const { AsyncLocalStorage } = require('node:async_hooks');

const storage = new AsyncLocalStorage();

class HttpContext {
  constructor(request, response) {
    if (!request) throw new TypeError('request is required.');
    if (!response) throw new TypeError('response is required.');
    this.request = request;
    this.response = response;
    /** Per-request storage that lives for this request only. */
    this.items = new Map();
    this.timestamp = new Date();
    this.isRequestCompleted = false;
  }

  /** Marks the request as complete. The response is finished when the handler returns. */
  completeRequest() {
    this.isRequestCompleted = true;
  }

  /** The context of the request being handled on this async flow, or null. */
  static get current() {
    return storage.getStore() ?? null;
  }

  /** Runs fn with ctx as the current context; returns fn's result. */
  static run(ctx, fn) {
    return storage.run(ctx, fn);
  }
}

module.exports = { HttpContext };
