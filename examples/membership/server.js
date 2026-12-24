'use strict';
// Runs the membership site on http://localhost:8080 (users saved to data/users.json).
// Run: node examples/membership/server.js

const path = require('node:path');
const { WebApp } = require('../../src');
const { createApp } = require('./app');

const app = createApp({ dataFile: path.join(__dirname, 'data', 'users.json') });

WebApp.run(8080, app).catch((ex) => {
  console.error(ex);
  process.exit(1);
});
