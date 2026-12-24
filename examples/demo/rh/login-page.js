'use strict';

const { WebApp } = require('../../../src');
const { PageTemplate } = require('../engine/page-template');
const { ApiHelper } = require('../engine/api-helper');
const { AppSession } = require('../engine/app-session');

function handleRequest() {
  const user = AppSession.loginUser;
  const e = WebApp.htmlEncode;
  const pt = new PageTemplate({
    title: 'Account',
    description: 'Sign in to test ssid/lsid sessions and Guard.mutating()',
    bodyClass: 'page-login',
  });

  const body = user
    ? `
    <section class='card'>
      <h1>Signed in as ${e(user.display_name)}</h1>
      <p>Username: <code>${e(user.username)}</code></p>
      <button type='button' id='btn-logout'>Sign out</button>
    </section>`
    : `
    <section class='card'>
      <h1>Sign in</h1>
      <p>Pick a demo account (<code>alice</code> or <code>bob</code>):</p>
      <form id='login-form'>
        <label>Username <input type='text' id='login-username' value='alice' required /></label>
        <label><input type='checkbox' id='login-remember' checked /> Remember me (issue persistent <code>lsid</code> cookie)</label>
        <button type='button' id='btn-login'>Sign in</button>
        <span id='login-status' class='muted'></span>
      </form>
    </section>`;

  ApiHelper.writeHtml(pt.generateHtmlHeader() + body + pt.generateHtmlFooter(), 200, false);
}

module.exports = { handleRequest };
