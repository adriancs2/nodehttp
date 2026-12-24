'use strict';
// Structured header values: media types, ;-separated parameters, RFC 8187 ext-values
// (port of cshttp HeaderValue).

const { percentDecodeString } = require('./encoding');

/** "text/html; charset=utf-8" gives "text/html" (lower-case). */
function getMediaType(value) {
  if (!value) return '';
  const semi = value.indexOf(';');
  return (semi < 0 ? value : value.slice(0, semi)).trim().toLowerCase();
}

/** Returns a parameter value (quotes removed, backslash escapes resolved), or null. */
function getParameter(value, name) {
  if (!value) return null;
  let i = value.indexOf(';');
  while (i >= 0 && i < value.length) {
    i++;
    while (i < value.length && (value[i] === ' ' || value[i] === '\t')) i++;
    const nameStart = i;
    while (i < value.length && value[i] !== '=' && value[i] !== ';') i++;
    const pname = value.slice(nameStart, i).trim();
    let pvalue = null;
    if (i < value.length && value[i] === '=') {
      i++;
      while (i < value.length && (value[i] === ' ' || value[i] === '\t')) i++;
      if (i < value.length && value[i] === '"') {
        let sb = '';
        i++;
        while (i < value.length && value[i] !== '"') {
          if (value[i] === '\\' && i + 1 < value.length) i++;
          sb += value[i];
          i++;
        }
        pvalue = sb;
        while (i < value.length && value[i] !== ';') i++;
      } else {
        const vStart = i;
        while (i < value.length && value[i] !== ';') i++;
        pvalue = value.slice(vStart, i).trim();
      }
    }
    if (pname.toLowerCase() === name.toLowerCase()) return pvalue !== null ? pvalue : '';
    if (i >= value.length) break;
  }
  return null;
}

/** Decodes an RFC 8187 ext-value such as UTF-8''na%C3%AFve.txt. Returns null if malformed. */
function decodeExtValue(extValue) {
  if (extValue == null) return null;
  const q1 = extValue.indexOf("'");
  if (q1 < 0) return null;
  const q2 = extValue.indexOf("'", q1 + 1);
  if (q2 < 0) return null;
  return percentDecodeString(extValue.slice(q2 + 1), false, extValue.slice(0, q1) || 'utf-8');
}

module.exports = { getMediaType, getParameter, decodeExtValue };
