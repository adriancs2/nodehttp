'use strict';

document.addEventListener('DOMContentLoaded', () => {
  const listEl = document.getElementById('div-my-books');
  if (!listEl) return;

  async function refreshHtml() {
    const fd = new FormData();
    fd.append('action', 'get-books-html');
    listEl.innerHTML = await apiPostText('/bookapi', fd);
  }

  // Delegated edit/delete buttons
  listEl.addEventListener('click', async (ev) => {
    const card = ev.target.closest('.card-book');
    if (!card) return;
    if (ev.target.classList.contains('btn-edit')) {
      document.getElementById('book-id').value = card.dataset.id;
      document.getElementById('book-title').value = card.dataset.title;
      document.getElementById('book-author').value = card.dataset.author;
      document.getElementById('book-stock').value = card.dataset.stock;
    } else if (ev.target.classList.contains('btn-delete')) {
      const fd = new FormData();
      fd.append('action', 'delete-book');
      fd.append('id', card.dataset.id);
      const data = await apiPost('/bookapi', fd);
      if (data.success) await refreshHtml();
      else alert(data.message);
    }
  });

  document.getElementById('btn-refresh-html').addEventListener('click', refreshHtml);

  document.getElementById('btn-save-book').addEventListener('click', async () => {
    const fd = new FormData();
    fd.append('action', 'save-book');
    fd.append('id', document.getElementById('book-id').value);
    fd.append('title', document.getElementById('book-title').value);
    fd.append('author', document.getElementById('book-author').value);
    fd.append('stock', document.getElementById('book-stock').value);
    const data = await apiPost('/bookapi', fd);
    if (data.success) {
      document.getElementById('book-id').value = '0';
      document.getElementById('book-title').value = '';
      await refreshHtml();
    } else {
      alert(data.message);
    }
  });

  document.getElementById('btn-reset-form').addEventListener('click', () => {
    document.getElementById('book-id').value = '0';
    document.getElementById('book-title').value = '';
    document.getElementById('book-author').value = '';
    document.getElementById('book-stock').value = '5';
  });

  document.getElementById('btn-upload-cover').addEventListener('click', async () => {
    const fileInput = document.getElementById('upload-file');
    const statusEl = document.getElementById('upload-status');
    const fd = new FormData();
    fd.append('action', 'upload-cover');
    fd.append('id', document.getElementById('upload-book-id').value);
    if (fileInput.files[0]) fd.append('file', fileInput.files[0]);
    const data = await apiPost('/bookapi', fd);
    statusEl.textContent = data.message;
    if (data.success) await refreshHtml();
  });

  document.getElementById('btn-start-export').addEventListener('click', async () => {
    const statusEl = document.getElementById('export-status');
    const fd = new FormData();
    fd.append('action', 'start-export');
    const start = await apiPost('/bookapi', fd);
    if (!start.success) { statusEl.textContent = start.message; return; }
    const taskId = start.data.id;
    statusEl.textContent = 'Running...';
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const poll = new FormData();
      poll.append('action', 'task-status');
      poll.append('taskId', taskId);
      const res = await apiPost('/bookapi', poll);
      if (!res.success) { statusEl.textContent = res.message; return; }
      statusEl.textContent = `${res.data.status} (${res.data.progress}%)`;
      if (res.data.status === 'done') {
        statusEl.textContent = res.data.result;
        return;
      }
    }
  });

  const mount = document.getElementById('book-picker-mount');
  if (mount && window.BookPicker) {
    new window.BookPicker(mount, {
      items: window.DEMO_BOOKS || [],
      onSelect(book) {
        document.getElementById('book-id').value = book.id;
        document.getElementById('book-title').value = book.title;
        document.getElementById('book-author').value = book.author;
        document.getElementById('book-stock').value = book.stock;
      },
    });
  }
});
