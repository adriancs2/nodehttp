'use strict';
// Bridge between node:http and the cshttp-style layer. Node's llhttp parser has already
// parsed the request; these helpers turn its IncomingMessage into the head, body and
// connection shapes that HttpRequest and HttpResponse expect.

const net = require('node:net');
const { HttpHeaders } = require('../core/headers');
const { HttpException } = require('../web/errors');
const { normalizeIp } = require('../web/request');

const EMPTY = Buffer.alloc(0);

/** Request head in the shape the web layer reads (method, path, query, headers, framing). */
function toHead(req, allowKeepAlive) {
  const target = req.url || '/';
  const headers = new HttpHeaders();
  const raw = req.rawHeaders; // flat [name, value, name, value, ...], duplicates kept
  for (let i = 0; i + 1 < raw.length; i += 2) headers.add(raw[i], raw[i + 1]);

  let targetForm;
  let path;
  let query = null;
  if (target === '*') {
    targetForm = 'asterisk';
    path = '*';
  } else {
    targetForm = target.startsWith('/') ? 'origin' : 'absolute';
    if (targetForm === 'absolute') {
      let u;
      try { u = new URL(target); } catch { u = new URL('http://invalid/'); }
      path = u.pathname;
      query = u.search ? u.search.slice(1) : null;
    } else {
      const q = target.indexOf('?');
      path = q >= 0 ? target.slice(0, q) : target;
      query = q >= 0 ? target.slice(q + 1) : null;
    }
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

module.exports = { toHead, readBody, connectionInfo };
