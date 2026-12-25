'use strict';
// Static files: MIME types, caching (Cache-Control, ETag, Last-Modified, 304),
// single byte ranges (206/416), HEAD, and path-traversal protection
// (port of cshttp MimeTypes, StaticFileOptions and StaticFiles).

const fs = require('node:fs');
const path = require('node:path');
const { HttpDate } = require('../core/headers');

const MIME = new Map(Object.entries({
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.map': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.xml': 'application/xml', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject', '.pdf': 'application/pdf', '.zip': 'application/zip',
  '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.webmanifest': 'application/manifest+json',
}));

const MimeTypes = {
  /** Content type for an extension (".css") or file name, or null if unknown. */
  get(extOrName) {
    if (!extOrName) return null;
    const ext = extOrName[0] === '.' ? extOrName.toLowerCase() : path.extname(extOrName).toLowerCase();
    return MIME.get(ext) ?? null;
  },
  set(extension, contentType) {
    if (!extension || extension[0] !== '.') throw new Error("Extension must start with '.'.");
    MIME.set(extension.toLowerCase(), contentType);
  },
};

class StaticFileOptions {
  constructor(requestPrefix, physicalPath) {
    /** URL prefix such as "/css/". Matched case-insensitively. */
    this.requestPrefix = requestPrefix;
    /** Folder to serve. A relative path is resolved against the application root. */
    this.physicalPath = physicalPath;
    /** Cache lifetime in seconds for unversioned requests. Zero or less sends "no-cache". */
    this.maxAgeSeconds = 3600;
    /** When the URL carries the version query key, cache for a year as immutable. */
    this.immutableWhenVersioned = true;
    this.versionQueryKey = 'v';
    /** Per-file override: (relativePath) => seconds or null for the default. */
    this.maxAgeOverride = null;
    /** Send ETag / Last-Modified and answer conditional requests with 304. */
    this.useValidators = true;
    /** Serve files whose extension is unknown (as defaultContentType). Off like IIS. */
    this.serveUnknownFileTypes = false;
    this.defaultContentType = 'application/octet-stream';
    /** When the file does not exist: false answers 404; true returns false so the app can route it. */
    this.passThroughWhenMissing = false;
  }
}

const ONE_YEAR_SECONDS = 365 * 24 * 3600;
const IS_WINDOWS = process.platform === 'win32';

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Dot files and folders (".git", ".env.json") are private by convention; ".well-known" is public (RFC 8615). */
const isHidden = (rel) => rel.split('/').some((s) => s.startsWith('.') && s !== '.well-known');

const digits = (s) => (s.length === 0 || s.length > 18 || !/^[0-9]+$/.test(s) ? null : Number(s));

function resolveRoot(physical, appRoot) {
  if (!physical) throw new Error('StaticFileOptions.physicalPath is required.');
  let root = path.isAbsolute(physical) ? physical : path.join(appRoot, physical);
  root = path.resolve(root);
  return root.endsWith(path.sep) ? root : root + path.sep;
}

/** Maps a decoded relative URL path into root, or null if it is unsafe or escapes root. */
function safeCombine(root, rel) {
  if (!root || !rel) return null;
  let r = path.resolve(root);
  if (!r.endsWith(path.sep)) r += path.sep;
  if (rel.startsWith('~/')) rel = rel.slice(2);
  else if (rel.startsWith('/')) rel = rel.slice(1);
  if (rel.length === 0) return null;
  if (/[\0\\:]/.test(rel)) return null;
  for (const s of rel.split('/')) {
    if (s.length === 0 || s === '.' || s === '..') return null;
    const last = s[s.length - 1];
    if (last === '.' || last === ' ') return null; // Windows silently strips these
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x20) return null;
  }
  const full = path.resolve(path.join(r, ...rel.split('/')));
  const inside = IS_WINDOWS
    ? full.toLowerCase().startsWith(r.toLowerCase())
    : full.startsWith(r);
  return inside ? full : null;
}

/** Returns { status: 200 | 206 | 416, start, end }. 200 = ignore the header. */
function parseRange(header, length) {
  const h = header.trim();
  if (!/^bytes=/i.test(h)) return { status: 200 };
  const spec = h.slice(6).trim();
  if (spec.includes(',')) return { status: 200 }; // multiple ranges: send the whole file
  const dash = spec.indexOf('-');
  if (dash < 0) return { status: 200 };
  const a = spec.slice(0, dash).trim(), b = spec.slice(dash + 1).trim();
  if (a.length === 0) {
    const y = digits(b);
    if (y === null) return { status: 200 };
    if (y === 0 || length === 0) return { status: 416 };
    return { status: 206, start: Math.max(0, length - y), end: length - 1 };
  }
  const x = digits(a);
  if (x === null) return { status: 200 };
  let y;
  if (b.length === 0) {
    y = length - 1;
  } else {
    y = digits(b);
    if (y === null) return { status: 200 };
    if (y < x) return { status: 200 };
    if (y > length - 1) y = length - 1;
  }
  if (x >= length) return { status: 416 };
  return { status: 206, start: x, end: y };
}

function isNotModified(head, etag, lastModified) {
  const inm = head.headers.getCombined('If-None-Match');
  if (inm !== null) {
    for (const part of inm.split(',')) {
      let t = part.trim();
      if (t === '*') return true;
      if (t.startsWith('W/')) t = t.slice(2);
      if (t === etag) return true;
    }
    return false; // If-None-Match takes precedence over If-Modified-Since
  }
  const ims = HttpDate.tryParse(head.headers.get('If-Modified-Since'));
  return ims ? lastModified.getTime() <= ims.getTime() : false;
}

function ifRangeMatches(head, etag, lastModified) {
  let ir = head.headers.get('If-Range');
  if (ir === null) return true;
  ir = ir.trim();
  if (ir.startsWith('"')) return ir === etag;
  const d = HttpDate.tryParse(ir);
  return d !== null && d.getTime() === lastModified.getTime();
}

function cacheControlFor(head, rel, o) {
  const query = head.query || '';
  if (o.immutableWhenVersioned && o.versionQueryKey && query.split('&').some((p) => p.startsWith(o.versionQueryKey + '='))) {
    return `public, max-age=${ONE_YEAR_SECONDS}, immutable`;
  }
  let maxAge = o.maxAgeSeconds;
  if (typeof o.maxAgeOverride === 'function') {
    const over = o.maxAgeOverride(rel);
    if (over !== null && over !== undefined) maxAge = over;
  }
  if (maxAge <= 0) return 'no-cache';
  return `public, max-age=${Math.floor(maxAge)}`;
}

function notFound(res, o) {
  if (o.passThroughWhenMissing) return false;
  res.statusCode = 404;
  res.contentType = 'text/plain';
  res.write('Not Found');
  return true;
}

/**
 * Serves a file for a request under options.requestPrefix. Returns true when the request
 * was handled (file sent, 304, 404, 405, 416), false when it was not under the prefix.
 */
function tryServe(context, options) {
  if (!context) throw new Error('StaticFiles.tryServe requires a context.');
  if (!options) throw new Error('StaticFileOptions is required.');
  const { request: req, response: res } = context;
  const head = req.head;

  let prefix = options.requestPrefix ?? '/';
  if (!prefix.endsWith('/')) prefix += '/';
  const p = req.path;
  if (!p.toLowerCase().startsWith(prefix.toLowerCase())) return false;
  const rel = p.slice(prefix.length);

  const appRoot = require('../webapp').WebApp.applicationPhysicalPath;
  const root = resolveRoot(options.physicalPath, appRoot);
  const full = safeCombine(root, rel);
  if (!full || isHidden(rel) || !isFile(full)) return notFound(res, options);

  let contentType = MimeTypes.get(path.extname(full));
  if (contentType === null) {
    if (!options.serveUnknownFileTypes) return notFound(res, options);
    contentType = options.defaultContentType;
  }

  const method = head.method;
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.appendHeader('Allow', 'GET, HEAD');
    res.contentType = 'text/plain';
    res.write('Method Not Allowed');
    return true;
  }

  const st = fs.statSync(full);
  const length = st.size;
  const lastModified = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
  const etag = `"${Math.floor(st.mtimeMs * 10000).toString(16)}-${length.toString(16)}"`;

  res.contentType = contentType;
  res.cacheControl = cacheControlFor(head, rel, options);
  res.appendHeader('Accept-Ranges', 'bytes');
  if (options.useValidators) {
    res.appendHeader('ETag', etag);
    res.appendHeader('Last-Modified', HttpDate.format(lastModified));
    if (isNotModified(head, etag, lastModified)) {
      res.statusCode = 304;
      return true;
    }
  }

  const range = head.headers.get('Range');
  if (range !== null && method === 'GET' && ifRangeMatches(head, etag, lastModified)) {
    const r = parseRange(range, length);
    if (r.status === 416) {
      res.statusCode = 416;
      res.appendHeader('Content-Range', `bytes */${length}`);
      return true;
    }
    if (r.status === 206) {
      res.statusCode = 206;
      res.appendHeader('Content-Range', `bytes ${r.start}-${r.end}/${length}`);
      res.transmitFileRange(full, r.start, r.end - r.start + 1);
      return true;
    }
  }

  res.transmitFileRange(full, 0, length); // headers and conditions were handled above
  return true;
}

const StaticFiles = { tryServe, safeCombine, parseRange };

module.exports = {
  MimeTypes,
  StaticFileOptions,
  StaticFiles,
  resolveRoot,
  safeCombine,
  parseRange,
  isNotModified,
  ifRangeMatches,
  tryServe,
};
