'use strict';
// HTTP-free repository for users and books. No dependency on nodejshttp Request/Response.

const USERS = [
  { id: 1, username: 'alice', display_name: 'Alice Chen', bio: 'Systems engineer & book collector.' },
  { id: 2, username: 'bob', display_name: 'Bob Tan', bio: 'Minimalist web developer.' },
];

let nextBookId = 4;
let books = [
  { id: 1, user_id: 1, title: 'Pageless Web Architecture', author: 'A. Designer', stock: 12, cover_file: null },
  { id: 2, user_id: 1, title: 'HTTP/1.1 Wire Internals', author: 'B. Network', stock: 3, cover_file: null },
  { id: 3, user_id: 2, title: 'Zero-Dependency Node.js', author: 'C. Runtime', stock: 0, cover_file: null },
];

const BookRepo = {
  findUserByName(username) {
    const u = String(username || '').trim().toLowerCase();
    return USERS.find((x) => x.username === u) || null;
  },

  findUserById(id) {
    return USERS.find((x) => x.id === Number(id)) || null;
  },

  listAll() {
    return books.map((b) => ({ ...b }));
  },

  listByUser(userId) {
    return books.filter((b) => b.user_id === Number(userId)).map((b) => ({ ...b }));
  },

  findById(id) {
    const b = books.find((x) => x.id === Number(id));
    return b ? { ...b } : null;
  },

  isOwnedBy(id, userId) {
    const b = books.find((x) => x.id === Number(id));
    return !!(b && b.user_id === Number(userId));
  },

  insert(userId, title, author = 'Unknown', stock = 1) {
    const book = {
      id: nextBookId++,
      user_id: Number(userId),
      title: String(title).trim(),
      author: String(author || 'Unknown').trim(),
      stock: Math.max(0, parseInt(stock, 10) || 0),
      cover_file: null,
    };
    books.push(book);
    return { ...book };
  },

  update(id, title, author, stock) {
    const b = books.find((x) => x.id === Number(id));
    if (!b) return null;
    b.title = String(title).trim();
    if (author !== undefined) b.author = String(author || 'Unknown').trim();
    if (stock !== undefined) b.stock = Math.max(0, parseInt(stock, 10) || 0);
    return { ...b };
  },

  setCover(id, storedName) {
    const b = books.find((x) => x.id === Number(id));
    if (!b) return null;
    b.cover_file = storedName;
    return { ...b };
  },

  remove(id) {
    const idx = books.findIndex((x) => x.id === Number(id));
    if (idx < 0) return false;
    books.splice(idx, 1);
    return true;
  },
};

module.exports = BookRepo;
