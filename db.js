// Database, group/link helpers and CSV import logic (no WhatsApp code here)

const path = require('path');
const Database = require('better-sqlite3');
const { parse } = require('csv-parse/sync');

const db = new Database(process.env.DB_PATH || path.join(__dirname, 'bridge.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS groups (
    jid TEXT PRIMARY KEY,
    code INTEGER UNIQUE,
    name TEXT,
    is_admin INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS service_links (
    client_jid TEXT,
    line_jid TEXT,
    created_at INTEGER,
    PRIMARY KEY (client_jid, line_jid)
  );
  CREATE TABLE IF NOT EXISTS forwards (
    forwarded_id TEXT PRIMARY KEY,   -- id of the copy the bot posted in a service line
    client_jid TEXT,
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS pending (
    client_jid TEXT PRIMARY KEY,
    since INTEGER,
    due_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS defaults_sent (
    client_jid TEXT PRIMARY KEY,
    sent_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER, from_jid TEXT, to_jid TEXT, sender TEXT, kind TEXT, text TEXT
  );
`);

// Move links from version 1 (one developer group per client) into service_links
const oldLinks = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='links'").get();
if (oldLinks) {
  db.exec(`INSERT OR IGNORE INTO service_links (client_jid, line_jid, created_at)
           SELECT client_jid, dev_jid, strftime('%s','now')*1000 FROM links;
           DROP TABLE links;`);
}

// Which copies the bot posted for each original message (for edits, deletes and reactions)
db.exec(`
  CREATE TABLE IF NOT EXISTS message_map (
    original_chat TEXT,        -- group where the original was written
    original_id TEXT,          -- WhatsApp message id of the original
    original_participant TEXT, -- sender id in the group, exactly as received in msg.key.participant
    copy_chat TEXT,            -- group where the bot posted the copy
    copy_id TEXT,              -- id of the bot's copy
    direction TEXT,            -- 'to_line' (client -> service line) | 'to_client' (service line -> client)
    kind TEXT,                 -- 'text' | 'media' | 'label'
    original_text TEXT,        -- text or caption at the time of sending
    created_at INTEGER,
    PRIMARY KEY (copy_chat, copy_id)
  );
  CREATE INDEX IF NOT EXISTS idx_message_map_original ON message_map (original_chat, original_id);
  CREATE INDEX IF NOT EXISTS idx_message_map_created ON message_map (created_at);
`);

const q = {
  getGroup: db.prepare('SELECT * FROM groups WHERE jid = ?'),
  getGroupByCode: db.prepare('SELECT * FROM groups WHERE code = ?'),
  allGroups: db.prepare('SELECT * FROM groups ORDER BY code'),
  maxCode: db.prepare('SELECT COALESCE(MAX(code), 0) AS m FROM groups'),
  insertGroup: db.prepare('INSERT INTO groups (jid, code, name) VALUES (?, ?, ?)'),
  renameGroup: db.prepare('UPDATE groups SET name = ? WHERE jid = ?'),
  setAdmin: db.prepare('UPDATE groups SET is_admin = ? WHERE jid = ?'),

  linesForClient: db.prepare('SELECT line_jid FROM service_links WHERE client_jid = ?'),
  clientsForLine: db.prepare('SELECT client_jid FROM service_links WHERE line_jid = ?'),
  isLinked: db.prepare('SELECT 1 FROM service_links WHERE client_jid = ? AND line_jid = ?'),
  allLinks: db.prepare('SELECT * FROM service_links ORDER BY client_jid'),
  addLink: db.prepare('INSERT OR IGNORE INTO service_links VALUES (?, ?, ?)'),
  delLink: db.prepare('DELETE FROM service_links WHERE client_jid = ? AND line_jid = ?'),
  delClientLinks: db.prepare('DELETE FROM service_links WHERE client_jid = ?'),
  delAllLinks: db.prepare('DELETE FROM service_links'),
  delAllLinksOf: db.prepare('DELETE FROM service_links WHERE client_jid = ? OR line_jid = ?'),

  addForward: db.prepare('INSERT OR REPLACE INTO forwards VALUES (?, ?, ?)'),
  getForward: db.prepare('SELECT * FROM forwards WHERE forwarded_id = ?'),
  setPending: db.prepare('INSERT OR IGNORE INTO pending VALUES (?, ?, ?)'),
  clearPending: db.prepare('DELETE FROM pending WHERE client_jid = ?'),
  duePending: db.prepare('SELECT * FROM pending WHERE due_at <= ?'),
  allPending: db.prepare('SELECT * FROM pending ORDER BY since'),
  getDefault: db.prepare('SELECT sent_at FROM defaults_sent WHERE client_jid = ?'),
  setDefault: db.prepare('INSERT OR REPLACE INTO defaults_sent VALUES (?, ?)'),
  log: db.prepare('INSERT INTO log (at, from_jid, to_jid, sender, kind, text) VALUES (?, ?, ?, ?, ?, ?)'),

  addMap: db.prepare('INSERT OR REPLACE INTO message_map VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  mapByOriginal: db.prepare('SELECT * FROM message_map WHERE original_chat = ? AND original_id = ? ORDER BY created_at, rowid'),
  mapByCopy: db.prepare('SELECT * FROM message_map WHERE copy_chat = ? AND copy_id = ?'),
  setMapText: db.prepare('UPDATE message_map SET original_text = ? WHERE copy_chat = ? AND copy_id = ?'),
  delMapCopy: db.prepare('DELETE FROM message_map WHERE copy_chat = ? AND copy_id = ?'),
  pruneMap: db.prepare('DELETE FROM message_map WHERE created_at < ?'),
};

function ensureGroup(jid, name) {
  const g = q.getGroup.get(jid);
  if (g) {
    if (name && name !== g.name) q.renameGroup.run(name, jid);
    return q.getGroup.get(jid);
  }
  q.insertGroup.run(jid, q.maxCode.get().m + 1, name || jid);
  return q.getGroup.get(jid);
}

const label = (g) => (g ? `G${g.code} · ${g.name}` : 'unknown group');
const groupLabel = (jid) => label(q.getGroup.get(jid));

// ---------- Finding groups by code, id or name ----------
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// Returns { group } or { error }
function findGroup(value) {
  const v = String(value || '').trim();
  if (!v) return { error: 'empty' };
  const code = /^g?(\d+)$/i.exec(v);
  if (code) {
    const g = q.getGroupByCode.get(Number(code[1]));
    return g ? { group: g } : { error: `no group with code G${code[1]}` };
  }
  if (v.endsWith('@g.us')) {
    const g = q.getGroup.get(v);
    return g ? { group: g } : { error: `bot is not in group ${v}` };
  }
  const matches = q.allGroups.all().filter((g) => norm(g.name) === norm(v));
  if (matches.length === 1) return { group: matches[0] };
  if (matches.length > 1) return { error: `"${v}" matches ${matches.length} groups (${matches.map(label).join(', ')}); use the G code` };
  return { error: `"${v}" not found (is the bot in this group? exact name needed)` };
}

// ---------- Link planning (shared by /link, CSV and web) ----------
// pairs: [{client, line, row?}] with raw values; returns { add: [...], problems: [...] }
function planLinks(pairs) {
  const add = [];
  const problems = [];
  const seen = new Set();
  for (const p of pairs) {
    const where = p.row ? `Row ${p.row}: ` : '';
    const c = findGroup(p.client);
    const l = findGroup(p.line);
    if (c.error) { problems.push(`${where}client group ${c.error}`); continue; }
    if (l.error) { problems.push(`${where}service line ${l.error}`); continue; }
    if (c.group.jid === l.group.jid) { problems.push(`${where}${label(c.group)} cannot link to itself`); continue; }
    if (c.group.is_admin || l.group.is_admin) { problems.push(`${where}admin groups cannot be linked`); continue; }
    const key = `${c.group.jid}|${l.group.jid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const exists = !!q.isLinked.get(c.group.jid, l.group.jid);
    add.push({ client: c.group, line: l.group, exists });
  }
  return { add, problems };
}

const applyLinks = db.transaction((add, replaceAll) => {
  if (replaceAll) q.delAllLinks.run();
  let n = 0;
  for (const a of add) n += q.addLink.run(a.client.jid, a.line.jid, Date.now()).changes;
  return n;
});

// ---------- CSV ----------
// Accepts a header row. Client column: header containing "client".
// Service line column: header containing "service", "line" or "dev".
// One link per row, or several service lines in one cell separated by ; or |
function parseCsv(text) {
  const rows = parse(String(text || ''), {
    bom: true, skip_empty_lines: true, trim: true, relax_column_count: true, relax_quotes: true,
  });
  if (rows.length < 2) return { pairs: [], error: 'The file needs a header row and at least one data row.' };
  const header = rows[0].map(norm);
  let ci = header.findIndex((h) => h.includes('client'));
  let li = header.findIndex((h, i) => i !== ci && (h.includes('service') || h.includes('line') || h.includes('dev')));
  if (ci < 0 || li < 0) {
    if (header.length >= 2) { ci = 0; li = 1; } else return { pairs: [], error: 'Could not find client and service line columns.' };
  }
  const pairs = [];
  rows.slice(1).forEach((r, idx) => {
    const client = r[ci];
    const lines = String(r[li] || '').split(/[;|]/).map((s) => s.trim()).filter(Boolean);
    if (!client || !lines.length) return;
    for (const line of lines) pairs.push({ client, line, row: idx + 2 });
  });
  return { pairs, columns: { client: rows[0][ci], line: rows[0][li] } };
}

function linkSummary() {
  const byClient = new Map();
  for (const l of q.allLinks.all()) {
    if (!byClient.has(l.client_jid)) byClient.set(l.client_jid, []);
    byClient.get(l.client_jid).push(l.line_jid);
  }
  return [...byClient.entries()].map(([c, lines]) => ({
    client: q.getGroup.get(c) || { jid: c, name: c, code: '?' },
    lines: lines.map((j) => q.getGroup.get(j) || { jid: j, name: j, code: '?' }),
  }));
}

function groupRole(g) {
  if (g.is_admin) return 'admin';
  const lines = q.linesForClient.all(g.jid).length;
  const clients = q.clientsForLine.all(g.jid).length;
  if (lines && clients) return 'client + service line';
  if (lines) return 'client';
  if (clients) return 'service line';
  return 'not linked';
}

// ---------- Message secrets: needed to read encrypted edits ----------
db.exec(`
  CREATE TABLE IF NOT EXISTS message_secrets (
    chat TEXT,
    id TEXT,
    participant TEXT,
    participant_alt TEXT,   -- other ids of the same sender (phone / lid), comma separated
    secret BLOB,
    created_at INTEGER,
    PRIMARY KEY (chat, id)
  );
`);
Object.assign(q, {
  addSecret: db.prepare('INSERT OR REPLACE INTO message_secrets VALUES (?, ?, ?, ?, ?, ?)'),
  getSecret: db.prepare('SELECT * FROM message_secrets WHERE chat = ? AND id = ?'),
  cleanSecrets: db.prepare('DELETE FROM message_secrets WHERE created_at < ?'),
});

module.exports = { db, q, ensureGroup, label, groupLabel, findGroup, planLinks, applyLinks, parseCsv, linkSummary, groupRole };
