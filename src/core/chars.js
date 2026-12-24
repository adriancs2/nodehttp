'use strict';
// Character classes from RFC 9110 / RFC 9112 (port of cshttp HttpChars).

const TOKEN = new Uint8Array(256);
for (const ch of "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!#$%&'*+-.^_`|~") {
  TOKEN[ch.charCodeAt(0)] = 1;
}

/** tchar: allowed in methods and header names. */
const isTokenByte = (b) => TOKEN[b] === 1;

function isTokenString(s) {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255 || TOKEN[c] !== 1) return false;
  }
  return true;
}

/** field-vchar / obs-text / SP / HTAB. Rejects NUL, CR, LF and other controls. */
const isFieldValueByte = (b) => b === 9 || (b >= 0x20 && b !== 0x7f);

/** Request-target bytes: visible, no space or control. */
const isTargetByte = (b) => b > 0x20 && b !== 0x7f;

/** True when a header value can be sent safely (no CR, LF, NUL or other controls except HTAB). */
function isSafeFieldValue(s) {
  if (s == null) return true;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 9) continue;
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

function hexValue(b) {
  if (b >= 48 && b <= 57) return b - 48;   // 0-9
  if (b >= 97 && b <= 102) return b - 87;  // a-f
  if (b >= 65 && b <= 70) return b - 55;   // A-F
  return -1;
}

module.exports = {
  isTokenByte,
  isTokenString,
  isFieldValueByte,
  isTargetByte,
  isSafeFieldValue,
  hexValue,
};
