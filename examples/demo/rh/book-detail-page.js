'use strict';

const { WebApp } = require('../../../src');
const { PageTemplate } = require('../engine/page-template');
const { ApiHelper } = require('../engine/api-helper');
const BookRepo = require('../engine/repos/book-repo');
const NotFoundPage = require('./not-found-page');

function handleRequest(idSegment) {
  const id = parseInt(idSegment, 10);
  const book = Number.isInteger(id) ? BookRepo.findById(id) : null;
  if (!book) return NotFoundPage.handleRequest();

  const owner = BookRepo.findUserById(book.user_id);
  const e = WebApp.htmlEncode;
  const pt = new PageTemplate({
    title: book.title,
    description: `Book detail for ${book.title}`,
    bodyClass: 'page-book-detail',
  });

  const html = pt.generateHtmlHeader() + `
    <section class='card'>
      <h1>${e(book.title)}</h1>
      <p><strong>Author:</strong> ${e(book.author)}</p>
      <p><strong>Stock:</strong> ${book.stock}</p>
      <p><strong>Owner:</strong> ${owner ? `<a href='/u/${WebApp.urlEncode(owner.username)}'>${e(owner.display_name)}</a>` : 'Unknown'}</p>
      <p><a href='/books'>&larr; Back to Books</a></p>
    </section>` + pt.generateHtmlFooter();

  ApiHelper.sendPublicHtml(html);
}

module.exports = { handleRequest };
