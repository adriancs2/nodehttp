'use strict';

const { WebApp } = require('../../../src');
const { PageTemplate } = require('../engine/page-template');
const { StaticAsset } = require('../engine/static-asset');
const { ApiHelper } = require('../engine/api-helper');
const { AppSession } = require('../engine/app-session');
const BookRepo = require('../engine/repos/book-repo');

function renderBookCards(list) {
  if (list.length === 0) return `<p class='muted'>No books yet.</p>`;
  const parts = [];
  for (const book of list) {
    const title  = WebApp.htmlEncode(book.title);
    const author = WebApp.htmlEncode(book.author);
    const status = book.stock === 0 ? 'Sold out'
                 : book.stock < 5   ? 'Low stock'
                 : 'In stock';
    const cover  = book.cover_file ? `<span class='badge'>Cover uploaded</span>` : '';

    parts.push(`
<div class='card-book' data-id='${book.id}' data-title='${WebApp.htmlAttributeEncode(book.title)}' data-author='${WebApp.htmlAttributeEncode(book.author)}' data-stock='${book.stock}'>
  <div class='book-main'>
    <strong><a href='/book/${book.id}'>${title}</a></strong> ${cover}<br>
    <span class='muted'>Author: ${author} | Status: ${status} (${book.stock})</span>
  </div>
  <div class='book-actions'>
    <button type='button' class='btn-edit'>Edit</button>
    <button type='button' class='btn-delete'>Delete</button>
  </div>
</div>`);
  }
  return parts.join('');
}

function handleRequest() {
  const user = AppSession.loginUser;
  const list = user ? BookRepo.listByUser(user.id) : BookRepo.listAll();
  const pt = new PageTemplate({
    title: 'Books',
    description: 'Interactive Books page proving two-route, data island, and component patterns',
    bodyClass: 'page-books',
    extraHeaderText: `${StaticAsset.css('/css/books.css')}\n  ${StaticAsset.css('/css/components/book-picker.css')}`,
    extraFooterText: `${StaticAsset.script('/js/components/book-picker.js')}\n  ${StaticAsset.script('/js/books.js')}`,
  });

  const dataIsland = `<script>
  window.DEMO_BOOKS = ${ApiHelper.jsonForScript(list)};
  window.DEMO_LOGGED_IN = ${user ? 'true' : 'false'};
</script>`;

  const authHint = user
    ? `<p class='muted'>Showing books owned by <strong>${WebApp.htmlEncode(user.username)}</strong>. You can add, edit, delete, upload a cover, or run a background export.</p>`
    : `<p class='notice'>Viewing all public books. <a href='/login'>Sign in as alice or bob</a> to test mutating actions (<code>Guard.mutating()</code>).</p>`;

  const html = pt.generateHtmlHeader() + `
    ${dataIsland}
    <section class='card'>
      <h1>Books</h1>
      ${authHint}
      <div id='div-my-books'>${renderBookCards(list)}</div>
      <div class='toolbar'>
        <button type='button' id='btn-refresh-html'>Refresh HTML Fragment</button>
        <button type='button' id='btn-start-export'>Run Background Export</button>
        <span id='export-status' class='muted'></span>
      </div>
    </section>

    <section class='card'>
      <h2>Add / Edit Book</h2>
      <form id='book-form'>
        <input type='hidden' id='book-id' value='0' />
        <label>Title <input type='text' id='book-title' required /></label>
        <label>Author <input type='text' id='book-author' /></label>
        <label>Stock <input type='number' id='book-stock' value='5' min='0' /></label>
        <div class='form-actions'>
          <button type='button' id='btn-save-book'>Save Book</button>
          <button type='button' id='btn-reset-form'>Reset</button>
        </div>
      </form>
    </section>

    <section class='card'>
      <h2>Upload Cover (Safe File Upload to app_data/uploads)</h2>
      <form id='upload-form'>
        <label>Book ID <input type='number' id='upload-book-id' value='${list[0] ? list[0].id : 1}' min='1' /></label>
        <label>File (.png, .jpg, .pdf) <input type='file' id='upload-file' /></label>
        <button type='button' id='btn-upload-cover'>Upload Cover</button>
        <span id='upload-status' class='muted'></span>
      </form>
    </section>

    <section class='card'>
      <h2>Reusable Component (BookPicker)</h2>
      <div id='book-picker-mount'></div>
    </section>` + pt.generateHtmlFooter();

  ApiHelper.writeHtml(html, 200, false);
}

module.exports = { handleRequest, renderBookCards };
