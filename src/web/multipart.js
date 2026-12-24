'use strict';
// multipart/form-data (RFC 7578) over a fully received body, plus uploaded-file types
// (port of cshttp MultipartParser, HttpPostedFile, HttpFileCollection).

const fs = require('node:fs');
const { HttpException } = require('./errors');
const { getParameter, decodeExtValue } = require('./header-value');
const { decodeBytes, NameValues } = require('./encoding');

/** An uploaded file. The data is a view into the request body (no copy). */
class HttpPostedFile {
  constructor(fileName, contentType, data) {
    this.fileName = fileName ?? '';   // as sent by the client; never use it as a path
    this.contentType = contentType ?? '';
    this._data = data;
  }

  get contentLength() {
    return this._data.length;
  }

  toBuffer() {
    return Buffer.from(this._data);
  }

  saveAs(filePath) {
    fs.writeFileSync(filePath, this._data);
  }
}

class HttpFileCollection {
  constructor() {
    this._list = [];
  }

  get count() {
    return this._list.length;
  }

  at(index) {
    return this._list[index].file;
  }

  keyAt(index) {
    return this._list[index].key;
  }

  get keys() {
    return this._list.map((e) => e.key);
  }

  add(name, file) {
    this._list.push({ key: name, file });
  }

  get(name) {
    const n = String(name).toLowerCase();
    const e = this._list.find((x) => String(x.key).toLowerCase() === n);
    return e ? e.file : null;
  }

  getMultiple(name) {
    const n = String(name).toLowerCase();
    return this._list.filter((x) => String(x.key).toLowerCase() === n).map((x) => x.file);
  }
}

const CRLF_CRLF = Buffer.from('\r\n\r\n', 'latin1');

function startsWith(buf, prefix) {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

function indexWithinWindow(buf, pattern, from, window) {
  const idx = buf.indexOf(pattern, from);
  return idx >= 0 && idx + pattern.length <= from + window ? idx : -1;
}

/**
 * Parses a multipart body into `form` (NameValues) and `files` (HttpFileCollection).
 * `body` is a Buffer. Malformed input throws HttpException(400).
 */
function parseMultipart(body, boundary, charset, form, files, settings) {
  if (!boundary || boundary.length > 200) throw new HttpException(400, 'Missing or invalid multipart boundary.');
  for (let i = 0; i < boundary.length; i++) {
    const c = boundary.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) throw new HttpException(400, 'Invalid multipart boundary.');
  }

  const dash = Buffer.from('--' + boundary, 'latin1');
  const crlfDash = Buffer.from('\r\n--' + boundary, 'latin1');
  const end = body.length;

  // First delimiter: at the very start, or after a preamble ending with CRLF.
  let p;
  if (startsWith(body, dash)) {
    p = dash.length;
  } else {
    const idx = body.indexOf(crlfDash);
    if (idx < 0) throw new HttpException(400, 'Multipart body has no boundary.');
    p = idx + crlfDash.length;
  }

  let parts = 0;
  for (;;) {
    // After a delimiter: "--" closes, otherwise optional padding then CRLF.
    if (p + 1 < end && body[p] === 45 && body[p + 1] === 45) return;
    while (p < end && (body[p] === 32 || body[p] === 9)) p++;
    if (p + 1 >= end || body[p] !== 13 || body[p + 1] !== 10) throw new HttpException(400, 'Malformed multipart delimiter.');
    p += 2;

    if (++parts > settings.maxMultipartParts) throw new HttpException(400, 'Too many multipart parts.');

    let headerEnd, dataStart;
    if (p + 1 < end && body[p] === 13 && body[p + 1] === 10) {
      headerEnd = p;
      dataStart = p + 2;
    } else {
      const window = Math.min(end - p, settings.maxMultipartHeaderBytes + 4);
      const idx = indexWithinWindow(body, CRLF_CRLF, p, window);
      if (idx < 0) throw new HttpException(400, 'Multipart part headers are too large or truncated.');
      headerEnd = idx;
      dataStart = idx + 4;
    }

    const next = body.indexOf(crlfDash, dataStart);
    if (next < 0) throw new HttpException(400, 'Multipart body is truncated.');
    const dataLength = next - dataStart;

    const headerText = body.toString('utf8', p, headerEnd);
    let disposition = null, contentType = null;
    for (const line of headerText.split('\r\n')) {
      if (line.length === 0) continue;
      const colon = line.indexOf(':');
      if (colon <= 0) throw new HttpException(400, 'Malformed multipart part header.');
      const hname = line.slice(0, colon).trim();
      const hvalue = line.slice(colon + 1).trim();
      if (hname.toLowerCase() === 'content-disposition') disposition = hvalue;
      else if (hname.toLowerCase() === 'content-type') contentType = hvalue;
    }

    const name = getParameter(disposition, 'name');
    if (name !== null) {
      const starred = getParameter(disposition, 'filename*');
      let fileName = starred !== null ? decodeExtValue(starred) : null;
      if (fileName === null) fileName = getParameter(disposition, 'filename');

      if (fileName !== null) {
        if (files.count >= settings.maxCollectionKeys) throw new HttpException(400, 'Too many uploaded files.');
        files.add(name, new HttpPostedFile(fileName, contentType || 'application/octet-stream',
          body.subarray(dataStart, dataStart + dataLength)));
      } else {
        if (form.count >= settings.maxCollectionKeys && !form.has(name)) {
          throw new HttpException(400, `The request contains more than ${settings.maxCollectionKeys} form keys.`);
        }
        form.add(name, decodeBytes(body.subarray(dataStart, next), charset));
      }
    }

    p = next + crlfDash.length;
  }
}

module.exports = { HttpPostedFile, HttpFileCollection, parseMultipart };
