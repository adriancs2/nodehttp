'use strict';
// The response as an application sees it (port of cshttp HttpResponse).
//
// Buffered by default: when the handler finishes, everything is sent with a Content-Length.
// flush() (or bufferOutput = false) sends headers early and switches to chunked encoding.
// transmitFile() queues a file that is streamed at send time.
//
// The sink is the node:http response adapter: start(status, reason, headers) once,
// write(buffer) -> Promise (resolves when accepted), end() -> Promise, isConnected.
// Node performs wire framing (chunked encoding, keep-alive) from the headers set here.

const fs = require('node:fs');
const path = require('node:path');
const { HttpHeaders, HttpStatus, HttpDate, validateHeader } = require('../core/headers');
const { isSafeFieldValue } = require('../core/chars');
const { HttpCookieCollection } = require('./cookies');
const { HttpCachePolicy } = require('./cache-policy');
const { HttpException, HttpResponseEndException } = require('./errors');
const { MimeTypes, isNotModified, ifRangeMatches, parseRange } = require('./static-files');
const { htmlAttributeEncode, encodingFor } = require('./encoding');

const noop = () => {};

function isFramingHeader(name) {
  const l = name.toLowerCase();
  return l === 'content-length' || l === 'transfer-encoding' || l === 'connection' || l === 'keep-alive';
}

class HttpResponse {
  /**
   * @param sink         { write(buf) -> Promise, isConnected }
   * @param head         the request head (method, query, headers, versionMinor, keepAlive)
   * @param serverHeader value for the Server header, or null
   */
  constructor(sink, head, serverHeader = null) {
    this._sink = sink;
    this._head = head || null;
    this._isHead = !!head && head.method === 'HEAD';
    this._http11 = !head || head.versionMinor >= 1;
    this._requestKeepAlive = !head || head.keepAlive;
    this._keepAlive = this._requestKeepAlive;

    this._statusCode = 200;
    this._statusDescription = null;
    this._contentType = 'text/html';
    this._contentTypeExplicit = false;
    this._charset = 'utf-8';
    this._encodingName = 'utf8';
    this._cacheControl = 'private';
    this._redirectLocation = null;

    this.headers = new HttpHeaders();
    this.cookies = new HttpCookieCollection();
    this.serverHeader = serverHeader;
    this.bufferOutput = true;
    this.suppressContent = false;
    this.isRequestBeingRedirected = false;

    this._segments = [];
    this._headersSent = false;
    this._ended = false;
    this._completed = false;
    this._chunked = false;
    this._noBodyFraming = false;
    this._fixedLength = -1;
    this._bodySent = 0;
    this._cache = null;
    this._chain = Promise.resolve();
    this._flushError = null;
  }

  // ---------------- status and headers ----------------

  get statusCode() {
    return this._statusCode;
  }

  set statusCode(value) {
    this._ensureHeadersNotSent('Server cannot set status after HTTP headers have been sent.');
    if (!Number.isInteger(value) || value < 100 || value > 999) throw new RangeError('statusCode');
    this._statusCode = value;
    this._statusDescription = null;
  }

  get statusDescription() {
    return this._statusDescription ?? HttpStatus.reasonPhrase(this._statusCode);
  }

  set statusDescription(value) {
    this._ensureHeadersNotSent('Server cannot set status after HTTP headers have been sent.');
    if (!isSafeFieldValue(value)) throw new Error('Invalid status description.');
    this._statusDescription = value;
  }

  get status() {
    return `${this._statusCode} ${this.statusDescription}`;
  }

  get contentType() {
    return this._contentType;
  }

  set contentType(value) {
    this._ensureHeadersNotSent('Server cannot set content type after HTTP headers have been sent.');
    this._contentType = value;
    this._contentTypeExplicit = true;
  }

  /** Appended as "; charset=..." to text, JSON, JavaScript and XML content types. */
  get charset() {
    return this._charset;
  }

  set charset(value) {
    this._ensureHeadersNotSent('Server cannot set charset after HTTP headers have been sent.');
    this._charset = value;
    if (value) this._encodingName = encodingFor(value);
  }

  /** Charset name used to encode strings written to the response. */
  get contentEncoding() {
    return this._charset;
  }

  set contentEncoding(value) {
    if (!value) throw new TypeError('value is required.');
    this._ensureHeadersNotSent('Server cannot set content encoding after HTTP headers have been sent.');
    this._encodingName = encodingFor(value);
    this._charset = value;
  }

  /** Cache-Control value. Defaults to "private" like System.Web. null omits the header. */
  get cacheControl() {
    return this._cacheControl;
  }

  set cacheControl(value) {
    this._ensureHeadersNotSent('Server cannot set cache control after HTTP headers have been sent.');
    this._cacheControl = value;
  }

  get redirectLocation() {
    return this._redirectLocation;
  }

  set redirectLocation(value) {
    this._ensureHeadersNotSent('Cannot redirect after HTTP headers have been sent.');
    if (!isSafeFieldValue(value)) throw new Error('Invalid redirect location.');
    this._redirectLocation = value;
  }

  /** System.Web-style cache policy; its settings build the Cache-Control header. */
  get cache() {
    if (!this._cache) this._cache = new HttpCachePolicy(this);
    return this._cache;
  }

  appendHeader(name, value) {
    this._ensureHeadersNotSent('Server cannot append header after HTTP headers have been sent.');
    validateHeader(name, value);
    const l = name.toLowerCase();
    if (l === 'content-type') { this._contentType = value; this._contentTypeExplicit = true; return; }
    if (l === 'cache-control') { this._cacheControl = value; return; }
    if (l === 'location') { this._redirectLocation = value; return; }
    this.headers.add(name, value);
  }

  setHeader(name, value) {
    this._ensureHeadersNotSent('Server cannot set header after HTTP headers have been sent.');
    validateHeader(name, value);
    // These two have their own fields; storing them in `headers` as well would send them twice.
    const l = name.toLowerCase();
    if (l === 'content-type') { this._contentType = value; this._contentTypeExplicit = true; return; }
    if (l === 'location') { this._redirectLocation = value; return; }
    this.headers.set(name, value);
  }

  appendCookie(cookie) {
    this.cookies.add(cookie);
  }

  setCookie(cookie) {
    this.cookies.set(cookie);
  }

  // ---------------- state ----------------

  get headersWritten() {
    return this._headersSent;
  }

  get isClientConnected() {
    return this._sink.isConnected;
  }

  /** After completion: whether the connection may be reused. */
  get keepAlive() {
    return this._keepAlive;
  }

  get isCompleted() {
    return this._completed;
  }

  get _canWrite() {
    return !this._ended && !this._completed;
  }

  // ---------------- writing ----------------

  /** Writes a string (encoded with the charset) or a Buffer. */
  write(data) {
    if (!this._canWrite || data == null || data === '') return;
    const buf = Buffer.isBuffer(data)
      ? data
      : Buffer.from(typeof data === 'string' ? data : String(data), this._encodingName);
    this._segments.push({ buf });
    this._afterWrite();
  }

  binaryWrite(buffer) {
    if (!buffer) throw new TypeError('buffer is required.');
    this.writeBytes(buffer, 0, buffer.length);
  }

  writeBytes(buffer, offset = 0, count = buffer.length) {
    if (!buffer) throw new TypeError('buffer is required.');
    if (offset < 0 || count < 0 || offset + count > buffer.length) throw new RangeError('count');
    if (!this._canWrite || count === 0) return;
    this._segments.push({ buf: Buffer.from(buffer.subarray(offset, offset + count)) });
    this._afterWrite();
  }

  /**
   * Sends a file with automatic MIME type detection, browser caching (ETag, Last-Modified, 304)
   * and single byte-range support when the request asks for it. Returns false when the file
   * does not exist, its type is unknown, or its name starts with "." (".secrets.json").
   *
   * Setting contentType first allows any file and keeps the current cacheControl
   * ("private" unless changed). The file is sent whole, without validators or ranges, when
   * output was already written, the status is not 200, or the application set one of the
   * ETag / Last-Modified / Accept-Ranges / Content-Range / Content-Length headers itself.
   */
  transmitFile(filename) {
    if (!filename || !this._canWrite) return false;
    let st;
    try {
      st = fs.statSync(filename);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;

    // Already buffered or sent output: append the raw file.
    if (this._segments.length > 0 || this._headersSent) {
      this._transmitRawFile(filename, 0, st.size);
      return true;
    }

    const explicit = this._contentTypeExplicit;
    if (!explicit && path.basename(filename).startsWith('.')) return false;
    const contentType = explicit ? this._contentType : MimeTypes.get(path.extname(filename));
    if (contentType === null) return false;

    const head = this._head;
    const isRead = !head || head.method === 'GET' || head.method === 'HEAD';
    if (!isRead && !explicit) {
      this.statusCode = 405;
      this.appendHeader('Allow', 'GET, HEAD');
      this.contentType = 'text/plain';
      this.write('Method Not Allowed');
      return true;
    }

    const length = st.size;
    const lastModified = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
    const etag = `"${Math.floor(st.mtimeMs * 10000).toString(16)}-${length.toString(16)}"`;

    const appManaged = ['ETag', 'Last-Modified', 'Accept-Ranges', 'Content-Range', 'Content-Length'].some((n) => this.headers.contains(n));
    const plain = !isRead || this._statusCode !== 200 || appManaged;
    if (!explicit) {
      this._contentType = contentType;
      if (this._statusCode === 200) {
        const hasVersion = head && (head.query || '').split('&').some((p) => p.startsWith('v='));
        this._cacheControl = hasVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
      }
    }
    if (plain) {
      this._transmitRawFile(filename, 0, length);
      return true;
    }

    this.appendHeader('Accept-Ranges', 'bytes');
    this.appendHeader('ETag', etag);
    this.appendHeader('Last-Modified', HttpDate.format(lastModified));

    if (head && isNotModified(head, etag, lastModified)) {
      this.statusCode = 304;
      return true;
    }

    const range = head ? head.headers.get('Range') : null;
    if (range !== null && head.method === 'GET' && ifRangeMatches(head, etag, lastModified)) {
      const r = parseRange(range, length);
      if (r.status === 416) {
        this.statusCode = 416;
        this.appendHeader('Content-Range', `bytes */${length}`);
        return true;
      }
      if (r.status === 206) {
        this.statusCode = 206;
        this.appendHeader('Content-Range', `bytes ${r.start}-${r.end}/${length}`);
        this.transmitFileRange(filename, r.start, r.end - r.start + 1);
        return true;
      }
    }

    this._transmitRawFile(filename, 0, length);
    return true;
  }

  /** Queues (part of) a file; it is streamed from disk when the response is sent. */
  transmitFileRange(filename, offset, length = -1) {
    if (filename == null) throw new TypeError('filename is required.');
    let st;
    try {
      st = fs.statSync(filename);
    } catch {
      throw new Error(`File not found: ${filename}`);
    }
    if (offset < 0 || offset > st.size) throw new RangeError('offset');
    if (length < 0) length = st.size - offset;
    if (offset + length > st.size) throw new RangeError('length');
    if (!this._canWrite) return;
    this._transmitRawFile(filename, offset, length);
  }

  _transmitRawFile(file, offset, length) {
    if (length > 0) this._segments.push({ file: path.resolve(file), offset, length });
    this._afterWrite();
  }

  // ---------------- control ----------------

  /** Sends headers (if not yet sent) and everything buffered so far. */
  flush() {
    if (this._completed) return Promise.resolve();
    return this._enqueue(() => this._flushInternal(false));
  }

  clear() {
    this._segments = [];
  }

  clearContent() {
    this._segments = [];
  }

  clearHeaders() {
    this._ensureHeadersNotSent('Server cannot clear headers after HTTP headers have been sent.');
    this.headers.clear();
    this.cookies.clear();
    this._statusCode = 200;
    this._statusDescription = null;
    this._contentType = 'text/html';
    this._contentTypeExplicit = false;
    this._cacheControl = 'private';
    this._redirectLocation = null;
    this._cache = null;
    this.isRequestBeingRedirected = false;
  }

  /** Sends everything and stops the handler (throws HttpResponseEndException). */
  end() {
    if (!this._completed) {
      this._completed = true;
      this._enqueue(() => this._flushInternal(true)).catch(noop);
    }
    this._ended = true;
    throw new HttpResponseEndException();
  }

  redirect(url, endResponse = true) {
    this._redirectInternal(url, endResponse, 302);
  }

  redirectPermanent(url, endResponse = true) {
    this._redirectInternal(url, endResponse, 301);
  }

  /**
   * Called by the host after the handler returns: sends whatever is left and terminates
   * the body correctly. Resolves to whether the connection can be kept alive.
   */
  async complete() {
    if (!this._completed) {
      this._completed = true;
      await this._enqueue(() => this._flushInternal(true));
    } else {
      await this._chain;
    }
    if (this._flushError) throw this._flushError;
    return this._keepAlive;
  }

  /** Discards everything not yet sent and resets status/headers (used for error pages). */
  reset() {
    this._ensureHeadersNotSent('Cannot reset the response after HTTP headers have been sent.');
    this.clear();
    this.clearHeaders();
    this.suppressContent = false;
    this.bufferOutput = true;
    this._ended = false;
    this._completed = false;
    this._charset = 'utf-8';
    this._encodingName = 'utf8';
    this._flushError = null;
  }

  // ---------------- internals ----------------

  _ensureHeadersNotSent(message) {
    if (this._headersSent) throw new HttpException(message);
  }

  _redirectInternal(url, endResponse, status) {
    if (url == null) throw new TypeError('url is required.');
    this._ensureHeadersNotSent('Cannot redirect after HTTP headers have been sent.');
    if (!isSafeFieldValue(url)) throw new Error('Invalid redirect URL.');
    const target = url.startsWith('~/') ? url.slice(1) : url;
    this.clear();
    this.statusCode = status;
    this._redirectLocation = target;
    this.isRequestBeingRedirected = true;
    this._contentType = 'text/html';
    this.write('<html><head><title>Object moved</title></head><body>\r\n<h2>Object moved to <a href="'
      + htmlAttributeEncode(target) + '">here</a>.</h2>\r\n</body></html>\r\n');
    if (endResponse) this.end();
  }

  _afterWrite() {
    if (!this.bufferOutput) this._enqueue(() => this._flushInternal(false)).catch(noop);
  }

  /** Runs flush steps one after another; errors are kept for complete(). */
  _enqueue(fn) {
    const p = this._chain.then(fn);
    this._chain = p.catch((ex) => { this._flushError = ex; });
    return p;
  }

  async _flushInternal(final) {
    if (!this._headersSent) {
      const head = this._buildHeaders(final); // throws on header injection, before anything is sent
      this._headersSent = true;
      this._sink.start(head.status, head.reason, head.headers);
    }
    const send = !this._noBodyFraming && !this.suppressContent;
    const segments = this._segments;
    this._segments = [];
    if (send) {
      for (const seg of segments) {
        if (seg.buf) await this._sendBody(seg.buf);
        else await this._sendFile(seg);
      }
    }
    if (final) {
      if (!this._noBodyFraming && this._fixedLength >= 0 && this._bodySent !== this._fixedLength) this._keepAlive = false;
      await this._sink.end();
    }
  }

  _buildHeaders(final) {
    const statusForbidsBody = HttpStatus.forbidsBody(this._statusCode);
    this._noBodyFraming = this._isHead || statusForbidsBody;
    const userLength = this._parseUserContentLength();
    let keepAlive = this._requestKeepAlive;
    const userConnection = this.headers.getCombined('Connection');
    if (userConnection !== null && /close/i.test(userConnection)) keepAlive = false;

    const h = new HttpHeaders();
    if (!this.headers.contains('Date')) h.add('Date', new Date().toUTCString());
    if (this.serverHeader && !this.headers.contains('Server')) h.add('Server', this.serverHeader);
    if (!statusForbidsBody && this._contentType) h.add('Content-Type', this._fullContentType());
    const cacheControl = this._cache ? this._cache.compose(this._cacheControl) : this._cacheControl;
    if (cacheControl !== null && cacheControl !== undefined && !this.headers.contains('Cache-Control')) {
      h.add('Cache-Control', cacheControl);
    }
    if (this._redirectLocation !== null) h.add('Location', this._redirectLocation);
    for (const x of this.headers) {
      if (isFramingHeader(x.name)) continue;
      h.add(x.name, x.value);
    }
    for (const c of this.cookies) h.add('Set-Cookie', c.toSetCookieHeader());

    let fixedLength = -1;
    let chunked = false;
    if (statusForbidsBody) {
      // no framing headers at all
    } else if (final) {
      let len = this.suppressContent ? 0 : this._bufferedLength();
      if (this._isHead && len === 0 && userLength >= 0) len = userLength;
      fixedLength = len;
      h.add('Content-Length', String(len));
    } else if (userLength >= 0) {
      fixedLength = userLength;
      h.add('Content-Length', String(userLength));
    } else if (this._http11) {
      chunked = true;
      h.add('Transfer-Encoding', 'chunked');
    } else {
      keepAlive = false; // HTTP/1.0 without a length: the body ends when the connection closes
    }
    if (!keepAlive) h.add('Connection', 'close');
    else if (!this._http11) h.add('Connection', 'keep-alive');

    const head = { status: this._statusCode, reason: this.statusDescription, headers: h };
    this._keepAlive = keepAlive;
    this._fixedLength = fixedLength;
    this._chunked = chunked;
    return head;
  }

  _parseUserContentLength() {
    const v = this.headers.get('Content-Length');
    if (v !== null && /^\s*\d+\s*$/.test(v)) return Number(v.trim());
    return -1;
  }

  _fullContentType() {
    const ct = this._contentType;
    if (!this._charset || /charset=/i.test(ct)) return ct;
    const lower = ct.toLowerCase();
    if (lower.startsWith('text/') || lower.includes('json') || lower.includes('javascript') || lower.includes('xml')) {
      return `${ct}; charset=${this._charset}`;
    }
    return ct;
  }

  _bufferedLength() {
    let total = 0;
    for (const s of this._segments) total += s.buf ? s.buf.length : s.length;
    return total;
  }

  async _sendBody(data) {
    let count = data.length;
    if (count <= 0) return;
    if (this._fixedLength >= 0) {
      const room = this._fixedLength - this._bodySent;
      if (room <= 0) { this._keepAlive = false; return; }
      if (count > room) {
        count = room;
        data = data.subarray(0, count);
        this._keepAlive = false;
      }
    }
    await this._sink.write(data);
    this._bodySent += count;
  }

  async _sendFile(seg) {
    const stream = fs.createReadStream(seg.file, {
      start: seg.offset,
      end: seg.offset + seg.length - 1,
      highWaterMark: 64 * 1024,
    });
    let remaining = seg.length;
    for await (const chunk of stream) {
      await this._sendBody(chunk);
      remaining -= chunk.length;
    }
    if (remaining > 0) this._keepAlive = false; // file shrank; framing is now wrong
  }
}

module.exports = { HttpResponse };
