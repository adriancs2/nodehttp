'use strict';
// Static-style accessors for the current request and response (port of cshttp's
// static Request / Response classes): Request.path, Response.write(...), etc.
// They only work while a request is being handled.

const { HttpContext } = require('./context');

function current() {
  const ctx = HttpContext.current;
  if (!ctx) throw new Error('Request/Response is only available during an active HTTP request.');
  return ctx;
}

const REQUEST_PROPS = [
  'head', 'connection', 'httpMethod', 'requestType', 'path', 'filePath', 'rawUrl', 'url',
  'queryString', 'form', 'files', 'cookies', 'headers', 'serverVariables', 'params',
  'contentType', 'contentLength', 'totalBytes', 'bodyBytes', 'bodyText', 'inputStream',
  'isSecureConnection', 'userHostAddress', 'isLocal', 'isAuthenticated', 'userAgent',
  'urlReferrer', 'acceptTypes', 'userLanguages', 'unvalidated',
];

const Request = {
  get current() {
    return current().request;
  },
  item(key) {
    return current().request.item(key);
  },
  binaryRead(count) {
    return current().request.binaryRead(count);
  },
  mapPath(virtualPath) {
    return current().request.mapPath(virtualPath);
  },
};
for (const name of REQUEST_PROPS) {
  Object.defineProperty(Request, name, { enumerable: true, get: () => current().request[name] });
}

const RESPONSE_PROPS = [
  'headersWritten', 'isClientConnected', 'keepAlive', 'isCompleted', 'headers', 'cookies',
  'bufferOutput', 'suppressContent', 'isRequestBeingRedirected', 'cache',
];
const RESPONSE_RW = ['statusCode', 'statusDescription', 'contentType', 'charset', 'contentEncoding',
  'cacheControl', 'redirectLocation', 'bufferOutput', 'suppressContent'];

const Response = {
  get current() {
    return current().response;
  },
  write(data) {
    current().response.write(data);
  },
  binaryWrite(buffer) {
    current().response.binaryWrite(buffer);
  },
  writeBytes(buffer, offset, count) {
    current().response.writeBytes(buffer, offset, count);
  },
  transmitFile(filename) {
    return current().response.transmitFile(filename);
  },
  transmitFileRange(filename, offset, length) {
    current().response.transmitFileRange(filename, offset, length);
  },
  appendHeader(name, value) {
    current().response.appendHeader(name, value);
  },
  setHeader(name, value) {
    current().response.setHeader(name, value);
  },
  appendCookie(cookie) {
    current().response.appendCookie(cookie);
  },
  setCookie(cookie) {
    current().response.setCookie(cookie);
  },
  flush() {
    return current().response.flush();
  },
  clear() {
    current().response.clear();
  },
  clearHeaders() {
    current().response.clearHeaders();
  },
  reset() {
    current().response.reset();
  },
  end() {
    current().response.end();
  },
  redirect(url, endResponse = true) {
    current().response.redirect(url, endResponse);
  },
  redirectPermanent(url, endResponse = true) {
    current().response.redirectPermanent(url, endResponse);
  },
  completeRequest() {
    current().completeRequest();
  },
};
for (const name of RESPONSE_PROPS) {
  Object.defineProperty(Response, name, { enumerable: true, get: () => current().response[name] });
}
for (const name of RESPONSE_RW) {
  if (name in Response) continue;
  Object.defineProperty(Response, name, {
    enumerable: true,
    get: () => current().response[name],
    set: (v) => { current().response[name] = v; },
  });
}

module.exports = { Request, Response };
