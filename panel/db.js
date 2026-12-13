// Panel database: accounts, sessions, bots (data/panel.db)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const cfg = require('./config');
const { newBotId } = require('./util');
const neon = require('./neon');

fs.mkdirSync(path.join(cfg.DATA_DIR, 'bots'), { recursive: true });
const db = new Database(path.join(cfg.DATA_DIR, 'panel.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    phone TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    company TEXT,
    email TEXT,
    notes TEXT,
    created_at INTEGER, updated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    wa_phone TEXT UNIQUE NOT NULL,
    notes TEXT,
    internal_port INTEGER UNIQUE NOT NULL,
    internal_password TEXT NOT NULL,
    desired_state TEXT NOT NULL DEFAULT 'running',
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id INTEGER, expires_at INTEGER);
  CREATE TABLE IF NOT EXISTS login_attempts (key TEXT, at INTEGER);
  CREATE INDEX IF NOT EXISTS idx_attempts ON login_attempts(key, at);
`);

neon.watch(db); // mirror users/bots writes to Neon when DATABASE_URL is set

const botDir = (id) => path.join(cfg.DATA_DIR, 'bots', id);

// Insert a bot row with a free port. Retries if two requests pick the same port.
// isPortFree(port) is optional (async-free callers such as the import script skip it).
function insertBot({ userId, name, waPhone, notes }) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const used = new Set(db.prepare('SELECT internal_port FROM bots').all().map((r) => r.internal_port));
    let port = cfg.BOT_PORT_START;
    while (used.has(port)) port++;
    const id = newBotId();
    try {
      db.prepare(`INSERT INTO bots (id, user_id, name, wa_phone, notes, internal_port, internal_password, desired_state, created_at)
                  VALUES (?,?,?,?,?,?,?, 'running', ?)`)
        .run(id, userId, name, waPhone, notes || null, port, crypto.randomBytes(24).toString('hex'), Date.now());
      return db.prepare('SELECT * FROM bots WHERE id = ?').get(id);
    } catch (e) {
      if (/bots\.wa_phone/.test(e.message)) { const err = new Error('PHONE_TAKEN'); err.code = 'PHONE_TAKEN'; throw err; }
      if (!/UNIQUE/.test(e.message)) throw e; // port/id clash: try again
    }
  }
  throw new Error('Could not allocate a bot port');
}

module.exports = { db, botDir, insertBot, neon };
