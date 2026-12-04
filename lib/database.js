const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const session = require('express-session');
const { decrypt } = require('./credentials');

function openDatabase(dataDir) {
  const memory = dataDir === ':memory:';
  if (!memory) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(memory ? ':memory:' : path.join(dataDir, 'admin.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS admin (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      email TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      totp_secret TEXT,
      last_totp_step INTEGER NOT NULL DEFAULT -1
    );
    CREATE TABLE IF NOT EXISTS recovery_codes (
      hash TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
  `);
  return db;
}

function openAppDatabase(config) {
  if (config.authStorage !== 'environment') return openDatabase(config.dataDir);
  let secret;
  try {
    secret = decrypt(config.environmentAdmin.totpSecret, config.encryptionKey);
  } catch {
    throw new Error('ADMIN_TOTP_SECRET cannot be decrypted. Import the matching ENCRYPTION_KEY from your private setup.');
  }
  if (!/^[A-Z2-7]{32}$/.test(secret)) {
    throw new Error('ADMIN_TOTP_SECRET is not a valid Authenticator setup secret.');
  }
  const db = openDatabase(':memory:');
  db.prepare('INSERT INTO admin (id, email, password_hash, totp_secret) VALUES (1, ?, ?, ?)')
    .run(config.environmentAdmin.email, config.environmentAdmin.passwordHash, config.environmentAdmin.totpSecret);
  return db;
}

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }

  get(sid, callback) {
    try {
      const row = this.db.prepare('SELECT data FROM sessions WHERE sid = ? AND expires > ?')
        .get(sid, Date.now());
      callback(null, row ? JSON.parse(row.data) : null);
    } catch (error) {
      callback(error);
    }
  }

  set(sid, value, callback = () => {}) {
    try {
      this.db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
      this.db.prepare('INSERT OR REPLACE INTO sessions (sid, data, expires) VALUES (?, ?, ?)')
        .run(sid, JSON.stringify(value), new Date(value.cookie.expires).getTime());
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  touch(sid, value, callback = () => {}) {
    try {
      this.db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?')
        .run(new Date(value.cookie.expires).getTime(), sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      this.db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }
}

module.exports = { openDatabase, openAppDatabase, SQLiteSessionStore };
