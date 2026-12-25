'use strict';
// Bridge between node:http and the cshttp-style layer. Node's llhttp parser has already
// parsed the request; these helpers turn its IncomingMessage into the head, body and
// connection shapes that HttpRequest and HttpResponse expect.

const net = require('node:net');
const { HttpHeaders } = require('../core/headers');
const { HttpException } = require('../web/errors');
const { normalizeIp } = require('../web/request');

const EMPTY = Buffer.alloc(0);

// uri-host [ ":" port ] (RFC 9110 7.2). An empty value is allowed.
const HOST = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9\-._~!$&'()*+,;=%]*)(?::[0-9]*)?$/;
const ABSOLUTE = /^https?:\/\/([^/?]*)(.*)$/is;

/**
 * llhttp accepts some requests that RFC 9112 says to refuse. Node passes the original values on,
 * so they are checked here, before the body is read and before the application sees anything.
 * Returns null, or { status, message } for a request that must be refused.
 */
function checkRequest(req) {
  const bad = (message, status = 400) => ({ status, message });
  if (req.httpVersionMajor > 1) return bad('HTTP version not supported.', 505);
  if (req.httpVersionMajor < 1) return bad('Missing HTTP version.');

  const hosts = [];
  const codings = [];
  const raw = req.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name === 'host') hosts.push(raw[i + 1]);
    else if (name === 'transfer-encoding') codings.push(raw[i + 1]);
  }
  if (hosts.length > 1) return bad('More than one Host header.');
  if (hosts.length === 1 && !HOST.test(hosts[0].trim())) return bad('Invalid Host header.');

  const target = req.url || '';
  if (target.includes('#')) return bad('Fragment in request target.');
  if (target === '*') {
    if (req.method !== 'OPTIONS') return bad('"*" is only valid with OPTIONS.');
  } else if (!target.startsWith('/')) {
    const m = ABSOLUTE.exec(target);
    if (!m || m[1] === '' || !HOST.test(m[1])) return bad('Invalid request target.');
  }

  if (codings.length > 0) {
    // HTTP/1.0 has no Transfer-Encoding: where the message ends is anyone's guess.
    if (req.httpVersionMinor === 0) return bad('Transfer-Encoding in HTTP/1.0.');
    const all = codings.join(',').toLowerCase().split(',').map((c) => c.trim());
    if (all[all.length - 1] !== 'chunked' || all.indexOf('chunked') !== all.length - 1) return bad('Invalid Transfer-Encoding.');
    if (all.length > 1) return bad('Transfer coding not supported.', 501);
  }
  return null;
}

/** The answer to a request that Node's parser refused, from the error of the "clientError" event. */
function parserProblem(err) {
  const packet = err.rawPacket ? err.rawPacket.toString('latin1') : '';
  const line = packet.split('\r\n', 1)[0];
  switch (err.code) {
    case 'ERR_HTTP_REQUEST_TIMEOUT':
      return { status: 408, message: 'Timed out receiving the request.' };
    case 'HPE_HEADER_OVERFLOW':
      // Still inside the request line after so many bytes: it is the target that is too long.
      return /^[A-Z]+ [^\s]{8192,}/.test(line)
        ? { status: 414, message: 'Request target too long.' }
        : { status: 431, message: 'Request headers too large.' };
    case 'HPE_INVALID_METHOD':
      return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+ [^\s]+ HTTP\/1\.[0-9]$/.test(line)
        ? { status: 501, message: 'Unknown method.' }
        : { status: 400, message: 'Malformed request.' };
    case 'HPE_INVALID_VERSION':
      return / HTTP\/[2-9]\.[0-9]$/.test(line)
        ? { status: 505, message: 'HTTP version not supported.' }
        : { status: 400, message: 'Malformed request.' };
    default:
      return { status: 400, message: 'Malformed request.' };
  }
}

/** Request head in the shape the web layer reads (method, path, query, headers, framing). */
function toHead(req, allowKeepAlive) {
  const target = req.url || '/';
  const absolute = ABSOLUTE.exec(target);
  const headers = new HttpHeaders();
  const raw = req.rawHeaders; // flat [name, value, name, value, ...], duplicates kept
  for (let i = 0; i + 1 < raw.length; i += 2) {
    // The host of an absolute target replaces the Host header (RFC 9112 3.2.2).
    if (absolute && raw[i].toLowerCase() === 'host') continue;
    headers.add(raw[i], raw[i + 1]);
  }
  if (absolute) headers.add('Host', absolute[1]);

  let targetForm;
  let path;
  let query = null;
  if (target === '*') {
    targetForm = 'asterisk';
    path = '*';
  } else {
    targetForm = absolute ? 'absolute' : 'origin';
    // Not through URL(): it would resolve ".." and decode, unlike the other form.
    let rest = absolute ? absolute[2] : target;
    if (!rest.startsWith('/')) rest = '/' + rest;
    const q = rest.indexOf('?');
    path = q >= 0 ? rest.slice(0, q) : rest;
    query = q >= 0 ? rest.slice(q + 1) : null;
  }

  const major = req.httpVersionMajor;
  const minor = req.httpVersionMinor;
  const conn = (headers.getCombined('Connection') || '').toLowerCase();
  // HTTP/1.1 is persistent unless "close"; HTTP/1.0 only with "keep-alive".
  let keepAlive = major === 1 && minor >= 1 ? !/\bclose\b/.test(conn) : /\bkeep-alive\b/.test(conn);
  if (!allowKeepAlive) keepAlive = false;

  let bodyKind = 'none';
  let contentLength = 0;
  if (headers.getCombined('Transfer-Encoding') !== null) {
    bodyKind = 'chunked'; // llhttp already rejects Content-Length together with this
  } else if (headers.contains('Content-Length')) {
    bodyKind = 'content-length';
    contentLength = Number(headers.get('Content-Length'));
  }

  return {
    method: req.method,
    target,
    targetForm,
    path,
    query,
    version: `HTTP/${major}.${minor}`,
    versionMajor: major,
    versionMinor: minor,
    headers,
    host: headers.get('Host'),
    keepAlive,
    expectContinue: /100-continue/i.test(headers.get('Expect') || ''),
    bodyKind,
    contentLength,
  };
}

/**
 * Collects the whole request body. Rejects with HttpException on size (413), slow upload
 * (408), idle timeout (408) or a client that disconnects early (400).
 * limits: { maxBytes, bodyReadTimeoutMs, minRate, graceMs }
 */
function readBody(req, head, limits) {
  return new Promise((resolve, reject) => {
    if (head.bodyKind === 'none') {
      resolve(EMPTY);
      return;
    }
    if (head.bodyKind === 'content-length' && head.contentLength > limits.maxBytes) {
      reject(new HttpException(413, 'Request body too large.'));
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const started = Date.now();

    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.setTimeout(0);
      if (err) reject(err);
      else resolve(value);
    };

    const onData = (chunk) => {
      total += chunk.length;
      if (total > limits.maxBytes) {
        settle(new HttpException(413, 'Request body too large.'));
        return;
      }
      chunks.push(chunk);
      const elapsed = Date.now() - started;
      if (limits.minRate > 0 && elapsed > limits.graceMs && (total * 1000) / elapsed < limits.minRate) {
        settle(new HttpException(408, 'Request body is arriving too slowly.'));
      }
    };

    req.on('data', onData);
    req.once('end', () => settle(null, Buffer.concat(chunks, total)));
    req.once('close', () => settle(new HttpException(400, 'Client disconnected before the body was received.')));
    req.setTimeout(limits.bodyReadTimeoutMs, () => {
      settle(new HttpException(408, 'Timed out receiving the request body.'));
    });
  });
}

function isTrusted(ip, list) {
  const n = normalizeIp(ip);
  return list.some((p) => normalizeIp(p) === n);
}

/**
 * Peer and local addresses, TLS flag, and (only from trusted proxies) the client address
 * and scheme from X-Forwarded-For / X-Forwarded-Proto.
 */
function connectionInfo(req, binding, trustedProxies) {
  const s = req.socket;
  const peer = normalizeIp(s.remoteAddress || '');
  const info = {
    remoteAddress: peer,
    peerAddress: peer,
    remotePort: s.remotePort || 0,
    localAddress: normalizeIp(s.localAddress || ''),
    localPort: s.localPort || 0,
    isSecure: binding.isHttps,
  };
  if (trustedProxies.length === 0 || !isTrusted(peer, trustedProxies)) return info;

  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const parts = String(xff).split(',');
    for (let i = parts.length - 1; i >= 0; i--) {
      const ip = normalizeIp(parts[i].trim());
      if (!net.isIP(ip)) break;
      info.remoteAddress = ip;
      if (!isTrusted(ip, trustedProxies)) break;
    }
  }
  const proto = req.headers['x-forwarded-proto'];
  if (proto) {
    const parts = String(proto).split(',');
    const last = parts[parts.length - 1].trim().toLowerCase();
    if (last === 'https') info.isSecure = true;
    else if (last === 'http') info.isSecure = false;
  }
  return info;
}

module.exports = { checkRequest, parserProblem, toHead, readBody, connectionInfo };
