'use strict';
// Percent-decoding, form/query parsing, HTML/URL/JS encoders
// (port of cshttp PercentDecoder, UrlEncodedParser, WebApp/HttpUtility helpers).

const { hexValue } = require('../core/chars');
const { HttpException } = require('./errors');

/** Decodes bytes with a charset label; unknown labels fall back to UTF-8. */
function decodeBytes(buf, charset) {
  try {
    return new TextDecoder(charset || 'utf-8').decode(buf);
  } catch {
    return Buffer.from(buf).toString('utf8');
  }
}

/** Maps a charset label to a Node Buffer encoding name (unsupported labels use UTF-8). */
function encodingFor(charset) {
  const l = String(charset || '').trim().toLowerCase();
  if (l === '' || l === 'utf-8' || l === 'utf8') return 'utf8';
  if (l === 'us-ascii' || l === 'ascii' || l === 'iso-8859-1' || l === 'latin1' || l === 'windows-1252') return 'latin1';
  if (l === 'utf-16le' || l === 'utf-16') return 'utf16le';
  return 'utf8';
}

/**
 * Percent-decodes bytes, then decodes the charset. Invalid escapes such as "%zz"
 * or a trailing "%" are kept literally and never throw.
 */
function percentDecodeBytes(data, plusAsSpace, charset) {
  if (data.length === 0) return '';
  const out = Buffer.allocUnsafe(data.length);
  let o = 0;
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if (b === 37 && i + 2 < data.length) {
      const h1 = hexValue(data[i + 1]), h2 = hexValue(data[i + 2]);
      if (h1 >= 0 && h2 >= 0) {
        out[o++] = (h1 << 4) | h2;
        i += 2;
        continue;
      }
    }
    out[o++] = plusAsSpace && b === 43 ? 32 : b;
  }
  return decodeBytes(out.subarray(0, o), charset);
}

function percentDecodeString(s, plusAsSpace, charset) {
  if (!s) return s;
  if (s.indexOf('%') < 0 && (!plusAsSpace || s.indexOf('+') < 0)) return s;
  return percentDecodeBytes(Buffer.from(s, 'utf8'), plusAsSpace, charset);
}

const norm = (k) => (k === null || k === undefined ? '\u0000' : String(k).toLowerCase());

/**
 * Name/value collection with duplicate keys kept in order (NameValueCollection).
 * Keys are case-insensitive; a key-less segment ("a" in "?a") has a null key.
 */
class NameValues {
  constructor() {
    this._entries = [];
    this.readOnly = false;
  }

  add(key, value) {
    if (key instanceof NameValues) {
      for (const [k, v] of key.entries()) this.add(k, v);
      return;
    }
    if (this.readOnly) throw new Error('The collection is read-only.');
    this._entries.push({ key: key == null ? null : String(key), value: value == null ? '' : String(value) });
  }

  /** Number of distinct keys. */
  get count() {
    return this.keys.length;
  }

  get keys() {
    const seen = new Set();
    const out = [];
    for (const e of this._entries) {
      const n = norm(e.key);
      if (!seen.has(n)) { seen.add(n); out.push(e.key); }
    }
    return out;
  }

  has(key) {
    const n = norm(key);
    return this._entries.some((e) => norm(e.key) === n);
  }

  getValues(key) {
    const n = norm(key);
    const v = this._entries.filter((e) => norm(e.key) === n).map((e) => e.value);
    return v.length ? v : null;
  }

  /** First value's list (values joined with ","), or null. */
  get(key) {
    const v = this.getValues(key);
    return v === null ? null : v.join(',');
  }

  *entries() {
    for (const e of this._entries) yield [e.key, e.value];
  }

  /** Re-encodes as a query string ("a=1&b=2"). */
  toQueryString() {
    const parts = [];
    for (const e of this._entries) {
      const k = e.key === null ? null : urlEncode(e.key);
      const v = urlEncode(e.value);
      parts.push(k === null ? v : `${k}=${v}`);
    }
    return parts.join('&');
  }
}

function addChecked(target, name, value, maxKeys) {
  if (maxKeys > 0 && target.count >= maxKeys && !target.has(name)) {
    throw new HttpException(400, `The request contains more than ${maxKeys} form or query keys.`);
  }
  target.add(name, value);
}

/**
 * application/x-www-form-urlencoded and query-string parsing with System.Web semantics.
 * `data` is a Buffer holding the raw bytes.
 */
function parseUrlEncodedBytes(data, target, charset, maxKeys) {
  const l = data.length;
  if (l === 0) return;
  let i = 0;
  while (i < l) {
    const si = i;
    let ti = -1;
    while (i < l) {
      const b = data[i];
      if (b === 61) { if (ti < 0) ti = i; }   // '='
      else if (b === 38) break;               // '&'
      i++;
    }
    let name = null, value;
    if (ti >= 0) {
      name = percentDecodeBytes(data.subarray(si, ti), true, charset);
      value = percentDecodeBytes(data.subarray(ti + 1, i), true, charset);
    } else {
      value = percentDecodeBytes(data.subarray(si, i), true, charset);
    }
    addChecked(target, name, value, maxKeys);
    if (i === l - 1 && data[i] === 38) addChecked(target, null, '', maxKeys);
    i++;
  }
}

function parseQueryString(query, charset = 'utf-8') {
  const c = new NameValues();
  let q = query || '';
  if (q[0] === '?') q = q.slice(1);
  parseUrlEncodedBytes(Buffer.from(q, 'utf8'), c, charset, 0);
  return c;
}

// ---- Encoders ----

const HTML_ENTITY = { '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;' };

/** Encodes & < > " ' and chars 160-255 (as &#N;). */
function htmlEncode(s) {
  if (s == null || s === '') return s;
  return String(s).replace(/[&<>"'\u00a0-\u00ff]/g, (c) => HTML_ENTITY[c] || `&#${c.charCodeAt(0)};`);
}

/** Encodes & " ' < for use inside quoted attributes. */
function htmlAttributeEncode(s) {
  if (s == null || s === '') return s;
  return String(s).replace(/[&"'<]/g, (c) => ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;' })[c]);
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae' };

function htmlDecode(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return String(s).replace(/&([^&;\s]{1,9});/g, (m, e) => {
    if (e[0] === '#') {
      const hex = e[1] === 'x' || e[1] === 'X';
      const digits = hex ? e.slice(2) : e.slice(1);
      if (!digits || !(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return m;
      const code = parseInt(digits, hex ? 16 : 10);
      if (!(code >= 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return m;
      return String.fromCodePoint(code);
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
  });
}

const hex2 = (b) => b.toString(16).padStart(2, '0');

/** Space becomes '+'; safe chars are letters, digits and - _ . ! * ( ); others %xx. */
function urlEncode(s) {
  if (s == null) return null;
  let out = '';
  for (const b of Buffer.from(String(s), 'utf8')) {
    if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
        b === 0x2d || b === 0x5f || b === 0x2e || b === 0x21 || b === 0x2a || b === 0x28 || b === 0x29) {
      out += String.fromCharCode(b);
    } else if (b === 0x20) {
      out += '+';
    } else {
      out += '%' + hex2(b);
    }
  }
  return out;
}

/** Encodes spaces and non-ASCII as %xx in the path part only; keeps the query as is. */
function urlPathEncode(s) {
  if (!s) return s;
  const q = s.indexOf('?');
  const pathPart = q < 0 ? s : s.slice(0, q);
  let out = '';
  for (const b of Buffer.from(pathPart, 'utf8')) {
    out += b <= 0x20 || b >= 0x7f ? '%' + hex2(b) : String.fromCharCode(b);
  }
  return q < 0 ? out : out + s.slice(q);
}

function urlDecode(s, charset) {
  return percentDecodeString(s, true, charset || 'utf-8');
}

function javaScriptStringEncode(value, addDoubleQuotes = false) {
  let out = addDoubleQuotes ? '"' : '';
  if (value != null) {
    for (const c of String(value)) {
      switch (c) {
        case '"': out += '\\"'; break;
        case '\\': out += '\\\\'; break;
        case '\b': out += '\\b'; break;
        case '\f': out += '\\f'; break;
        case '\n': out += '\\n'; break;
        case '\r': out += '\\r'; break;
        case '\t': out += '\\t'; break;
        case "'": case '<': case '>': case '&':
          out += '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); break;
        default: {
          const code = c.charCodeAt(0);
          if (code < 0x20 || code === 0x2028 || code === 0x2029) out += '\\u' + code.toString(16).padStart(4, '0');
          else out += c;
        }
      }
    }
  }
  return addDoubleQuotes ? out + '"' : out;
}

module.exports = {
  decodeBytes,
  encodingFor,
  percentDecodeBytes,
  percentDecodeString,
  NameValues,
  parseUrlEncodedBytes,
  parseQueryString,
  htmlEncode,
  htmlAttributeEncode,
  htmlDecode,
  urlEncode,
  urlPathEncode,
  urlDecode,
  javaScriptStringEncode,
};
