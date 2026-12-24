'use strict';
// Entry point for the Web Architecture Reference demo (default port: 8089).
// Run: node examples/demo/server.js

const path = require('node:path');
const { WebApp, Request, Response } = require('../../src');
const { AppSession } = require('./engine/app-session');
const HomePage = require('./rh/home-page');
const BookPage = require('./rh/book-page');
const BookPageApi = require('./rh/book-page-api');
const BookDetailPage = require('./rh/book-detail-page');
const UserProfilePage = require('./rh/user-profile-page');
const LoginPage = require('./rh/login-page');
const AuthApi = require('./rh/auth-api');
const PrintBooksPage = require('./rh/print-books-page');
const NotFoundPage = require('./rh/not-found-page');

WebApp.contentRoot = __dirname;
WebApp.options.maxRequestBodySize = 10 * 1024 * 1024; // 10 MB upload cap

async function onRequest() {
  let reqPath = Request.path.toLowerCase().trim().replace(/\/+$/, '');
  if (!reqPath) reqPath = '/';

  // 1. Block private/internal folders
  if (reqPath.startsWith('/app_data') || reqPath.startsWith('/data') || reqPath.startsWith('/engine') || reqPath.startsWith('/rh')) {
    return NotFoundPage.handleRequest();
  }

  // 2. Static file handler
  if (reqPath.startsWith('/css/') || reqPath.startsWith('/js/') || reqPath.startsWith('/assets/') || reqPath === '/favicon.ico') {
    const filePath = WebApp.mapPath(reqPath);
    const hasVersion = !!Request.queryString.get('v');
    Response.setHeader('Cache-Control', hasVersion
      ? 'public, max-age=31536000, immutable'
      : 'public, no-cache');
    if (!Response.transmitFile(filePath)) {
      NotFoundPage.handleRequest();
    }
    return;
  }

  // 3. Rehydrate persistent login session if needed
  await AppSession.tryRestoreFromCookie();

  // 4. Application route switch
  switch (reqPath) {
    case '/':
    case '/home':        return HomePage.handleRequest();
    case '/books':       return BookPage.handleRequest();
    case '/bookapi':     return BookPageApi.handleRequest();
    case '/login':       return LoginPage.handleRequest();
    case '/authapi':     return AuthApi.handleRequest();
    case '/print/books': return PrintBooksPage.handleRequest();
  }

  // 5. Prefix routes for parameterized URLs
  if (reqPath.startsWith('/u/'))    return UserProfilePage.handleRequest(reqPath.slice(3));
  if (reqPath.startsWith('/book/')) return BookDetailPage.handleRequest(reqPath.slice(6));

  return NotFoundPage.handleRequest();
}

if (require.main === module) {
  WebApp.run(8089, onRequest).catch((ex) => {
    console.error(ex);
    process.exit(1);
  });
}

module.exports = { onRequest, rootDir: __dirname };
