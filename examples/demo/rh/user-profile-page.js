'use strict';

const { WebApp } = require('../../../src');
const { PageTemplate } = require('../engine/page-template');
const { ApiHelper } = require('../engine/api-helper');
const BookRepo = require('../engine/repos/book-repo');
const NotFoundPage = require('./not-found-page');

function handleRequest(username) {
  const user = BookRepo.findUserByName(username);
  if (!user) return NotFoundPage.handleRequest();

  const e = WebApp.htmlEncode;
  const books = BookRepo.listByUser(user.id);
  const items = books.map((b) => `<li><a href='/book/${b.id}'>${e(b.title)}</a></li>`).join('');

  const pt = new PageTemplate({
    title: user.display_name,
    description: `Profile of ${user.display_name}`,
    bodyClass: 'page-user',
  });

  const html = pt.generateHtmlHeader() + `
    <section class='card'>
      <h1>${e(user.display_name)} (@${e(user.username)})</h1>
      <p>${e(user.bio)}</p>
      <h2>Books (${books.length})</h2>
      <ul>${items || '<li>No books</li>'}</ul>
    </section>` + pt.generateHtmlFooter();

  ApiHelper.sendPublicHtml(html);
}

module.exports = { handleRequest };
