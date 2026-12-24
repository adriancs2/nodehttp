'use strict';

const fs = require('node:fs');
const { WebApp } = require('../../../src');

const StaticAsset = {
  version(urlPath) {
    const phys = WebApp.mapPath(urlPath);
    try {
      const d = new Date(fs.statSync(phys).mtimeMs);
      return d.toISOString().replace(/\D/g, '').slice(0, 14);
    } catch {
      return '0';
    }
  },
  script(urlPath) {
    return `<script src='${urlPath}?v=${StaticAsset.version(urlPath)}'></script>`;
  },
  css(urlPath) {
    return `<link rel='stylesheet' href='${urlPath}?v=${StaticAsset.version(urlPath)}' />`;
  },
  component(name) {
    return StaticAsset.css(`/css/components/${name}.css`) + '\n  ' + StaticAsset.script(`/js/components/${name}.js`);
  },
};

module.exports = { StaticAsset };
