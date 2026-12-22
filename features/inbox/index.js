// Guaranteed forwarding: every message that must be forwarded is saved to the bot's database FIRST (the "inbox"),
// then forwarded by one worker. A failed forward is retried forever with exponential backoff that grows further
// the longer failures keep happening, so a message is never dropped. Survives crashes and restarts.
//  - nothing is attempted while WhatsApp is disconnected (no penalty); work resumes when it reconnects
//  - order inside one chat is kept (a stuck message holds back later messages of the same chat only)
//  - a target that already received the message is remembered, so a retry never sends it there twice
const MIN = 60000;

function createInbox({ db, handle, isConnected, serialize, deserialize, log = console, baseMs = 2000, tickMs = 1000, keepDoneDays = 3, now = () => Date.now() }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, msg_id TEXT NOT NULL, kind TEXT, raw TEXT,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT, created_at INTEGER, done_at INTEGER, UNIQUE(chat, msg_id)
    );
    CREATE TABLE IF NOT EXISTS inbox_done (inbox_id INTEGER, target TEXT, PRIMARY KEY (inbox_id, target));
    CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox(status, next_at);
    CREATE TABLE IF NOT EXISTS inbox_seen (chat TEXT NOT NULL, msg_id TEXT NOT NULL, at INTEGER, PRIMARY KEY (chat, msg_id));
  `);
  const s = {
    add: db.prepare('INSERT OR IGNORE INTO inbox (chat, msg_id, kind, raw, next_at, created_at) VALUES (?,?,?,?,0,?)'),
    due: db.prepare(`SELECT * FROM inbox i WHERE status = 'pending' AND next_at <= ?
      AND NOT EXISTS (SELECT 1 FROM inbox o WHERE o.chat = i.chat AND o.status = 'pending' AND o.id < i.id)
      ORDER BY id LIMIT 1`),
    done: db.prepare("UPDATE inbox SET status = 'done', raw = '', done_at = ?, last_error = NULL WHERE id = ?"),
    fail: db.prepare('UPDATE inbox SET attempts = ?, next_at = ?, last_error = ? WHERE id = ?'),
    wait: db.prepare('UPDATE inbox SET next_at = ? WHERE id = ?'),
    isDone: db.prepare('SELECT 1 FROM inbox_done WHERE inbox_id = ? AND target = ?'),
    markDone: db.prepare('INSERT OR IGNORE INTO inbox_done (inbox_id, target) VALUES (?, ?)'),
    counts: db.prepare("SELECT COUNT(*) pending, SUM(attempts > 0) retrying, MIN(created_at) oldest FROM inbox WHERE status = 'pending'"),
    doneToday: db.prepare("SELECT COUNT(*) n FROM inbox WHERE status = 'done' AND done_at > ?"),
    list: db.prepare("SELECT id, chat, kind, status, attempts, next_at, last_error, created_at, done_at FROM inbox ORDER BY (status = 'pending') DESC, id DESC LIMIT ?"),
    now: db.prepare('UPDATE inbox SET next_at = 0 WHERE id = ? AND status = ?'),
    purge: db.prepare("DELETE FROM inbox WHERE status = 'done' AND done_at < ?"),
    purgeDone: db.prepare('DELETE FROM inbox_done WHERE inbox_id NOT IN (SELECT id FROM inbox)'),
    pendingRow: db.prepare("SELECT id, raw FROM inbox WHERE chat = ? AND msg_id = ? AND status = 'pending'"),
    saveRaw: db.prepare('UPDATE inbox SET raw = ? WHERE id = ?'),
    cancel: db.prepare("UPDATE inbox SET status = 'done', raw = '', done_at = ?, last_error = 'cancelled: deleted by sender' WHERE id = ?"),
    seen: db.prepare('INSERT OR IGNORE INTO inbox_seen (chat, msg_id, at) VALUES (?, ?, ?)'),
    purgeSeen: db.prepare('DELETE FROM inbox_seen WHERE at < ?'),
  };

  let busy = false, streak = 0, gateUntil = 0, timer = null;
  const live = new Map(); // inbox id -> original message object (this session); after a restart the saved copy is used

  // how long to wait after failure number `attempts`, given `streak` failures in a row across everything.
  // The more it keeps failing, the longer the waits (and the higher the ceiling): 10 min, then 1 h, then 6 h.
  function delayFor(attempts, st = streak) {
    const exp = baseMs * 2 ** Math.min(Math.max(attempts, 1) - 1, 20);
    const cap = baseMs * (st >= 30 ? 10800 : st >= 10 ? 1800 : 300);
    const d = Math.min(cap, exp * (1 + Math.floor(st / 3)));
    return Math.round(d * (0.8 + Math.random() * 0.4));
  }
  const gateFor = (st) => Math.min(baseMs * (st >= 30 ? 10800 : st >= 10 ? 1800 : 300), baseMs * 2 ** Math.min(st, 16));

  // Recover from a crash: nothing to reset (no 'processing' state is stored), just make sure we start working
  async function tick() {
    if (busy || !isConnected() || now() < gateUntil) return;
    const row = s.due.get(now());
    if (!row) return;
    busy = true;
    let msg;
    try {
      msg = live.get(row.id) || deserialize(row.raw);
      const ctx = { id: row.id, attempts: row.attempts, isDone: (t) => !!s.isDone.get(row.id, t), markDone: (t) => s.markDone.run(row.id, t) };
      await handle(msg, ctx);
      s.done.run(now(), row.id); live.delete(row.id);
      streak = 0; gateUntil = 0;
    } catch (e) {
      if (!isConnected()) { s.wait.run(now() + 1000, row.id); } // connection dropped mid-attempt: not the message's fault, no penalty
      else {
        streak++;
        const attempts = row.attempts + 1;
        const wait = delayFor(attempts);
        s.fail.run(attempts, now() + wait, String((e && e.message) || e).slice(0, 300), row.id);
        gateUntil = now() + gateFor(streak);
        log.error(`[inbox] #${row.id} failed (attempt ${attempts}, ${streak} in a row): ${String((e && e.message) || e).slice(0, 120)}; next try in ${Math.round(wait / 1000)}s`);
      }
    } finally {
      busy = false;
      setImmediate(() => tick().catch(() => {})); // keep draining
    }
  }

  return {
    // Save a message. Returns false if it was already saved (WhatsApp delivering the same message twice).
    add(msg, kind) {
      const key = msg.key || {};
      const r = s.add.run(key.remoteJid, key.id, kind || '', serialize(msg), now());
      if (!r.changes) return false;
      live.set(Number(r.lastInsertRowid), msg);
      setImmediate(() => tick().catch(() => {}));
      return true;
    },
    // The sender edited a message that is still waiting to be forwarded: change it, so the new text is what gets sent.
    // fn(message) edits the message object in place. Returns true if a waiting message was changed.
    amend(chat, msgId, fn) {
      const r = s.pendingRow.get(chat, msgId);
      if (!r) return false;
      const m = live.get(r.id) || deserialize(r.raw);
      fn(m);
      live.set(r.id, m);
      s.saveRaw.run(serialize(m), r.id);
      return true;
    },
    // The sender deleted a message that is still waiting to be forwarded: never forward it. Returns true if cancelled.
    cancel(chat, msgId) {
      const r = s.pendingRow.get(chat, msgId);
      if (!r) return false;
      s.cancel.run(now(), r.id); live.delete(r.id);
      return true;
    },
    // true the first time an event (edit/delete notice) is seen, false if WhatsApp delivers the same one again
    firstSight(chat, id) { return !!s.seen.run(chat, id, now()).changes; },
    start() { timer = setInterval(() => tick().catch(() => {}), tickMs); timer.unref(); tick().catch(() => {}); },
    kick() { gateUntil = 0; tick().catch(() => {}); },
    stop() { clearInterval(timer); },
    retryNow(id) { s.now.run(id, 'pending'); gateUntil = 0; tick().catch(() => {}); },
    stats() { const c = s.counts.get(); return { pending: c.pending || 0, retrying: c.retrying || 0, oldest: c.oldest || null, failuresInARow: streak, pausedUntil: gateUntil > now() ? gateUntil : null,
      connected: !!isConnected(), doneLast24h: s.doneToday.get(now() - 86400000).n }; },
    list(limit = 50) { return s.list.all(limit); },
    cleanup() { s.purge.run(now() - keepDoneDays * 86400000); s.purgeDone.run(); s.purgeSeen.run(now() - keepDoneDays * 86400000); },
    delayFor,
  };
}

module.exports = { createInbox };
