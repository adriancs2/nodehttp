'use strict';
// Print-Document Exception: self-contained inline <style>, zero JavaScript.

const { WebApp } = require('../../../src');
const { ApiHelper } = require('../engine/api-helper');
const BookRepo = require('../engine/repos/book-repo');

function handleRequest() {
  const e = WebApp.htmlEncode;
  const rows = BookRepo.listAll().map((b) => `
    <tr>
      <td>${b.id}</td>
      <td>${e(b.title)}</td>
      <td>${e(b.author)}</td>
      <td>${b.stock}</td>
    </tr>`).join('');

  const html = `<!DOCTYPE html>
<html lang='en'>
<head>
  <meta charset='utf-8' />
  <title>Printable Book Catalog</title>
  <style>
    body { font-family: Georgia, serif; margin: 2rem; color: #111; }
    h1 { margin-bottom: 0.5rem; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
    th, td { border: 1px solid #333; padding: 0.5rem 0.75rem; text-align: left; }
    th { background: #f2f2f2; }
  </style>
</head>
<body>
  <h1>Book Catalog (Print View)</h1>
  <p>Static server-rendered document with inline CSS and zero JavaScript.</p>
  <table>
    <thead><tr><th>ID</th><th>Title</th><th>Author</th><th>Stock</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;

  ApiHelper.writeHtml(html, 200, false);
}

module.exports = { handleRequest };
