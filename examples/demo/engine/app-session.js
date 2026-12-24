'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebApp, Request, Response, HttpContext, HttpCookie, SameSite } = require('../../../src');
const BookRepo = require('./repos/book-repo');

const SESSION_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const ramSessions = new Map(); // ssid -> { user, createdAt }

function sessionsFile() {
  return path.join(WebApp.mapPath('~/app_data'), 'login_sessions.json');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function readPersistentSessions() {
  const file = sessionsFile();
  if (!fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

function writePersistentSessions(list) {
  const file = sessionsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, file);
}

function setCookie(name, value, expires = null) {
  const c = new HttpCookie(name, value);
  c.httpOnly = true;
  c.secure = Request.isSecureConnection;
  c.sameSite = SameSite.Lax;
  if (expires) c.expires = expires;
  Response.setCookie(c);
}

const AppSession = {
  current() {
    const ctx = HttpContext.current;
    if (ctx && ctx.items.has('session')) return ctx.items.get('session');
    const ssid = Request.cookies.get('ssid');
    return ssid ? ramSessions.get(ssid.value) ?? null : null;
  },

  get isLoggedIn() {
    const s = AppSession.current();
    return !!(s && s.user);
  },

  get loginUser() {
    const s = AppSession.current();
    return s ? s.user : null;
  },

  /** Rehydrates RAM session from persistent lsid cookie if RAM was cleared. */
  async tryRestoreFromCookie() {
    if (AppSession.isLoggedIn) return true;
    const lsidCookie = Request.cookies.get('lsid');
    if (!lsidCookie || !lsidCookie.value) return false;

    const tokenHash = sha256(lsidCookie.value);
    const now = Date.now();
    const list = readPersistentSessions().filter((r) => r.expiresAt > now);
    const rec = list.find((r) => r.tokenHash === tokenHash);
    if (!rec) return false;

    const user = BookRepo.findUserById(rec.userId);
    if (!user) return false;

    const ssid = crypto.randomBytes(16).toString('hex');
    const sessionObj = { user, createdAt: now };
    ramSessions.set(ssid, sessionObj);
    const ctx = HttpContext.current;
    if (ctx) ctx.items.set('session', sessionObj);
    setCookie('ssid', ssid);

    // Roll expiry forward when remaining lifetime < 1/12 of window
    if (rec.expiresAt - now < SESSION_WINDOW_MS / 12) {
      rec.expiresAt = now + SESSION_WINDOW_MS;
      writePersistentSessions(list);
      setCookie('lsid', lsidCookie.value, new Date(rec.expiresAt));
    }
    return true;
  },

  login(user, remember = false) {
    const ssid = crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    ramSessions.set(ssid, { user, createdAt: now });
    setCookie('ssid', ssid);

    if (remember) {
      const lsid = crypto.randomBytes(24).toString('hex');
      const expiresAt = now + SESSION_WINDOW_MS;
      const list = readPersistentSessions().filter((r) => r.expiresAt > now);
      list.push({ tokenHash: sha256(lsid), userId: user.id, expiresAt });
      writePersistentSessions(list);
      setCookie('lsid', lsid, new Date(expiresAt));
    }
  },

  logout() {
    const ssid = Request.cookies.get('ssid');
    if (ssid) ramSessions.delete(ssid.value);
    setCookie('ssid', '', new Date(0));

    const lsid = Request.cookies.get('lsid');
    if (lsid && lsid.value) {
      const tokenHash = sha256(lsid.value);
      const list = readPersistentSessions().filter((r) => r.tokenHash !== tokenHash);
      writePersistentSessions(list);
    }
    setCookie('lsid', '', new Date(0));
  },

  /** Helper for tests to simulate a process restart (clears RAM, keeps lsid store). */
  _clearRamForTest() {
    ramSessions.clear();
  },
};

module.exports = { AppSession };
