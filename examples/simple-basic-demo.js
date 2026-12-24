'use strict';
// Port of cshttp tests/simple-basic-demo/Program.cs.
// Run: node examples/simple-basic-demo.js  then open http://localhost:8080/

const { WebApp, Request, Response } = require('../src');

function onRequest() {
  const path = Request.path.toLowerCase();
  switch (path) {
    case '/':
    case '/home':
      return handleHome();
    case '/about':
      return handleAbout();
    case '/contact':
      return handleContact();
    default:
      return handleNotFound();
  }
}

const nav = `<a href="/">Home</a>
      <a href="/about">About</a>
      <a href="/contact">Contact</a>`;

function page(title, heading) {
  return `<!DOCTYPE html>
<html>
  <head>
    <title>${title}</title>
  </head>
  <body>
    <h1>${heading}</h1>
    ${nav}
  </body>
</html>
`;
}

function handleHome() {
  Response.write(page('hello', 'Welcome Home'));
}

function handleAbout() {
  Response.write(page('hello', 'About Us'));
}

function handleContact() {
  Response.write(page('Contact', 'Contact'));
}

function handleNotFound() {
  Response.statusCode = 404;
  Response.write(page('404 Not Found', '404 Not Found'));
}

WebApp.run(8080, onRequest).catch((ex) => {
  console.error(ex);
  process.exit(1);
});
