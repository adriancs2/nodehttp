'use strict';
// App-wide behaviour. Guard every lookup so pages without the element still work.
document.addEventListener('DOMContentLoaded', function () {
  var nav = document.querySelector('nav');
  if (!nav) return;
  nav.setAttribute('data-ready', 'true');
});
