'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebApp, Request } = require('../../../src');
const { ApiHelper } = require('../engine/api-helper');
const { Guard, GuardError } = require('../engine/guard');
const { AppSession } = require('../engine/app-session');
const { TaskTracker } = require('../engine/task-tracker');
const BookRepo = require('../engine/repos/book-repo');
const { renderBookCards } = require('./book-page');

async function handleRequest() {
  const action = String(Request.form.get('action') ?? Request.queryString.get('action') ?? '').toLowerCase().trim();
  try {
    switch (action) {
      case 'get-books-json': return getBooksJson();
      case 'get-books-html': return getBooksHtml();
      case 'save-book':      Guard.mutating(); return saveBook();
      case 'delete-book':    Guard.mutating(); return deleteBook();
      case 'upload-cover':   Guard.mutating(); return uploadCover();
      case 'start-export':   Guard.mutating(); return startExport();
      case 'task-status':    Guard.loggedIn(); return taskStatus();
      default:               return ApiHelper.writeError(`Unknown action: ${action}`, 400);
    }
  } catch (ex) {
    if (ex instanceof GuardError) return ApiHelper.writeError(ex.message, ex.httpCode);
    console.error(ex);
    return ApiHelper.writeError('An error occurred', 500);
  }
}

function getBooksJson() {
  const user = AppSession.loginUser;
  const items = user ? BookRepo.listByUser(user.id) : BookRepo.listAll();
  ApiHelper.writeJson({ success: true, message: 'OK', items });
}

function getBooksHtml() {
  const user = AppSession.loginUser;
  const list = user ? BookRepo.listByUser(user.id) : BookRepo.listAll();
  ApiHelper.writeHtml(renderBookCards(list), 200, false);
}

function saveBook() {
  const id = parseInt(Request.form.get('id') || '0', 10) || 0;
  const title = String(Request.form.get('title') ?? '').trim();
  const author = String(Request.form.get('author') ?? 'Unknown').trim();
  const stock = parseInt(Request.form.get('stock') || '0', 10) || 0;
  if (!title) return ApiHelper.writeError('Title is required', 400);

  const userId = AppSession.loginUser.id;
  if (id > 0 && !BookRepo.isOwnedBy(id, userId)) {
    return ApiHelper.writeError('Not found', 404);
  }

  if (id <= 0) {
    const created = BookRepo.insert(userId, title, author, stock);
    return ApiHelper.writeSuccess('Book added', created);
  }
  const updated = BookRepo.update(id, title, author, stock);
  return ApiHelper.writeSuccess('Book updated', updated);
}

function deleteBook() {
  const id = parseInt(Request.form.get('id') || '0', 10) || 0;
  const userId = AppSession.loginUser.id;
  if (id <= 0 || !BookRepo.isOwnedBy(id, userId)) {
    return ApiHelper.writeError('Not found', 404);
  }
  BookRepo.remove(id);
  return ApiHelper.writeSuccess('Book deleted');
}

function uploadCover() {
  const id = parseInt(Request.form.get('id') || '0', 10) || 0;
  const userId = AppSession.loginUser.id;
  if (id <= 0 || !BookRepo.isOwnedBy(id, userId)) {
    return ApiHelper.writeError('Not found', 404);
  }
  const upload = Request.files.get('file');
  if (!upload || upload.contentLength === 0) {
    return ApiHelper.writeError('No file uploaded', 400);
  }
  const ext = path.extname(upload.fileName).toLowerCase();
  if (ext !== '.png' && ext !== '.jpg' && ext !== '.pdf') {
    return ApiHelper.writeError('File type not allowed', 400);
  }

  const destDir = WebApp.mapPath('~/app_data/uploads');
  fs.mkdirSync(destDir, { recursive: true });
  const storedName = crypto.randomUUID() + ext;
  upload.saveAs(path.join(destDir, storedName));
  BookRepo.setCover(id, storedName);
  return ApiHelper.writeSuccess('Cover uploaded', { storedName });
}

function startExport() {
  const userId = AppSession.loginUser.id;
  const count = BookRepo.listByUser(userId).length;
  const task = TaskTracker.startExport(userId, count);
  return ApiHelper.writeSuccess('Export started', task);
}

function taskStatus() {
  const taskId = String(Request.form.get('taskId') ?? Request.queryString.get('taskId') ?? '').trim();
  const task = TaskTracker.getForUser(taskId, AppSession.loginUser.id);
  if (!task) return ApiHelper.writeError('Task not found', 404);
  return ApiHelper.writeSuccess('OK', task);
}

module.exports = { handleRequest };
