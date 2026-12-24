'use strict';

/**
 * An error that carries an HTTP status code (cshttp HttpException).
 * new HttpException(message)            -> 500
 * new HttpException(httpCode, message)  -> httpCode
 */
class HttpException extends Error {
  constructor(a, b, cause) {
    if (typeof a === 'string') {
      super(a);
      this.httpCode = 500;
    } else {
      super(b, cause !== undefined ? { cause } : undefined);
      this.httpCode = a;
    }
    this.name = 'HttpException';
  }

  getHttpCode() {
    return this.httpCode;
  }

  get statusCode() {
    return this.httpCode;
  }
}

/** Thrown by Response.end() to stop the handler. The server catches it silently. */
class HttpResponseEndException extends Error {
  constructor() {
    super('Response.end() was called.');
    this.name = 'HttpResponseEndException';
  }
}

module.exports = { HttpException, HttpResponseEndException };
