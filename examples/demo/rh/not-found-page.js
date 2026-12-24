'use strict';

const { PageTemplate } = require('../engine/page-template');
const { ApiHelper } = require('../engine/api-helper');

function handleRequest() {
  const pt = new PageTemplate({
    title: '404 Not Found',
    description: 'Page not found',
    bodyClass: 'page-404',
  });

  const html = pt.generateHtmlHeader() + `
    <section class='card'>
      <h1>404 Not Found</h1>
      <p>The requested resource could not be found.</p>
      <p><a href='/'>Return home</a></p>
    </section>` + pt.generateHtmlFooter();

  ApiHelper.writeHtml(html, 404, false);
}

module.exports = { handleRequest };
