// Optional Neon (Postgres) copy of the panel's durable data (users, bots).
// SQLite (data/panel.db) stays the primary store; every write to users/bots is mirrored here in the background.
// If Neon is unreachable the panel keeps working and retries on the next write / restart.
// If DATABASE_URL is not set, everything in this file is a no-op.
const log = require('../logger').make('neon');

const URL = process.env.DATABASE_URL || '';
let pool = null;
let ready = false;      // true after init (and optional restore) finished: mirroring allowed
let timer = null;
let syncing = false;
let again = false;

const USER_COLS = ['id', 'phone', 'password_hash', 'display_name', 'company', 'email', 'notes', 'created_at', 'updated_at'];
const BOT_COLS = ['id', 'user_id', 'name', 'wa_phone', 'notes', 'internal_port', 'internal_password', 'desired_state', 'created_at'];

const msg = (e) => String((e && e.message) || e).replace(/postgres(ql)?:\/\/[^\s]+/gi, '[url]');

async function init(db) {
  if (!URL) { log.info('Neon: DATABASE_URL not set, running with local database only'); return; }
  try {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, (v) => parseInt(v, 10)); // BIGINT -> number
    pool = new Pool({ connectionString: URL, max: 2, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 });
    pool.on('error', (e) => log.warn('Neon pool error:', msg(e)));
    await pool.query(`CREATE TABLE IF NOT EXISTS panel_users (
        id BIGINT PRIMARY KEY, phone TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, display_name TEXT NOT NULL,
        company TEXT, email TEXT, notes TEXT, created_at BIGINT, updated_at BIGINT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS panel_bots (
        id TEXT PRIMARY KEY, user_id BIGINT NOT NULL, name TEXT NOT NULL, wa_phone TEXT UNIQUE NOT NULL, notes TEXT,
        internal_port INTEGER NOT NULL, internal_password TEXT NOT NULL, desired_state TEXT NOT NULL DEFAULT 'running', created_at BIGINT)`);
    // Restore: a fresh/empty local database gets its accounts and bots back from Neon.
    if (db.prepare('SELECT COUNT(*) n FROM users').get().n === 0) {
      const u = (await pool.query('SELECT * FROM panel_users ORDER BY id')).rows;
      if (u.length) {
        const b = (await pool.query('SELECT * FROM panel_bots ORDER BY created_at')).rows;
        const insU = db.prepare(`INSERT OR IGNORE INTO users (${USER_COLS.join(',')}) VALUES (${USER_COLS.map(() => '?').join(',')})`);
        const insB = db.prepare(`INSERT OR IGNORE INTO bots (${BOT_COLS.join(',')}) VALUES (${BOT_COLS.map(() => '?').join(',')})`);
        db.transaction(() => { u.forEach((r) => insU.run(...USER_COLS.map((c) => r[c]))); b.forEach((r) => insB.run(...BOT_COLS.map((c) => r[c]))); })();
        log.warn(`Neon: local database was empty, restored ${u.length} user(s) and ${b.length} bot(s) from Neon (bots need their WhatsApp QR scanned again)`);
      }
    }
    ready = true;
    log.info('Neon: connected, mirroring users and bots');
    schedule(db);
  } catch (e) {
    ready = false;
    log.error('Neon: could not start, continuing with local database only:', msg(e));
  }
}

let dbRef = null;
function schedule(db) {
  if (db) dbRef = db;
  if (!ready || !dbRef) return;
  if (timer) return;
  timer = setTimeout(() => { timer = null; sync().catch(() => {}); }, 1500);
  timer.unref && timer.unref();
}

async function upsertAll(client, table, cols, rows, key) {
  for (const r of rows) {
    const vals = cols.map((c) => (r[c] === undefined ? null : r[c]));
    const set = cols.filter((c) => c !== key).map((c) => `${c}=EXCLUDED.${c}`).join(',');
    await client.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (${key}) DO UPDATE SET ${set}`, vals);
  }
  if (rows.length) await client.query(`DELETE FROM ${table} WHERE ${key} NOT IN (${rows.map((_, i) => '$' + (i + 1)).join(',')})`, rows.map((r) => r[key]));
  else await client.query(`DELETE FROM ${table}`);
}

async function sync() {
  if (!ready || !pool) return;
  if (syncing) { again = true; return; }
  syncing = true;
  try {
    const users = dbRef.prepare('SELECT * FROM users').all();
    const bots = dbRef.prepare('SELECT * FROM bots').all();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // bots first on delete is not needed (no FK in Neon copy), order kept simple
      await upsertAll(client, 'panel_users', USER_COLS, users, 'id');
      await upsertAll(client, 'panel_bots', BOT_COLS, bots, 'id');
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  } catch (e) {
    log.warn('Neon: sync failed, will retry on next change:', msg(e));
    if (!timer) { timer = setTimeout(() => { timer = null; sync().catch(() => {}); }, 60000); timer.unref && timer.unref(); }
  } finally {
    syncing = false;
    if (again) { again = false; schedule(); }
  }
}

// Push any pending change now (used on shutdown).
async function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  await sync();
}

async function close() { try { await flush(); if (pool) await pool.end(); } catch (_) { /* ignore */ } }

// Wrap db.prepare so any INSERT/UPDATE/DELETE touching users or bots triggers a mirror.
function watch(db) {
  if (!URL) return;
  const orig = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = orig(sql);
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) && /\b(users|bots)\b/i.test(sql)) {
      const run = st.run.bind(st);
      st.run = (...a) => { const r = run(...a); schedule(db); return r; };
    }
    return st;
  };
}

module.exports = { init, watch, flush, close, enabled: !!URL };
