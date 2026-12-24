'use strict';

const { WebApp } = require('../../../src');
const { StaticAsset } = require('./static-asset');
const { AppSession } = require('./app-session');

class PageTemplate {
  constructor({ title = 'Demo', description = '', bodyClass = '', extraHeaderText = '', extraFooterText = '' } = {}) {
    this.title = title;
    this.description = description;
    this.bodyClass = bodyClass;
    this.extraHeaderText = extraHeaderText;
    this.extraFooterText = extraFooterText;
  }

  generateHtmlHeader() {
    const e = WebApp.htmlEncode;
    const user = AppSession.loginUser;
    const authNav = user
      ? `<span class='nav-user'>Signed in as <strong>${e(user.username)}</strong></span> <a href='/login'>Account</a>`
      : `<a href='/login'>Sign in</a>`;

    return `<!DOCTYPE html>
<html lang='en'>
<head>
  <meta charset='utf-8' />
  <meta name='viewport' content='width=device-width, initial-scale=1' />
  <title>${e(this.title)} - nodejshttp Demo</title>
  <meta name='description' content='${WebApp.htmlAttributeEncode(this.description)}' />
  ${StaticAsset.css('/css/site.css')}
  ${this.extraHeaderText}
</head>
<body class='${WebApp.htmlAttributeEncode(this.bodyClass)}'>
  <header class='site-header'>
    <nav class='site-nav' aria-label='Main navigation'>
      <a class='brand' href='/'>nodejshttp</a>
      <a href='/books'>Books</a>
      <a href='/u/alice'>Alice</a>
      <a href='/print/books'>Print View</a>
      <span class='spacer'></span>
      ${authNav}
    </nav>
  </header>
  <main class='container'>`;
  }

  generateHtmlFooter() {
    return `
  </main>
  <footer class='site-footer'>
    <small>Pageless Web Architecture Reference Demo on nodejshttp</small>
  </footer>
  ${StaticAsset.script('/js/site.js')}
  ${this.extraFooterText}
</body>
</html>`;
  }
}

module.exports = { PageTemplate };
