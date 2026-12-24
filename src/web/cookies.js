'use strict';
// Cookies (port of cshttp HttpCookie and HttpCookieCollection).

const SameSite = Object.freeze({ Unspecified: 'unspecified', None: 'none', Lax: 'lax', Strict: 'strict' });

function checkPart(s, what, isName) {
  if (s == null) return;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x3b || (isName && (c === 0x3d || c === 0x20 || c === 0x2c))) {
      throw new Error(`Invalid character in cookie ${what}.`);
    }
  }
}

class HttpCookie {
  constructor(name, value = '') {
    this.name = name;
    this.value = value;
    this.path = '/';
    this.domain = null;
    /** Date, or null for a session cookie. */
    this.expires = null;
    this.httpOnly = false;
    this.secure = false;
    this.sameSite = SameSite.Unspecified;
  }

  /** The Set-Cookie header value. Throws if any part could inject header syntax. */
  toSetCookieHeader() {
    if (!this.name) throw new Error('Cookie name is required.');
    checkPart(this.name, 'name', true);
    checkPart(this.value, 'value', false);
    checkPart(this.path, 'path', false);
    checkPart(this.domain, 'domain', false);
    let s = `${this.name}=${this.value ?? ''}`;
    if (this.expires) s += `; expires=${new Date(this.expires).toUTCString()}`;
    if (this.domain) s += `; domain=${this.domain}`;
    if (this.path) s += `; path=${this.path}`;
    if (this.secure) s += '; secure';
    if (this.httpOnly) s += '; HttpOnly';
    if (this.sameSite === SameSite.None) s += '; SameSite=None';
    else if (this.sameSite === SameSite.Lax) s += '; SameSite=Lax';
    else if (this.sameSite === SameSite.Strict) s += '; SameSite=Strict';
    return s;
  }

  toString() {
    return `${this.name}=${this.value}`;
  }
}

const lower = (s) => String(s).toLowerCase();

/** Ordered cookie list with case-insensitive name lookup. */
class HttpCookieCollection {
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

  get names() {
    return this._list.map((c) => c.name);
  }

  add(cookie) {
    if (!cookie) throw new TypeError('cookie is required.');
    this._list.push(cookie);
  }

  /** Replaces the first cookie with the same name, or adds it. */
  set(cookie) {
    if (!cookie) throw new TypeError('cookie is required.');
    const i = this._list.findIndex((c) => lower(c.name) === lower(cookie.name));
    if (i >= 0) this._list[i] = cookie;
    else this._list.push(cookie);
  }

  get(name) {
    const n = lower(name);
    return this._list.find((c) => lower(c.name) === n) || null;
  }

  remove(name) {
    const n = lower(name);
    this._list = this._list.filter((c) => lower(c.name) !== n);
  }

  clear() {
    this._list = [];
  }
}

/** Parses a Cookie request header ("a=1; b=2"). Values are kept raw (not URL-decoded). */
function parseCookieHeader(header, target) {
  if (!header) return;
  for (const part of header.split(';')) {
    const p = part.trim();
    if (p.length === 0) continue;
    const eq = p.indexOf('=');
    if (eq < 0) target.add(new HttpCookie('', p));
    else target.add(new HttpCookie(p.slice(0, eq).trim(), p.slice(eq + 1).trim()));
  }
}

module.exports = { HttpCookie, HttpCookieCollection, SameSite, parseCookieHeader };
