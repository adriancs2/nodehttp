'use strict';

const { HttpException } = require('../../../src');
const { AppSession } = require('./app-session');

class GuardError extends HttpException {
  constructor(message, statusCode) {
    super(statusCode, message);
  }
}

const Guard = {
  loggedIn() {
    if (!AppSession.isLoggedIn) throw new GuardError('Not signed in', 401);
  },
  mutating() {
    Guard.loggedIn();
  },
};

module.exports = { Guard, GuardError };
