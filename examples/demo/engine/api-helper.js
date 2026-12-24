'use strict';

const crypto = require('node:crypto');
const { Request, Response } = require('../../../src');

const ApiHelper = {
  getBaseUrl() {
    const url = Request.url;
    return `${url.protocol}//${url.host}`;
  },

  writeHtml(html, statusCode = 200, publicCacheable = false) {
    Response.statusCode = statusCode;
    Response.contentType = 'text/html; charset=utf-8';
    Response.setHeader('Cache-Control', publicCacheable ? 'no-cache' : 'no-store');
    Response.write(html);
  },

  sendPublicHtml(html) {
    const hash = crypto.createHash('sha1').update(html, 'utf8').digest('hex').slice(0, 24);
    const etag = `"${hash}"`;
    Response.setHeader('ETag', etag);
    Response.setHeader('Cache-Control', 'no-cache');

    const inm = Request.headers.get('If-None-Match') || '';
    if (inm.includes(etag)) {
      Response.statusCode = 304;
      return;
    }

    Response.contentType = 'text/html; charset=utf-8';
    Response.write(html);
  },

  writeJson(obj, statusCode = 200) {
    Response.statusCode = statusCode;
    Response.contentType = 'application/json; charset=utf-8';
    Response.setHeader('Cache-Control', 'no-store');
    Response.write(JSON.stringify(obj));
  },

  writeSuccess(message = 'Success', data) {
    ApiHelper.writeJson(
      data === undefined ? { success: true, message } : { success: true, message, data }
    );
  },

  writeError(message, statusCode = 400) {
    ApiHelper.writeJson({ success: false, message }, statusCode);
  },

  jsonForScript(value) {
    return JSON.stringify(value).replace(/</g, '\\u003c');
  },
};

module.exports = { ApiHelper };
