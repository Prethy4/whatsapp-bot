// history.db: conversations, messages and media records for one bot (stored next to its bridge.db)
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'history.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, code INTEGER, name TEXT, first_at INTEGER, last_at INTEGER);
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT, wa_id TEXT, source_id TEXT,
      direction TEXT, sender_name TEXT, sender_id TEXT, service_line TEXT,
      type TEXT, text TEXT, media_id TEXT,
      edited_text TEXT, edited_at INTEGER, deleted_at INTEGER, created_at INTEGER,
      UNIQUE(conversation_id, wa_id)
    );
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY, conversation_id TEXT, kind TEXT, file_name TEXT, mime TEXT, size INTEGER,
      storage TEXT, object_key TEXT, status TEXT, attempts INTEGER DEFAULT 0, created_at INTEGER, next_at INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_msg_source ON messages(source_id);
    CREATE INDEX IF NOT EXISTS idx_media_status ON media(status);
  `);

  const s = {
    upsertConv: db.prepare(`INSERT INTO conversations (id, code, name, first_at, last_at) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET code = excluded.code, name = excluded.name, last_at = MAX(last_at, excluded.last_at)`),
    insertMsg: db.prepare(`INSERT OR IGNORE INTO messages
      (conversation_id, wa_id, source_id, direction, sender_name, sender_id, service_line, type, text, media_id, created_at)
      VALUES (@conversation_id, @wa_id, @source_id, @direction, @sender_name, @sender_id, @service_line, @type, @text, @media_id, @created_at)`),
    byWaId: db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND wa_id = ?'),
    bySource: db.prepare('SELECT * FROM messages WHERE source_id = ? AND service_line = ?'),
    setEdit: db.prepare('UPDATE messages SET edited_text = ?, edited_at = ? WHERE id = ?'),
    setDeleted: db.prepare('UPDATE messages SET deleted_at = ? WHERE id = ?'),
    insertMedia: db.prepare(`INSERT INTO media (id, conversation_id, kind, file_name, mime, size, storage, object_key, status, attempts, created_at, next_at)
      VALUES (@id, @conversation_id, @kind, @file_name, @mime, @size, @storage, @object_key, @status, 0, @created_at, 0)`),
    getMedia: db.prepare('SELECT * FROM media WHERE id = ?'),
    updateMedia: db.prepare('UPDATE media SET storage = @storage, object_key = @object_key, status = @status, attempts = @attempts, next_at = @next_at, size = COALESCE(@size, size) WHERE id = @id'),
    pendingMedia: db.prepare("SELECT * FROM media WHERE status = 'pending' AND storage = 'local' AND object_key != '' AND next_at <= ? ORDER BY created_at LIMIT ?"),
    failStale: db.prepare("UPDATE media SET status = 'failed' WHERE status = 'pending' AND storage != 'local'"),
    conversations: db.prepare(`SELECT c.id, c.code, c.name, c.first_at, c.last_at,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS messages FROM conversations c ORDER BY c.last_at DESC`),
    getConv: db.prepare('SELECT * FROM conversations WHERE id = ?'),
    countRange: db.prepare('SELECT COUNT(*) n FROM messages WHERE conversation_id = ? AND created_at >= ? AND created_at < ?'),
    page: db.prepare(`SELECT m.*, d.kind AS m_kind, d.file_name AS m_file_name, d.mime AS m_mime, d.size AS m_size, d.storage AS m_storage,
        d.object_key AS m_object_key, d.status AS m_status
      FROM messages m LEFT JOIN media d ON d.id = m.media_id
      WHERE m.conversation_id = ? AND m.created_at >= ? AND m.created_at < ? AND m.id > ? ORDER BY m.id LIMIT ?`),
    oldMedia: db.prepare('SELECT * FROM media WHERE created_at < ?'),
    delOldMedia: db.prepare('DELETE FROM media WHERE created_at < ?'),
    delOldMsgs: db.prepare('DELETE FROM messages WHERE created_at < ?'),
    delEmptyConvs: db.prepare('DELETE FROM conversations WHERE id NOT IN (SELECT DISTINCT conversation_id FROM messages) AND last_at < ?'),
  };

  return {
    db,
    upsertConversation: (id, code, name, at) => s.upsertConv.run(id, code ?? null, name || '', at, at),
    insertMessage: (row) => {
      const r = s.insertMsg.run({ source_id: null, service_line: null, sender_id: null, text: '', media_id: null, ...row });
      return r.changes ? Number(r.lastInsertRowid) : null;
    },
    findByWaId: (conv, waId) => s.byWaId.get(conv, waId),
    findBySource: (sourceId, line) => s.bySource.get(sourceId, line),
    setEdit: (id, text, at) => s.setEdit.run(text, at, id),
    setDeleted: (id, at) => s.setDeleted.run(at, id),
    insertMedia: (row) => s.insertMedia.run(row),
    getMedia: (id) => s.getMedia.get(id),
    updateMedia: (row) => s.updateMedia.run({ size: null, ...row }),
    failStale: () => s.failStale.run().changes,
    pendingMedia: (now, limit) => s.pendingMedia.all(now, limit),
    conversations: () => s.conversations.all(),
    getConversation: (id) => s.getConv.get(id),
    countRange: (conv, from, to) => s.countRange.get(conv, from, to).n,
    page: (conv, from, to, afterId, limit) => s.page.all(conv, from, to, afterId, limit),
    oldMedia: (before) => s.oldMedia.all(before),
    purgeBefore: (before) => db.transaction(() => { s.delOldMsgs.run(before); s.delOldMedia.run(before); s.delEmptyConvs.run(before); })(),
    close: () => { try { db.close(); } catch (_) { /* already closed */ } },
  };
}

module.exports = { openStore };
