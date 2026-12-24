'use strict';

const { Request } = require('../../../src');
const { ApiHelper } = require('../engine/api-helper');
const { AppSession } = require('../engine/app-session');
const { Guard, GuardError } = require('../engine/guard');
const BookRepo = require('../engine/repos/book-repo');

function handleRequest() {
  const action = String(Request.form.get('action') ?? Request.queryString.get('action') ?? '').toLowerCase().trim();
  try {
    switch (action) {
      case 'whoami':
        if (!AppSession.isLoggedIn) return ApiHelper.writeError('Not signed in', 401);
        return ApiHelper.writeSuccess('OK', AppSession.loginUser);
      case 'login': {
        const username = String(Request.form.get('username') ?? '').trim().toLowerCase();
        const remember = Request.form.get('remember') === '1' || Request.form.get('remember') === 'true';
        const user = BookRepo.findUserByName(username);
        if (!user) return ApiHelper.writeError('Unknown user (try alice or bob)', 400);
        AppSession.login(user, remember);
        return ApiHelper.writeSuccess('Signed in', user);
      }
      case 'logout':
        Guard.mutating();
        AppSession.logout();
        return ApiHelper.writeSuccess('Signed out');
      default:
        return ApiHelper.writeError(`Unknown action: ${action}`, 400);
    }
  } catch (ex) {
    if (ex instanceof GuardError) return ApiHelper.writeError(ex.message, ex.httpCode);
    throw ex;
  }
}

module.exports = { handleRequest };
