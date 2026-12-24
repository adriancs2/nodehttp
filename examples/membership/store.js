'use strict';
// User storage: a JSON file (or memory only when no file is given) and scrypt password hashes.
// Only Node's crypto module is used, so there are no dependencies.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const expected = Buffer.from(parts[2], 'hex');
  const actual = await scrypt(password, Buffer.from(parts[1], 'hex'), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

class UserStore {
  constructor(file = null) {
    this.file = file;
    this.users = [];
    if (file && fs.existsSync(file)) this.users = JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  _save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.users, null, 2));
    fs.renameSync(tmp, this.file); // replace in one step so a crash cannot leave a half-written file
  }

  findByName(username) {
    const name = String(username).toLowerCase();
    return this.users.find((u) => u.username === name) || null;
  }

  findById(id) {
    return this.users.find((u) => u.id === id) || null;
  }

  /** Newest members last; sorted by join date. */
  list() {
    return this.users.slice().sort((a, b) => a.joined.localeCompare(b.joined));
  }

  /** Creates a user. Throws Error('taken') if the username is in use. */
  async create(username, password, displayName) {
    const name = username.toLowerCase();
    if (this.findByName(name)) throw new Error('taken');
    const user = {
      id: crypto.randomUUID(),
      username: name,
      displayName,
      bio: '',
      passwordHash: await hashPassword(password),
      joined: new Date().toISOString(),
    };
    if (this.findByName(name)) throw new Error('taken'); // a concurrent create may have won
    this.users.push(user);
    this._save();
    return user;
  }

  update(id, fields) {
    const user = this.findById(id);
    if (!user) throw new Error('no such user');
    Object.assign(user, fields);
    this._save();
    return user;
  }
}

module.exports = { UserStore, hashPassword, verifyPassword };
