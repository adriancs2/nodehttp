'use strict';
// Subset of System.Web HttpCachePolicy (Response.cache). Calls build the Cache-Control header.

const { isSafeFieldValue } = require('../core/chars');
const { HttpDate } = require('../core/headers');

const HttpCacheability = Object.freeze({
  NoCache: 'no-cache',
  Private: 'private',
  Public: 'public',
  Server: 'no-cache',
  ServerAndNoCache: 'no-cache',
  ServerAndPrivate: 'private',
});

class HttpCachePolicy {
  constructor(response) {
    this._response = response;
    this._cacheability = null;
    this._maxAge = null;        // seconds
    this._proxyMaxAge = null;   // seconds
    this._noStore = false;
    this._mustRevalidate = false;
    this._extensions = [];
    this.isModified = false;
  }

  setCacheability(value) {
    this._cacheability = value;
    this.isModified = true;
  }

  setMaxAge(seconds) {
    if (seconds < 0) throw new RangeError('seconds');
    this._maxAge = seconds;
    this.isModified = true;
  }

  setProxyMaxAge(seconds) {
    if (seconds < 0) throw new RangeError('seconds');
    this._proxyMaxAge = seconds;
    this.isModified = true;
  }

  setNoStore() {
    this._noStore = true;
    this.isModified = true;
  }

  setRevalidation() {
    this._mustRevalidate = true;
    this.isModified = true;
  }

  appendCacheExtension(extension) {
    if (!isSafeFieldValue(extension)) throw new Error('Invalid cache extension.');
    this._extensions.push(extension);
    this.isModified = true;
  }

  setExpires(date) {
    this._response.setHeader('Expires', HttpDate.format(date));
  }

  setLastModified(date) {
    this._response.setHeader('Last-Modified', HttpDate.format(date));
  }

  setEtag(etag) {
    this._response.setHeader('ETag', etag);
  }

  /** No server-side output cache exists; kept for source compatibility. */
  setNoServerCaching() {}

  setNoTransforms() {
    this.appendCacheExtension('no-transform');
  }

  /** Builds Cache-Control; the response's own cacheControl value is the starting point. */
  compose(baseValue) {
    if (!this.isModified) return baseValue;
    const parts = [];
    if (this._cacheability) parts.push(this._cacheability);
    else if (baseValue) parts.push(baseValue);
    if (this._noStore) parts.push('no-store');
    if (this._mustRevalidate) parts.push('must-revalidate');
    if (this._maxAge !== null) parts.push(`max-age=${Math.floor(this._maxAge)}`);
    if (this._proxyMaxAge !== null) parts.push(`s-maxage=${Math.floor(this._proxyMaxAge)}`);
    parts.push(...this._extensions);
    return parts.length ? parts.join(', ') : null;
  }
}

module.exports = { HttpCachePolicy, HttpCacheability };
