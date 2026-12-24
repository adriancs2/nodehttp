'use strict';

async function apiPost(url, formData) {
  const res = await fetch(url, { method: 'POST', body: formData });
  if (!res.ok && res.status !== 400 && res.status !== 401 && res.status !== 404) {
    throw new Error('Server error ' + res.status);
  }
  return await res.json();
}

async function apiPostText(url, formData) {
  const res = await fetch(url, { method: 'POST', body: formData });
  if (!res.ok && res.status !== 400) throw new Error('Server error ' + res.status);
  return await res.text();
}

document.addEventListener('DOMContentLoaded', () => {
  const btnLogin = document.getElementById('btn-login');
  if (btnLogin) {
    btnLogin.addEventListener('click', async () => {
      const fd = new FormData();
      fd.append('action', 'login');
      fd.append('username', document.getElementById('login-username').value);
      fd.append('remember', document.getElementById('login-remember').checked ? '1' : '0');
      const data = await apiPost('/authapi', fd);
      if (data.success) location.href = '/books';
      else document.getElementById('login-status').textContent = data.message;
    });
  }

  const btnLogout = document.getElementById('btn-logout');
  if (btnLogout) {
    btnLogout.addEventListener('click', async () => {
      const fd = new FormData();
      fd.append('action', 'logout');
      await apiPost('/authapi', fd);
      location.href = '/login';
    });
  }
});
