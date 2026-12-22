// Conversation history for linked client groups (see README.md).
// Every record* function swallows its own errors: history must never disturb forwarding.
const { openStore } = require('./store');
const { createStorage } = require('./storage');
const { createMedia } = require('./media');

const NOOP = () => {};
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'video/quicktime': 'mov', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr' };
const DEFAULT_EXT = { image: 'jpg', video: 'mp4', voice: 'ogg', sticker: 'webp', document: 'bin' };
const KIND_BY_TYPE = { imageMessage: 'image', videoMessage: 'video', ptvMessage: 'video', audioMessage: 'voice', stickerMessage: 'sticker', documentMessage: 'document' };

const pad = (n) => String(n).padStart(2, '0');
const stamp = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`; };
const tsOf = (msg) => { const n = Number(msg?.messageTimestamp); return n > 0 ? n * 1000 : Date.now(); };

// Describe a WhatsApp message for the history: { type, text, media? }
function describe(info, at) {
  const t = info.type;
  const i = info.inner || {};
  const kind = KIND_BY_TYPE[t];
  if (kind) {
    const mime = String(i.mimetype || '').split(';')[0].trim();
    const fileName = kind === 'document' ? (i.fileName || 'file') : `${kind}-${stamp(at)}.${MIME_EXT[mime] || DEFAULT_EXT[kind]}`;
    return { type: kind, text: info.text || '', media: { kind, fileName, mime: i.mimetype || null, size: Number(i.fileLength) || null } };
  }
  if (t === 'conversation' || t === 'extendedTextMessage') return { type: 'text', text: info.text || '' };
  if (t === 'locationMessage') return { type: 'location', text: `https://maps.google.com/?q=${i.degreesLatitude},${i.degreesLongitude}` };
  return { type: 'other', text: `[${String(t).replace('Message', '')} message]` };
}

function disabled() {
  return { enabled: false, recordIncoming: NOOP, recordOutgoing: NOOP, recordBotMessage: NOOP, recordEdit: NOOP, recordDelete: NOOP, runRetention: async () => {}, close: NOOP };
}

// opts: { dataDir, getGroup(jid)->{code,name}, isLinkedClient(jid)->bool, botId, download(msg, info)->Promise<Buffer>, env, providers (tests), log }
function createHistory(opts = {}) {
  const env = opts.env || process.env;
  if (String(env.HISTORY_ENABLED || '').toLowerCase() !== 'true') return disabled();
  const log = opts.log || console;
  const safe = (name, fn) => (...a) => { try { return fn(...a); } catch (e) { log.error('[history]', name, e.message); } };

  let store;
  try { store = openStore(opts.dataDir); } catch (e) { log.error('[history] could not open history.db:', e.message); return disabled(); }
  const storage = createStorage({ dataDir: opts.dataDir, env, overrides: opts.providers || {} });
  const media = createMedia({ store, storage, botId: opts.botId, log, retryEveryMs: opts.retryEveryMs });
  media.start();
  const retentionDays = Math.max(1, Number(env.HISTORY_RETENTION_DAYS) || 365);

  const touch = (chat, at) => {
    const g = opts.getGroup ? opts.getGroup(chat) : null;
    store.upsertConversation(chat, g && g.code, (g && g.name) || chat, at);
  };
  // Reuse the buffer the bot already has; otherwise download in the background
  const attachMedia = (conv, d, buffer, msg, info) => {
    if (!d.media) return null;
    if (buffer) return media.add({ conversationId: conv, ...d.media, buffer });
    if (!opts.download) return null;
    return media.addLater({ conversationId: conv, ...d.media, getBuffer: () => opts.download(msg, info) });
  };

  const recordIncoming = safe('recordIncoming', ({ chat, group, msg, info, buffer }) => {
    if (opts.isLinkedClient && !opts.isLinkedClient(chat)) return;
    const at = tsOf(msg);
    store.upsertConversation(chat, group && group.code, (group && group.name) || chat, at);
    const d = describe(info, at);
    store.insertMessage({ conversation_id: chat, wa_id: msg.key.id, direction: 'client', sender_name: msg.pushName || 'Client',
      sender_id: msg.key.participant || null, type: d.type, text: d.text, media_id: attachMedia(chat, d, buffer, msg, info), created_at: at });
  });

  const recordOutgoing = safe('recordOutgoing', ({ clientChat, line, msg, info, sentIds }) => {
    const waId = sentIds && sentIds[0];
    if (!waId) return;
    const at = Date.now();
    touch(clientChat, at);
    const d = describe(info, at);
    store.insertMessage({ conversation_id: clientChat, wa_id: waId, source_id: msg.key.id, direction: 'team', sender_name: msg.pushName || 'Service line',
      sender_id: msg.key.participant || null, service_line: line, type: d.type, text: d.text, media_id: attachMedia(clientChat, d, null, msg, info), created_at: at });
  });

  const recordBotMessage = safe('recordBotMessage', ({ chat, text, sentId }) => {
    if (!sentId || (opts.isLinkedClient && !opts.isLinkedClient(chat))) return;
    const at = Date.now();
    touch(chat, at);
    store.insertMessage({ conversation_id: chat, wa_id: sentId, direction: 'bot', sender_name: 'Bot', type: 'text', text: text || '', created_at: at });
  });

  // chat = the client group (client's message) or a service line (developer's reply, found by source_id)
  const findRow = (chat, id) => store.findByWaId(chat, id) || store.findBySource(id, chat);
  const recordEdit = safe('recordEdit', ({ chat, targetId, text }) => {
    const row = targetId && findRow(chat, targetId);
    if (row) store.setEdit(row.id, text == null ? null : String(text), Date.now()); // null = edited, new text unavailable
  });
  const recordDelete = safe('recordDelete', ({ chat, targetId }) => {
    const row = targetId && findRow(chat, targetId);
    if (row) store.setDeleted(row.id, Date.now());
  });

  async function runRetention(now = Date.now()) {
    const cutoff = now - retentionDays * 86400000;
    for (const row of store.oldMedia(cutoff)) {
      try { await media.removeObject(row); } catch (e) { log.warn('[history] could not delete a stored file:', String(e.message).slice(0, 100)); }
    }
    store.purgeBefore(cutoff);
  }
  const t1 = setInterval(() => runRetention().catch((e) => log.error('[history]', e.message)), 86400000); t1.unref();
  const t2 = setTimeout(() => runRetention().catch((e) => log.error('[history]', e.message)), 60000); t2.unref();

  return { enabled: true, store, media, storage, getGroup: opts.getGroup, recordIncoming, recordOutgoing, recordBotMessage, recordEdit, recordDelete, runRetention,
    close: () => { clearInterval(t1); clearTimeout(t2); media.stop(); store.close(); } };
}

module.exports = { createHistory, describe, disabled };
