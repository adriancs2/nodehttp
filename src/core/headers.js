'use strict';
// Header list, status phrases, HTTP dates and response-head serialization
// (port of cshttp HttpHeaders, HttpStatus, HttpDate, HttpResponseWriter).

const { isTokenString, isSafeFieldValue } = require('./chars');

const lower = (s) => String(s).toLowerCase();

/** Ordered header list with case-insensitive lookup. Duplicates are kept in order. */
class HttpHeaders {
  constructor() {
    this._list = [];
  }

  get count() {
    return this._list.length;
  }

  at(index) {
    return this._list[index];
  }

  [Symbol.iterator]() {
    return this._list[Symbol.iterator]();
  }

  add(name, value) {
    if (name == null) throw new TypeError('Header name is required.');
    this._list.push({ name: String(name), value: value == null ? '' : String(value) });
  }

  /** First value for the name, or null. */
  get(name) {
    const n = lower(name);
    for (const h of this._list) if (lower(h.name) === n) return h.value;
    return null;
  }

  getAll(name) {
    const n = lower(name);
    return this._list.filter((h) => lower(h.name) === n).map((h) => h.value);
  }

  /** All values joined with ", " (RFC 9110 list semantics), or null if absent. */
  getCombined(name) {
    const all = this.getAll(name);
    return all.length ? all.join(', ') : null;
  }

  countOf(name) {
    return this.getAll(name).length;
  }

  contains(name) {
    return this.countOf(name) > 0;
  }

  /** Removes every header with the name, then adds one. */
  set(name, value) {
    this.remove(name);
    this.add(name, value);
  }

  remove(name) {
    const n = lower(name);
    const before = this._list.length;
    this._list = this._list.filter((h) => lower(h.name) !== n);
    return this._list.length !== before;
  }

  clear() {
    this._list = [];
  }
}

const PHRASES = {
  100: 'Continue', 101: 'Switching Protocols',
  200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
  204: 'No Content', 205: 'Reset Content', 206: 'Partial Content',
  300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other',
  304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 406: 'Not Acceptable', 408: 'Request Timeout',
  409: 'Conflict', 410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed',
  413: 'Content Too Large', 414: 'URI Too Long', 415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable', 417: 'Expectation Failed', 421: 'Misdirected Request',
  422: 'Unprocessable Content', 426: 'Upgrade Required', 428: 'Precondition Required',
  429: 'Too Many Requests', 431: 'Request Header Fields Too Large',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout', 505: 'HTTP Version Not Supported',
};

const HttpStatus = {
  reasonPhrase(code) {
    if (PHRASES[code]) return PHRASES[code];
    return code >= 100 && code < 600 ? `Status ${code}` : 'Unknown';
  },
  /** 1xx, 204 and 304 responses never carry a body or body framing. */
  forbidsBody(code) {
    return (code >= 100 && code < 200) || code === 204 || code === 304;
  },
};

const HttpDate = {
  /** IMF-fixdate, e.g. "Sun, 06 Nov 1994 08:49:37 GMT". */
  format(value) {
    return new Date(value).toUTCString();
  },
  /** Returns a Date, or null when the value is missing or unparsable. */
  tryParse(value) {
    if (!value) return null;
    const t = Date.parse(String(value).trim());
    return Number.isNaN(t) ? null : new Date(t);
  },
};

function validateHeader(name, value) {
  if (!isTokenString(name)) throw new Error(`Invalid header name: ${name}`);
  if (!isSafeFieldValue(value)) throw new Error(`Header value for '${name}' contains control characters (CR/LF injection).`);
  if (value != null && /[^\x00-\xff]/.test(String(value))) throw new Error(`Header value for '${name}' must be Latin-1.`);
}

module.exports = { HttpHeaders, HttpStatus, HttpDate, validateHeader };
