'use strict';
// The request as an application sees it (port of cshttp HttpRequest).
// Member names are camelCase (httpMethod, rawUrl, queryString, ...).

const { Readable } = require('node:stream');
const net = require('node:net');
const { percentDecodeString, decodeBytes, NameValues, parseUrlEncodedBytes } = require('./encoding');
const { HttpCookieCollection, parseCookieHeader } = require('./cookies');
const { HttpFileCollection, parseMultipart } = require('./multipart');
const { getMediaType, getParameter } = require('./header-value');
const { HttpException } = require('./errors');

const EMPTY = Buffer.alloc(0);

function normalizeIp(addr) {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function isLoopback(addr) {
  const a = normalizeIp(addr);
  return a === '127.0.0.1' || a === '::1' || a.startsWith('127.');
}

class UnvalidatedRequestValues {
  constructor(request) {
    this._r = request;
  }

  get form() { return this._r.form; }
  get queryString() { return this._r.queryString; }
  get headers() { return this._r.headers; }
  get cookies() { return this._r.cookies; }
  get files() { return this._r.files; }
  get path() { return this._r.path; }
  get rawUrl() { return this._r.rawUrl; }
  get url() { return this._r.url; }
  item(key) { return this._r.item(key); }
}

class HttpRequest {
  /**
   * @param head     parsed head from core/parser (method, path, query, headers, ...)
   * @param body     Buffer with the complete body (may be empty)
   * @param conn     { remoteAddress, remotePort, localAddress, localPort, isSecure, peerAddress }
   * @param settings { maxCollectionKeys, maxMultipartParts, maxMultipartHeaderBytes }
   */
  constructor(head, body, conn, settings) {
    if (!head) throw new TypeError('head is required.');
    this._head = head;
    this._body = body || EMPTY;
    this._conn = conn || { remoteAddress: '127.0.0.1', remotePort: 0, localAddress: '127.0.0.1', localPort: 0, isSecure: false, peerAddress: '127.0.0.1' };
    this._settings = settings || { maxCollectionKeys: 1000, maxMultipartParts: 1000, maxMultipartHeaderBytes: 16384 };
    this._path = null;
    this._url = null;
    this._query = null;
    this._form = null;
    this._files = null;
    this._cookies = null;
    this._headers = null;
    this._serverVariables = null;
    this._params = null;
    this._bodyError = null;
    this._encoding = null;
    this._bodyText = null;
    this._readPos = 0;
    this._unvalidated = null;
  }

  /** The parsed wire-level head (raw target, all headers, framing). */
  get head() { return this._head; }

  get connection() { return this._conn; }

  get httpMethod() { return this._head.method; }

  get requestType() { return this._head.method; }

  /** Percent-decoded path, e.g. "/files/a b". Trailing slashes are trimmed except for "/". */
  get path() {
    if (this._path === null) {
      if (this._head.targetForm === 'asterisk') {
        this._path = '*';
      } else {
        let decoded = percentDecodeString(this._head.path, false, 'utf-8');
        if (decoded.length > 1 && decoded.endsWith('/')) {
          decoded = decoded.replace(/\/+$/, '');
          if (decoded.length === 0) decoded = '/';
        }
        this._path = decoded;
      }
    }
    return this._path;
  }

  get filePath() { return this.path; }

  get currentExecutionFilePath() { return this.path; }

  get appRelativeCurrentExecutionFilePath() { return '~' + this.path; }

  get pathInfo() { return ''; }

  get applicationPath() { return '/'; }

  /** Raw path and query as sent, e.g. "/a%20b?x=1". */
  get rawUrl() {
    if (this._head.targetForm === 'absolute') {
      return this._head.query === null ? this._head.path : `${this._head.path}?${this._head.query}`;
    }
    return this._head.target;
  }

  get url() {
    if (this._url === null) {
      const scheme = this.isSecureConnection ? 'https' : 'http';
      let host;
      if (this._head.host) host = this._head.host;
      else {
        const addr = this._conn.localAddress || '127.0.0.1';
        host = `${net.isIPv6(addr) ? `[${addr}]` : addr}:${this._conn.localPort}`;
      }
      try {
        this._url = new URL(scheme + '://' + host + this.rawUrl);
      } catch {
        this._url = new URL(scheme + '://localhost/');
      }
    }
    return this._url;
  }

  get queryString() {
    if (this._query === null) {
      const c = new NameValues();
      if (this._head.query !== null) {
        parseUrlEncodedBytes(Buffer.from(this._head.query, 'utf8'), c, 'utf-8', this._settings.maxCollectionKeys);
      }
      c.readOnly = true;
      this._query = c;
    }
    return this._query;
  }

  get form() {
    if (this._form === null) this.parseBody();
    return this._form;
  }

  get files() {
    if (this._files === null) this.parseBody();
    return this._files;
  }

  get cookies() {
    if (this._cookies === null) {
      const c = new HttpCookieCollection();
      for (const h of this._head.headers.getAll('Cookie')) parseCookieHeader(h, c);
      this._cookies = c;
    }
    return this._cookies;
  }

  get headers() {
    if (this._headers === null) {
      const c = new NameValues();
      for (const h of this._head.headers) c.add(h.name, h.value);
      c.readOnly = true;
      this._headers = c;
    }
    return this._headers;
  }

  /** CGI-style variables (REMOTE_ADDR, HTTPS, HTTP_HOST, ...), for compatibility. */
  get serverVariables() {
    if (this._serverVariables === null) {
      const c = new NameValues();
      const url = this.url;
      c.add('REMOTE_ADDR', this.userHostAddress);
      c.add('REMOTE_HOST', this.userHostAddress);
      c.add('REMOTE_PORT', String(this._conn.remotePort));
      c.add('LOCAL_ADDR', normalizeIp(this._conn.localAddress));
      c.add('SERVER_PORT', String(this._conn.localPort));
      c.add('SERVER_NAME', url.hostname);
      c.add('SERVER_PROTOCOL', this._head.version);
      c.add('HTTPS', this.isSecureConnection ? 'on' : 'off');
      c.add('REQUEST_METHOD', this.httpMethod);
      c.add('QUERY_STRING', this._head.query ?? '');
      c.add('URL', this.path);
      c.add('PATH_INFO', this.path);
      c.add('SCRIPT_NAME', this.path);
      c.add('CONTENT_TYPE', this.contentType);
      c.add('CONTENT_LENGTH', String(this._body.length));
      for (const h of this._head.headers) {
        c.add('HTTP_' + h.name.toUpperCase().replace(/-/g, '_'), h.value);
      }
      c.readOnly = true;
      this._serverVariables = c;
    }
    return this._serverVariables;
  }

  /** queryString, form, cookies and serverVariables merged in that order. */
  get params() {
    if (this._params === null) {
      const c = new NameValues();
      c.add(this.queryString);
      c.add(this.form);
      for (const cookie of this.cookies) c.add(cookie.name, cookie.value);
      c.add(this.serverVariables);
      c.readOnly = true;
      this._params = c;
    }
    return this._params;
  }

  /** Looks up queryString, then form, then cookies, then serverVariables. */
  item(key) {
    const q = this.queryString.get(key);
    if (q !== null) return q;
    const f = this.form.get(key);
    if (f !== null) return f;
    const cookie = this.cookies.get(key);
    if (cookie) return cookie.value;
    return this.serverVariables.get(key);
  }

  /** No request validation exists, so this simply exposes the same values. */
  get unvalidated() {
    if (this._unvalidated === null) this._unvalidated = new UnvalidatedRequestValues(this);
    return this._unvalidated;
  }

  get contentType() {
    return this._head.headers.get('Content-Type') ?? '';
  }

  get contentLength() {
    return this._body.length;
  }

  get totalBytes() {
    return this._body.length;
  }

  /** Charset of the body (defaults to utf-8). */
  get contentEncoding() {
    if (this._encoding !== null) return this._encoding;
    const cs = getParameter(this.contentType, 'charset');
    return cs && cs.trim() ? cs.trim() : 'utf-8';
  }

  set contentEncoding(value) {
    this._encoding = value;
  }

  /** The raw body as a readable stream. */
  get inputStream() {
    return Readable.from([this._body]);
  }

  /** A copy of the raw request body. */
  get bodyBytes() {
    return Buffer.from(this._body);
  }

  /** The raw body decoded with contentEncoding (defaults to UTF-8). Cached per request. */
  get bodyText() {
    if (this._bodyText === null) {
      this._bodyText = this._body.length === 0 ? '' : decodeBytes(this._body, this.contentEncoding);
    }
    return this._bodyText;
  }

  /** Reads up to `count` bytes, advancing the body position (like Stream reads). */
  binaryRead(count) {
    if (count < 0 || count > this._body.length) throw new RangeError('count');
    const out = Buffer.from(this._body.subarray(this._readPos, this._readPos + count));
    this._readPos += out.length;
    return out;
  }

  get isSecureConnection() {
    return !!this._conn.isSecure;
  }

  get userHostAddress() {
    return normalizeIp(this._conn.remoteAddress);
  }

  /** True when the (proxy-resolved) client address is a loopback address. */
  get isLocal() {
    return isLoopback(this._conn.remoteAddress);
  }

  get isAuthenticated() {
    return false;
  }

  get userAgent() {
    return this._head.headers.get('User-Agent');
  }

  get urlReferrer() {
    const r = this._head.headers.get('Referer');
    if (r === null) return null;
    try { return new URL(r); } catch { return null; }
  }

  get acceptTypes() {
    return this._splitHeader('Accept');
  }

  get userLanguages() {
    return this._splitHeader('Accept-Language');
  }

  mapPath(virtualPath) {
    return require('../webapp').WebApp.mapPath(virtualPath);
  }

  parseBody() {
    if (this._bodyError) throw this._bodyError;
    const form = new NameValues();
    const files = new HttpFileCollection();
    try {
      if (this._body.length > 0) {
        const mediaType = getMediaType(this.contentType);
        if (mediaType === 'application/x-www-form-urlencoded') {
          parseUrlEncodedBytes(this._body, form, this.contentEncoding, this._settings.maxCollectionKeys);
        } else if (mediaType === 'multipart/form-data') {
          parseMultipart(this._body, getParameter(this.contentType, 'boundary'), this.contentEncoding,
            form, files, this._settings);
        }
      }
    } catch (ex) {
      if (ex instanceof HttpException) this._bodyError = ex;
      throw ex;
    }
    form.readOnly = true;
    this._form = form;
    this._files = files;
  }

  _splitHeader(name) {
    const v = this._head.headers.getCombined(name);
    if (v === null) return null;
    return v.split(',').map((p) => p.trim());
  }
}

module.exports = { HttpRequest, normalizeIp, isLoopback };
