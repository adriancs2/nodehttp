'use strict';

const { PageTemplate } = require('../engine/page-template');
const { ApiHelper } = require('../engine/api-helper');

function handleRequest() {
  const pt = new PageTemplate({
    title: 'Home',
    description: 'Pageless Web Architecture Reference Demo for nodejshttp',
    bodyClass: 'page-home',
  });

  const html = pt.generateHtmlHeader() + `
    <section class='card'>
      <h1>nodejshttp Web Architecture Demo</h1>
      <p>This live demo implements and verifies every pattern in <code>Web-Architecture-Reference-for-nodejshttp.md</code>:</p>
      <ul>
        <li><a href='/books'><strong>Books (/books &amp; /bookapi)</strong></a>: Two-route pattern, data islands, external JS/CSS, reusable <code>BookPicker</code> component, <code>apiPost</code> &amp; <code>apiPostText</code> HTML fragments, file upload to <code>app_data/uploads</code>, and <code>WebApp.backgroundWork</code> task polling.</li>
        <li><a href='/login'><strong>Session (/login &amp; /authapi)</strong></a>: <code>ssid</code> RAM session + <code>lsid</code> persistent cookie rehydration.</li>
        <li><a href='/u/alice'><strong>Prefix Route (/u/alice)</strong></a> &amp; <a href='/book/1'><strong>Book Detail (/book/1)</strong></a>: Parameterized URLs without query strings.</li>
        <li><a href='/print/books'><strong>Print Document (/print/books)</strong></a>: Self-contained inline <code>&lt;style&gt;</code>, zero JavaScript.</li>
        <li><strong>Cache-Control &amp; ETag</strong>: This page sends <code>Cache-Control: no-cache</code> + <code>ETag</code> (returns <code>304 Not Modified</code> on revalidation).</li>
        <li><strong>Private Folder Guard</strong>: Requests to <code>/app_data/...</code>, <code>/engine/...</code>, or <code>/rh/...</code> return <code>404</code>.</li>
      </ul>
    </section>` + pt.generateHtmlFooter();

  ApiHelper.sendPublicHtml(html);
}

module.exports = { handleRequest };
