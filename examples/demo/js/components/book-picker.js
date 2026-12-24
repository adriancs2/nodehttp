'use strict';

(function () {
  function BookPicker(mountEl, options) {
    this.mountEl = mountEl;
    this.items = (options && options.items) || [];
    this.onSelect = (options && options.onSelect) || function () {};
    this._onClick = this._handleClick.bind(this);
    this.render();
    this.mountEl.addEventListener('click', this._onClick);
  }

  BookPicker.prototype.render = function () {
    const wrap = document.createElement('div');
    wrap.className = 'bookpicker-list';
    for (const item of this.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bookpicker-item';
      btn.dataset.id = String(item.id);
      btn.textContent = item.title;
      wrap.appendChild(btn);
    }
    this.mountEl.innerHTML = '';
    this.mountEl.appendChild(wrap);
  };

  BookPicker.prototype._handleClick = function (ev) {
    const btn = ev.target.closest('.bookpicker-item');
    if (!btn || !this.mountEl.contains(btn)) return;
    for (const el of this.mountEl.querySelectorAll('.bookpicker-item')) {
      el.classList.toggle('is-selected', el === btn);
    }
    const id = Number(btn.dataset.id);
    const found = this.items.find((x) => x.id === id);
    if (found) this.onSelect(found);
  };

  BookPicker.prototype.destroy = function () {
    this.mountEl.removeEventListener('click', this._onClick);
    this.mountEl.innerHTML = '';
  };

  window.BookPicker = BookPicker;
})();
