// WhatsApp group bridge — client groups <-> service lines
// Client group message -> every linked service line (exact message, labelled)
// Service line swipe-replies the forwarded message -> reply goes to that client group
// No reply within replyTimeoutMinutes -> default message in the client group
//
// Commands: from the bot phone itself (e.g. "Message yourself"), or anyone in an admin group.
// Web page (QR login, status, CSV import): see web.js and README.md

require('dotenv').config();
const path = require('path');
const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  getContentType,
  normalizeMessageContent,
  proto,
  jidNormalizedUser,
  Browsers,
} = require('@whiskeysockets/baileys');
const crypto = require('crypto');
const { q, ensureGroup, label, groupLabel, findGroup, planLinks, applyLinks, parseCsv, linkSummary, groupRole } = require('./db');

// ---------- Settings (edit here) ----------
const SETTINGS = {
  replyTimeoutMinutes: 10,
  defaultMessageEnabled: false, // 10-minute "we're reviewing" message: false = off, true = on
  defaultMessage: 'Thanks for your message. Our team is reviewing it and will update you shortly.',
  defaultCooldownMinutes: 60, // don't send the default message to the same group again within this time
  sendDelayMs: 1500,          // gap between messages the bot sends (keeps it human-paced)
  // Label on top of messages forwarded to service lines:
  //   'full'  -> [G20 · test 2 | Prethy]
  //   'group' -> [test 2]
  //   'none'  -> no label, only the client's message
  forwardLabel: 'full',
  // When a client group is linked to several service lines and one of them replies,
  // tell the other lines so nobody answers twice
  notifyOtherLines: true,
  confirmTimeoutMinutes: 3,   // how long a YES/NO question stays open
  csvImportEnabled: false,    // CSV import is switched off until group matching is more accurate
  syncEdits: true,                 // mirror edits to the copies
  editWindowMinutes: 15,           // WhatsApp only allows editing your own message for about 15 minutes
  clientDeleteMode: 'notice',      // 'notice' | 'delete' | 'ignore'
  syncDeveloperDeletes: true,      // developer deletes a reply -> delete the copy in the client group
  notifyDisappearing: true,        // tell service lines when a client group changes disappearing messages
  mirrorClientReactions: true,     // client reacts to a reply -> same emoji on the developer's original
  mirrorLineReactions: true,       // developer reacts to a forwarded client message -> same emoji on the client's original
  messageMapDays: 30,              // how long the original -> copies records are kept
};

const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' });

// Shared with the web page
const state = { qr: null, connected: false, me: null, lastError: null, since: null };

function forwardLabel(group, sender) {
  if (SETTINGS.forwardLabel === 'none') return null;
  if (SETTINGS.forwardLabel === 'group') return `[${group.name}]`;
  return `[G${group.code} · ${group.name} | ${sender}]`;
}

// ---------- Sending (queued, paced) ----------
let sock;
const ownSentIds = new Set();
let queue = Promise.resolve();

// The actual send: retries on failure, records our own ids, keeps the human-paced gap
const RETRY_UNIT = Number(process.env.SEND_RETRY_MS) || 3000;
async function deliver(jid, content, options) {
  // A send can fail while the connection is reconnecting or WhatsApp times out: retry instead of dropping the message
  let sent;
  for (let attempt = 1; ; attempt++) {
    try {
      if (!state.connected && attempt > 1) await new Promise((r) => setTimeout(r, RETRY_UNIT * 4 / 3));
      sent = await sock.sendMessage(jid, content, options);
      break;
    } catch (e) {
      if (attempt >= 4) throw e;
      console.error(`Send to ${jid} failed (attempt ${attempt}/4): ${e.message}; retrying`);
      await new Promise((r) => setTimeout(r, attempt * RETRY_UNIT));
    }
  }
  if (sent?.key?.id) {
    ownSentIds.add(sent.key.id);
    if (ownSentIds.size > 5000) ownSentIds.clear();
  }
  await new Promise((r) => setTimeout(r, SETTINGS.sendDelayMs));
  return sent;
}

// Optional BullMQ queue (features/queue, needs REDIS_URL). If it is off or Redis is down, the plain in-memory queue below is used.
let sendQueue = null;
try {
  if (process.env.REDIS_URL) {
    const dbPath = process.env.DB_PATH || path.join(__dirname, 'bridge.db');
    sendQueue = require('./features/queue').createSendQueue({
      botId: process.env.DB_PATH ? path.basename(path.dirname(dbPath)) : 'single', redisUrl: process.env.REDIS_URL,
      dataDir: path.dirname(dbPath), deliver: (jid, content, options) => deliver(jid, content, options),
    });
    console.log('Send queue: BullMQ on', sendQueue.name);
  }
} catch (e) { console.error('[queue] disabled:', e.message); sendQueue = null; }

function directSend(jid, content, options) {
  const p = queue.then(() => deliver(jid, content, options));
  queue = p.catch(() => {});
  return p;
}

function enqueueSend(jid, content, options) {
  if (sendQueue && sendQueue.ready()) {
    return sendQueue.add(jid, content, options).catch((e) => {
      if (e && e.queueDown) { console.error('[queue]', e.message, '- sending directly'); return directSend(jid, content, options); }
      throw e;
    });
  }
  return directSend(jid, content, options);
}

const reply = (jid, text) => enqueueSend(jid, { text });

// ---------- Reading messages ----------
// Newer WhatsApp wrappers ({ message: ... }) that normalizeMessageContent does not open
const FUTURE_WRAPPERS = [
  'associatedChildMessage', 'groupMentionedMessage', 'lottieStickerMessage', 'botInvokeMessage', 'questionMessage',
  'pollCreationMessageV4', 'pollCreationMessageV5', 'statusMentionMessage', 'groupStatusMentionMessage', 'limitSharingMessage',
];

function readMessage(msg) {
  let content = normalizeMessageContent(msg.message);
  for (let i = 0; i < 5; i++) {
    const w = FUTURE_WRAPPERS.find((k) => content?.[k]?.message);
    if (!w) break;
    content = normalizeMessageContent(content[w].message);
  }
  if (!content) return null;
  const type = getContentType(content);
  if (!type) return null;
  const inner = content[type];
  const text = type === 'conversation' ? content.conversation : inner?.text || inner?.caption || '';
  const quotedId = inner?.contextInfo?.stanzaId || null;
  return { type, inner, text: text || '', quotedId, content };
}

const MEDIA = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
  ptvMessage: 'ptv', // round video note
};

const rawDownload = (msg, info) =>
  downloadMediaMessage({ key: msg.key, message: info.content }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
// Keep the last few downloaded files for a minute so the history can reuse them instead of downloading again
const recentDownloads = new Map();
async function download(msg, info) {
  const buf = await rawDownload(msg, info);
  try {
    recentDownloads.set(msg.key.id, buf);
    if (recentDownloads.size > 5) recentDownloads.delete(recentDownloads.keys().next().value);
    setTimeout(() => recentDownloads.delete(msg.key.id), 60000).unref();
  } catch (_) { /* cache only */ }
  return buf;
}

// ---------- Conversation history (features/history): optional, can never stop forwarding ----------
let history = { enabled: false, recordIncoming() {}, recordOutgoing() {}, recordBotMessage() {}, recordEdit() {}, recordDelete() {} };
try {
  const dbPath = process.env.DB_PATH || path.join(__dirname, 'bridge.db');
  history = require('./features/history').createHistory({
    dataDir: path.dirname(dbPath),
    botId: process.env.DB_PATH ? path.basename(path.dirname(dbPath)) : 'single',
    getGroup: (jid) => q.getGroup.get(jid),
    isLinkedClient: (jid) => q.linesForClient.all(jid).length > 0,
    download: async (msg, info) => recentDownloads.get(msg.key.id) || rawDownload(msg, info),
  });
} catch (e) { console.error('[history] disabled:', e.message); }

// Re-create a message (text or media) in another chat, with an optional label on top.
// `buffer` lets the caller download media once and send it to several chats.
async function copyTo(jid, msg, info, labelText, buffer) {
  const ids = [];
  const push = (s) => s?.key?.id && ids.push(s.key.id);
  const withLabel = (t) => (labelText ? `${labelText}\n${t || ''}`.trim() : t || '');

  if (info.type === 'conversation' || info.type === 'extendedTextMessage') {
    push(await enqueueSend(jid, { text: withLabel(info.text) }));
    return ids;
  }

  const kind = MEDIA[info.type];
  if (kind) {
    const buf = buffer || (await download(msg, info));
    const i = info.inner;
    if (kind === 'image') push(await enqueueSend(jid, { image: buf, caption: withLabel(i.caption) }));
    if (kind === 'video') push(await enqueueSend(jid, { video: buf, caption: withLabel(i.caption) }));
    if (kind === 'document')
      push(await enqueueSend(jid, { document: buf, mimetype: i.mimetype, fileName: i.fileName || 'file', caption: withLabel(i.caption) }));
    if (kind === 'ptv') {
      if (labelText) push(await enqueueSend(jid, { text: `${labelText}\n(video note below)` }));
      try { push(await enqueueSend(jid, { video: buf, ptv: true })); } catch (_) { push(await enqueueSend(jid, { video: buf })); }
    }
    if (kind === 'audio' || kind === 'sticker') {
      if (labelText) push(await enqueueSend(jid, { text: `${labelText}\n(${kind === 'audio' ? 'voice note' : 'sticker'} below)` }));
      if (kind === 'audio') push(await enqueueSend(jid, { audio: buf, mimetype: i.mimetype || 'audio/ogg; codecs=opus', ptt: !!i.ptt }));
      else push(await enqueueSend(jid, { sticker: buf }));
    }
    return ids;
  }

  if (info.type === 'locationMessage') {
    const l = info.inner;
    push(await enqueueSend(jid, { text: withLabel(`Location: https://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}`) }));
    return ids;
  }

  push(await enqueueSend(jid, { text: withLabel(`[${info.type.replace('Message', '')} message — please check the original group]`) }));
  return ids;
}

// ---------- YES / NO confirmations ----------
const confirmations = new Map(); // chat jid -> { run, expires }

function askConfirm(chatJid, question, run) {
  confirmations.set(chatJid, { run, expires: Date.now() + SETTINGS.confirmTimeoutMinutes * 60000 });
  return reply(chatJid, `${question}\n\nReply *YES* to confirm or *NO* to cancel.`);
}

async function handleConfirmAnswer(chatJid, answer) {
  const c = confirmations.get(chatJid);
  if (!c) return false;
  confirmations.delete(chatJid);
  if (Date.now() > c.expires) {
    await reply(chatJid, 'That request expired. Please send the command again.');
    return true;
  }
  if (answer === 'no') {
    await reply(chatJid, 'Cancelled. Nothing was changed.');
    return true;
  }
  await reply(chatJid, c.run());
  return true;
}

// ---------- Text for link previews ----------
const MAX_LINES = 40;
function previewText(plan, title) {
  const fresh = plan.add.filter((a) => !a.exists);
  const already = plan.add.length - fresh.length;
  const lines = [`*${title}*`];
  if (fresh.length) {
    lines.push(`\nNew links (${fresh.length}):`);
    fresh.slice(0, MAX_LINES).forEach((a) => lines.push(`• ${label(a.client)} → ${label(a.line)}`));
    if (fresh.length > MAX_LINES) lines.push(`…and ${fresh.length - MAX_LINES} more`);
  }
  if (already) lines.push(`\nAlready linked (no change): ${already}`);
  if (plan.problems.length) {
    lines.push(`\nProblems (${plan.problems.length}) — these rows will be skipped:`);
    plan.problems.slice(0, 20).forEach((p) => lines.push(`⚠ ${p}`));
    if (plan.problems.length > 20) lines.push(`…and ${plan.problems.length - 20} more`);
  }
  return { text: lines.join('\n'), freshCount: fresh.length };
}

// ---------- Commands ----------
const HELP = `*Bridge commands*
/groups — list all groups with their codes
/link G20 G19 — link client group G20 to service line G19
/link G20 G19 G21 — link one client group to several service lines
/unlink G20 G19 — remove one link
/unlink G20 — remove all links of G20
/links — show all links
${SETTINGS.csvImportEnabled ? `/import — send a CSV file with this as its caption to link many groups
/import replace — same, but first removes ALL existing links
` : ''}/status — client groups waiting for a reply
/adminhere — make this group an admin group
/adminremove — stop this group being an admin group
/help — this list

Every change asks for YES / NO before it is saved.`;

async function refreshGroups() {
  const all = await sock.groupFetchAllParticipating();
  for (const [jid, meta] of Object.entries(all)) ensureGroup(jid, meta.subject);
  return all;
}

async function handleCommand(chatJid, text, msg, info) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);

  switch (cmd) {
    case '/help':
      return reply(chatJid, HELP);

    case '/groups': {
      await refreshGroups();
      const lines = q.allGroups.all().map((g) => `G${g.code} · ${g.name} — ${groupRole(g)}`);
      return reply(chatJid, lines.length ? `*Groups*\n${lines.join('\n')}` : 'The bot is not in any group yet.');
    }

    case '/link': {
      if (args.length < 2) return reply(chatJid, 'Usage: /link G20 G19 (client group first, then one or more service lines). Run /groups to see codes.');
      await refreshGroups().catch(() => {});
      const [client, ...lines] = args;
      const plan = planLinks(lines.map((line) => ({ client, line })));
      const { text: preview, freshCount } = previewText(plan, 'Link request');
      if (!freshCount) return reply(chatJid, `${preview}\n\nNothing new to link.`);
      return askConfirm(chatJid, preview, () => {
        const n = applyLinks(plan.add.filter((a) => !a.exists), false);
        return `Done. ${n} link(s) saved.`;
      });
    }

    case '/unlink': {
      if (!args.length) return reply(chatJid, 'Usage: /unlink G20 G19, or /unlink G20 to remove all its links');
      const c = findGroup(args[0]);
      if (c.error) return reply(chatJid, `Client group ${c.error}`);
      let targets;
      if (args[1]) {
        const l = findGroup(args[1]);
        if (l.error) return reply(chatJid, `Service line ${l.error}`);
        if (!q.isLinked.get(c.group.jid, l.group.jid)) return reply(chatJid, `${label(c.group)} is not linked to ${label(l.group)}.`);
        targets = [l.group.jid];
      } else {
        targets = q.linesForClient.all(c.group.jid).map((r) => r.line_jid);
        if (!targets.length) return reply(chatJid, `${label(c.group)} has no links.`);
      }
      const list = targets.map((j) => `• ${label(c.group)} → ${groupLabel(j)}`).join('\n');
      return askConfirm(chatJid, `*Remove ${targets.length} link(s)?*\n${list}`, () => {
        targets.forEach((j) => q.delLink.run(c.group.jid, j));
        if (!q.linesForClient.all(c.group.jid).length) q.clearPending.run(c.group.jid);
        return `Done. ${targets.length} link(s) removed.`;
      });
    }

    case '/links': {
      const rows = linkSummary().map((s) => `${label(s.client)} → ${s.lines.map(label).join(', ')}`);
      return reply(chatJid, rows.length ? `*Links*\n${rows.join('\n')}` : 'No links yet. Use /link G20 G19 or /import');
    }

    case '/import': {
      if (!SETTINGS.csvImportEnabled) return reply(chatJid, 'CSV import is disabled for now. Use /link G20 G19 or the web page.');
      if (info?.type !== 'documentMessage') {
        return reply(chatJid, 'Attach a CSV file and write /import as its caption.\nColumns: client_group, service_line (one link per row, or several service lines separated by ;)');
      }
      const replaceAll = (args[0] || '').toLowerCase() === 'replace';
      await refreshGroups().catch(() => {});
      const buf = await download(msg, info);
      const parsed = parseCsv(buf.toString('utf8'));
      if (parsed.error) return reply(chatJid, parsed.error);
      const plan = planLinks(parsed.pairs);
      const title = `CSV import${replaceAll ? ' (REPLACE: all current links will be removed first)' : ''}\nColumns used: "${parsed.columns.client}" → "${parsed.columns.line}"`;
      const { text: preview, freshCount } = previewText(plan, title);
      if (!freshCount && !replaceAll) return reply(chatJid, `${preview}\n\nNothing new to link.`);
      return askConfirm(chatJid, preview, () => {
        const n = applyLinks(replaceAll ? plan.add : plan.add.filter((a) => !a.exists), replaceAll);
        return `Import done. ${n} link(s) saved${plan.problems.length ? `, ${plan.problems.length} row(s) skipped` : ''}.`;
      });
    }

    case '/status': {
      const now = Date.now();
      const lines = q.allPending.all().map((p) => `${groupLabel(p.client_jid)} — waiting ${Math.round((now - p.since) / 60000)} min`);
      return reply(chatJid, lines.length ? `*Waiting for a reply*\n${lines.join('\n')}` : 'No client is waiting.');
    }

    case '/adminhere': {
      if (!chatJid.endsWith('@g.us')) return reply(chatJid, 'Send /adminhere inside the group you want as admin group.');
      const g = ensureGroup(chatJid);
      return askConfirm(chatJid, `Make ${label(g)} an admin group? Anyone in it will be able to change links.`, () => {
        q.setAdmin.run(1, chatJid);
        q.delAllLinksOf.run(chatJid, chatJid);
        return `${label(g)} is now an admin group. Type /help`;
      });
    }

    case '/adminremove':
      q.setAdmin.run(0, chatJid);
      return reply(chatJid, 'This group is no longer an admin group.');

    default:
      return reply(chatJid, 'Unknown command. Type /help');
  }
}

// ---------- Edits, deletes, disappearing messages, reactions ----------
// Types that are never real user messages: ignore silently (never forward a placeholder)
const SKIP_TYPES = new Set([
  'senderKeyDistributionMessage', 'messageContextInfo',
  'keepInChatMessage', 'pinInChatMessage',
  'albumMessage', // header only: the photos/videos arrive as separate messages
]);
// Encrypted or stand-in types we cannot read: forward nothing, but log them so we can see if they occur
const UNREADABLE_TYPES = new Set([
  'encReactionMessage', 'encCommentMessage', 'encEventResponseMessage', 'pollUpdateMessage', 'placeholderMessage',
]);
// Real user content we cannot copy: only these get the "please check the original group" placeholder
const PLACEHOLDER_OK = new Set([
  'contactMessage', 'contactsArrayMessage', 'pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3',
  'liveLocationMessage', 'eventMessage', 'groupInviteMessage',
]);
const isForwardable = (type) =>
  type === 'conversation' || type === 'extendedTextMessage' || type === 'locationMessage' || !!MEDIA[type] || PLACEHOLDER_OK.has(type);

function logUnknownType(chat, type) {
  if (!chat.endsWith('@g.us')) return;
  console.log(`Unknown message type: ${type} in ${label(ensureGroup(chat))}`);
  q.log.run(Date.now(), chat, '', 'WhatsApp', 'unknown_type', type);
}
const EDITED_PREFIX = '✏️ Edited message: ';

function copyKinds(info, count) {
  if (info.type === 'audioMessage' || info.type === 'stickerMessage' || info.type === 'ptvMessage') return count > 1 ? ['label', 'media'] : ['media'];
  if (MEDIA[info.type]) return ['media'];
  return ['text'];
}

// Remember "original message -> the copies the bot posted", so edits, deletes and reactions can find them
function recordCopies(msg, info, direction, copyChat, ids) {
  try {
    const kinds = copyKinds(info, ids.length);
    const now = Date.now();
    ids.forEach((id, i) => q.addMap.run(msg.key.remoteJid, msg.key.id, msg.key.participant || null, copyChat, id, direction, kinds[i] || 'text', info.text || '', now));
  } catch (e) {
    console.error('Could not remember copy:', e.message);
  }
}

const labelled = (labelText, t) => (labelText ? `${labelText}\n${t || ''}`.trim() : t || '');
const ownKey = (chat, id) => ({ remoteJid: chat, id, fromMe: true });
const shorten = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t);

async function handleSyncEvent(msg, info) {
  const chat = msg.key.remoteJid;
  if (!chat.endsWith('@g.us') || msg.key.fromMe) return;
  const group = ensureGroup(chat);
  if (group.is_admin) return;
  if (info.type === 'reactionMessage') return handleReaction(msg, chat, info.inner);
  const pm = info.inner;
  const T = proto.Message.ProtocolMessage.Type;
  if (pm.type === T.MESSAGE_EDIT || pm.type === T.REVOKE) {
    // WhatsApp sometimes delivers the same edit/delete event twice (also after a restart): act on it once
    try { if (inbox && msg.key.id && !inbox.firstSight(chat, msg.key.id)) return; } catch (e) { console.error('[inbox]', e.message); }
  }
  if (pm.type === T.MESSAGE_EDIT) return handleEdit(msg, chat, group, pm);
  if (pm.type === T.REVOKE) return handleRevoke(msg, chat, group, pm);
  if (pm.type === T.EPHEMERAL_SETTING) return onEphemeral(chat, Number(pm.ephemeralExpiration || 0), true);
  // every other protocol type (security, history sync, key share, ...): ignore
}

async function handleEdit(msg, chat, group, pm) {
  try {
    const e = pm.editedMessage ? readMessage({ message: pm.editedMessage }) : null;
    if (pm.key?.id && e) history.recordEdit({ chat, targetId: pm.key.id, text: e.text });
  } catch (e) { console.error('[history]', e.message); }
  if (!SETTINGS.syncEdits) return;
  const origId = pm.key?.id;
  const edited = pm.editedMessage ? readMessage({ message: pm.editedMessage }) : null;
  if (!origId || !edited) return;
  // the original is still waiting in the delivery queue: make it carry the new text
  try {
    if (inbox) inbox.amend(chat, origId, (m) => {
      const c = normalizeMessageContent(m.message) || {};
      if (c.conversation !== undefined) c.conversation = edited.text;
      else if (c.extendedTextMessage) c.extendedTextMessage.text = edited.text;
      else for (const k of ['imageMessage', 'videoMessage', 'documentMessage']) if (c[k]) c[k].caption = edited.text;
    });
  } catch (e) { console.error('[inbox]', e.message); }
  const rows = q.mapByOriginal.all(chat, origId).filter((r) => r.kind !== 'label');
  if (!rows.length) return;

  const now = Date.now();
  const sender = msg.pushName || 'Client';
  const done = new Set();      // chats where an edit worked
  const fallback = new Map();  // chat -> first row that needs the "Edited message" post
  for (const row of rows) {
    const fresh = now - row.created_at < SETTINGS.editWindowMinutes * 60000;
    const body = row.original_text.startsWith(EDITED_PREFIX) ? EDITED_PREFIX + edited.text : edited.text;
    // Baileys 6.7 cannot change only a media caption (it would have to upload the media again),
    // so captioned media always uses the fallback post.
    if (row.kind === 'text' && fresh) {
      try {
        const text = row.direction === 'to_line' ? labelled(forwardLabel(group, sender), body) : body;
        await enqueueSend(row.copy_chat, { text, edit: ownKey(row.copy_chat, row.copy_id) });
        q.setMapText.run(body, row.copy_chat, row.copy_id);
        done.add(row.copy_chat);
        continue;
      } catch (e) {
        console.error(`Edit in ${groupLabel(row.copy_chat)} failed:`, e.message);
      }
    }
    if (!fallback.has(row.copy_chat)) fallback.set(row.copy_chat, row);
  }
  for (const [copyChat, row] of fallback) {
    if (done.has(copyChat)) continue;
    try {
      const text = EDITED_PREFIX + edited.text;
      const sent = await enqueueSend(copyChat, { text: row.direction === 'to_line' ? labelled(forwardLabel(group, sender), text) : text });
      const id = sent?.key?.id;
      if (id) {
        q.addMap.run(row.original_chat, row.original_id, row.original_participant, copyChat, id, row.direction, 'text', text, Date.now());
        if (row.direction === 'to_line') q.addForward.run(id, chat, Date.now());
      }
    } catch (e) {
      console.error(`Edited-message post in ${groupLabel(copyChat)} failed:`, e.message);
    }
  }
  q.log.run(now, chat, rows[0].copy_chat, sender, 'edit', edited.text);
}

async function handleRevoke(msg, chat, group, pm) {
  const origId = pm.key?.id;
  if (!origId) return;
  try { history.recordDelete({ chat, targetId: origId }); } catch (e) { console.error('[history]', e.message); }
  // the original is still waiting in the delivery queue: deleted before it was sent, so never send it
  try {
    const isClientChat = q.linesForClient.all(chat).length > 0;
    if (inbox && (isClientChat ? SETTINGS.clientDeleteMode !== 'ignore' : SETTINGS.syncDeveloperDeletes)) inbox.cancel(chat, origId);
  } catch (e) { console.error('[inbox]', e.message); }
  const rows = q.mapByOriginal.all(chat, origId);
  if (!rows.length) return;
  const now = Date.now();
  const sender = msg.pushName || 'Client';
  const sendDelete = (r) => enqueueSend(r.copy_chat, { delete: ownKey(r.copy_chat, r.copy_id) });

  const toLine = rows.filter((r) => r.direction === 'to_line');
  if (toLine.length && SETTINGS.clientDeleteMode !== 'ignore') {
    if (SETTINGS.clientDeleteMode === 'delete') {
      for (const r of toLine) {
        try { await sendDelete(r); q.delMapCopy.run(r.copy_chat, r.copy_id); }
        catch (e) { console.error(`Delete in ${groupLabel(r.copy_chat)} failed:`, e.message); }
      }
    } else {
      const original = (toLine.map((r) => r.original_text).find(Boolean) || '').replace(EDITED_PREFIX, '');
      const text = original ? shorten(original, 300) : '[media]';
      for (const lineJid of new Set(toLine.map((r) => r.copy_chat))) {
        try { await reply(lineJid, labelled(forwardLabel(group, sender), `🗑 Client deleted this message: ${text}`)); }
        catch (e) { console.error(`Delete notice to ${groupLabel(lineJid)} failed:`, e.message); }
      }
    }
    q.log.run(now, chat, toLine[0].copy_chat, sender, 'delete', toLine[0].original_text);
  }

  const toClient = rows.filter((r) => r.direction === 'to_client');
  if (toClient.length && SETTINGS.syncDeveloperDeletes) {
    let failed = false;
    for (const r of toClient) {
      try { await sendDelete(r); q.delMapCopy.run(r.copy_chat, r.copy_id); }
      catch (e) { failed = true; console.error(`Delete in ${groupLabel(r.copy_chat)} failed:`, e.message); }
    }
    if (failed) {
      await reply(chat, `⚠ Could not delete your message in ${groupLabel(toClient[0].copy_chat)}. Please ask an admin to remove it.`).catch(() => {});
    }
    q.log.run(now, chat, toClient[0].copy_chat, sender, 'delete', toClient[0].original_text);
  }
}

// Disappearing messages: arrive as a protocol message and/or a groups.update event
const ephKnown = new Map();    // group jid -> last seen duration (seconds)
const ephNotified = new Map(); // "jid:seconds" -> time of the last notice

function durationText(s) {
  if (s === 86400) return '24 hours';
  if (s === 604800) return '7 days';
  if (s === 7776000) return '90 days';
  return `${Math.max(1, Math.round(s / 86400))} days`;
}

// `certain` = a real change event. groups.update is also sent with the current value on every group refresh,
// so from there only a change from a known earlier value counts.
async function onEphemeral(chat, seconds, certain) {
  const prev = ephKnown.get(chat);
  ephKnown.set(chat, seconds);
  if (!certain && (prev === undefined || prev === seconds)) return;
  if (!SETTINGS.notifyDisappearing || !chat.endsWith('@g.us')) return;
  const group = q.getGroup.get(chat);
  if (!group || group.is_admin) return;
  const lines = q.linesForClient.all(chat).map((r) => r.line_jid);
  if (!lines.length) return;
  const now = Date.now();
  const key = `${chat}:${seconds}`;
  if (now - (ephNotified.get(key) || 0) < 60000) return; // same change reported twice
  ephNotified.set(key, now);
  const text = seconds > 0
    ? `⚠ ${label(group)} turned on disappearing messages (${durationText(seconds)})`
    : `ℹ ${label(group)} turned off disappearing messages`;
  for (const line of lines) {
    try { await reply(line, text); } catch (e) { console.error(`Disappearing notice to ${groupLabel(line)} failed:`, e.message); }
  }
  q.log.run(now, chat, lines[0], 'WhatsApp', 'disappearing', text);
}

async function handleReaction(msg, chat, reaction) {
  const id = reaction?.key?.id;
  if (!id) return;
  const row = q.mapByCopy.get(chat, id);
  if (!row || row.kind === 'label') return;
  const enabled = row.direction === 'to_client' ? SETTINGS.mirrorClientReactions : SETTINGS.mirrorLineReactions;
  if (!enabled) return;
  const emoji = reaction.text || '';
  const key = { remoteJid: row.original_chat, id: row.original_id, fromMe: false };
  if (row.original_participant) key.participant = row.original_participant;
  await enqueueSend(row.original_chat, { react: { text: emoji, key } });
  q.log.run(Date.now(), chat, row.original_chat, msg.pushName || 'Someone', 'reaction', emoji);
}

// ---------- Reading encrypted edits (newer WhatsApp) ----------
// The new text is encrypted with a secret that came with the ORIGINAL message.
// Key = HKDF-SHA256(secret, salt = 32 zero bytes, info = messageId + originalSender + editor + "Message Edit"), AES-256-GCM.
// Same method as Baileys 7's decryptMessageAddon.
function getMessageSecret(message) {
  const s = message?.messageContextInfo?.messageSecret || normalizeMessageContent(message)?.messageContextInfo?.messageSecret;
  if (!s) return null;
  const b = Buffer.from(s);
  return b.length === 32 ? b : null;
}

// Remember the secret of a message the bot forwarded, so its later edits can be read
function rememberSecret(msg, chat) {
  const secret = getMessageSecret(msg.message);
  if (!secret) return;
  const alt = [msg.key.participantPn, msg.key.participantLid].filter(Boolean).join(',') || null;
  q.addSecret.run(chat, msg.key.id, msg.key.participant || null, alt, secret, Date.now());
}

function senderForms(...values) {
  const out = new Set();
  for (const v of values.flatMap((x) => (x ? String(x).split(',') : []))) {
    out.add(v);
    try {
      const n = jidNormalizedUser(v);
      if (n) out.add(n);
    } catch (_) { /* not a valid id */ }
  }
  return [...out];
}

// Returns the edited text, or null if it can't be read
function decryptEditText(msg, chat, targetId) {
  const stored = q.getSecret.get(chat, targetId);
  const se = (normalizeMessageContent(msg.message) || {}).secretEncryptedMessage;
  if (!stored || !se?.encPayload || !se?.encIv) return null;
  const payload = Buffer.from(se.encPayload);
  const iv = Buffer.from(se.encIv);
  if (iv.length !== 12 || payload.length < 17) return null;
  const originals = senderForms(stored.participant, stored.participant_alt);
  const editors = senderForms(msg.key.participant, msg.key.participantPn, msg.key.participantLid);
  for (const o of originals) {
    for (const a of editors) {
      try {
        const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(stored.secret), Buffer.alloc(32), Buffer.from(targetId + o + a + 'Message Edit'), 32));
        const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
        d.setAuthTag(payload.subarray(payload.length - 16));
        const plain = Buffer.concat([d.update(payload.subarray(0, payload.length - 16)), d.final()]);
        const decoded = proto.Message.decode(plain);
        const edited = decoded.protocolMessage?.editedMessage || decoded;
        const e = normalizeMessageContent(edited) || {};
        const t = e.conversation || e.extendedTextMessage?.text || e.imageMessage?.caption ||
          e.videoMessage?.caption || e.documentMessage?.caption || '';
        return t || null;
      } catch (_) { /* wrong sender pair, try the next one */ }
    }
  }
  return null;
}

// Newer WhatsApp apps send edits encrypted (secretEncryptedMessage). Baileys 6.7 cannot decrypt the new text,
// so we only tell people that the message changed. At most one notice per message per 5 minutes.
const encEditNoticed = new Map(); // "chat:id" -> time of the last notice
async function handleSecretEncrypted(msg, info) {
  const chat = msg.key.remoteJid;
  const s = info.inner;
  if (!(Number(s.secretEncType) === 2 || s.secretEncType === 'MESSAGE_EDIT')) return; // only MESSAGE_EDIT
  if (!chat.endsWith('@g.us') || msg.key.fromMe) return;
  const group = ensureGroup(chat);
  const targetId = s.targetMessageKey?.id;
  if (group.is_admin || !targetId) return;
  const rows = q.mapByOriginal.all(chat, targetId).filter((r) => r.kind !== 'label');
  if (!rows.length) return;
  const text = decryptEditText(msg, chat, targetId);
  if (text) return handleEdit(msg, chat, group, { key: { id: targetId }, editedMessage: { conversation: text } });
  try { history.recordEdit({ chat, targetId, text: null }); } catch (e) { console.error('[history]', e.message); }
  const now = Date.now();
  const key = `${chat}:${targetId}`;
  if (now - (encEditNoticed.get(key) || 0) < 5 * 60000) return;
  encEditNoticed.set(key, now);
  if (encEditNoticed.size > 5000) encEditNoticed.clear();
  const sender = msg.pushName || 'Client';

  // quote a message so people can see which one changed; fall back to a plain message if that fails
  const send = async (jid, text, quotedKey, quotedText) => {
    const quoted = { key: quotedKey, message: { conversation: quotedText || '[media]' } };
    try { return await enqueueSend(jid, { text }, { quoted }); } catch (_) { return enqueueSend(jid, { text }); }
  };

  const toLine = rows.filter((r) => r.direction === 'to_line');
  for (const lineJid of new Set(toLine.map((r) => r.copy_chat))) {
    const row = toLine.find((r) => r.copy_chat === lineJid);
    try {
      const text = labelled(forwardLabel(group, sender), '✏️ Client edited this message. Open the client group to see the new text.');
      const sent = await send(lineJid, text, ownKey(lineJid, row.copy_id), shorten(row.original_text.replace(EDITED_PREFIX, ''), 300));
      const id = sent?.key?.id;
      if (id) { // 'label' kind: replies to it reach the client, but later edits/reactions never target it
        q.addMap.run(row.original_chat, row.original_id, row.original_participant, lineJid, id, 'to_line', 'label', row.original_text, Date.now());
        q.addForward.run(id, chat, Date.now());
      }
    } catch (e) {
      console.error(`Edit notice to ${groupLabel(lineJid)} failed:`, e.message);
    }
  }

  const own = rows.find((r) => r.direction === 'to_client');
  if (own) {
    try {
      await send(chat, '⚠ Your edit can\'t be copied to the client group automatically. Delete the reply and send it again if the change matters.',
        { remoteJid: chat, id: targetId, fromMe: false, ...(own.original_participant ? { participant: own.original_participant } : {}) },
        shorten(own.original_text.replace(EDITED_PREFIX, ''), 300));
    } catch (e) {
      console.error('Edit warning failed:', e.message);
    }
  }
  q.log.run(now, chat, rows[0].copy_chat, sender, 'edit', '[encrypted edit]');
}

// ---------- Message routing ----------
async function onMessage(msg, ctx) { // ctx is set when the message comes from the guaranteed-forwarding inbox
  const chat = msg.key.remoteJid;
  if (!chat || chat === 'status@broadcast') return;
  if (msg.key.fromMe && ownSentIds.has(msg.key.id)) return; // the bot's own sends

  const info = readMessage(msg);
  if (!info) return;
  if (SKIP_TYPES.has(info.type)) return;
  if (UNREADABLE_TYPES.has(info.type)) return logUnknownType(chat, info.type);
  if (info.type === 'secretEncryptedMessage') return handleSecretEncrypted(msg, info);
  if (info.type === 'protocolMessage' || info.type === 'reactionMessage') return handleSyncEvent(msg, info);
  if (!isForwardable(info.type)) return logUnknownType(chat, info.type); // never forward a placeholder for unknown types

  const isGroup = chat.endsWith('@g.us');
  const group = isGroup ? ensureGroup(chat) : null;
  const isController = msg.key.fromMe || !!group?.is_admin;

  // YES / NO answers and commands
  if (isController) {
    const t = info.text.trim().toLowerCase();
    if (['yes', 'y', 'no', 'n'].includes(t) && confirmations.has(chat)) {
      return handleConfirmAnswer(chat, t.startsWith('y') ? 'yes' : 'no');
    }
    if (t.startsWith('/')) return handleCommand(chat, info.text, msg, info);
  }

  if (!isGroup || group.is_admin) return;
  if (msg.key.fromMe) return; // someone typing on the bot phone in a group: leave it alone

  // 1) Message in a CLIENT group -> forward to every linked service line
  const lines = q.linesForClient.all(chat).map((r) => r.line_jid);
  if (lines.length) {
    const sender = msg.pushName || 'Client';
    const now = Date.now();
    // download media once; if it fails here, copyTo tries again per line instead of dropping the whole message
    const buffer = MEDIA[info.type] ? await download(msg, info).catch((e) => { console.error('Media download failed, will retry per line:', e.message); return null; }) : null;
    const failed = [];
    for (const line of lines) {
      if (ctx && ctx.isDone(line)) continue; // this line already got it on an earlier attempt
      try {
        const ids = await copyTo(line, msg, info, forwardLabel(group, sender), buffer);
        for (const id of ids) q.addForward.run(id, chat, now);
        recordCopies(msg, info, 'to_line', line, ids);
        rememberSecret(msg, chat);
        q.log.run(now, chat, line, sender, info.type, info.text);
        if (ctx) ctx.markDone(line);
      } catch (e) {
        console.error(`Forward ${label(group)} -> ${groupLabel(line)} failed:`, e.message);
        // media that can never be downloaded (expired): after many tries tell the line instead of blocking the chat forever
        if (ctx && ctx.attempts >= 12 && MEDIA[info.type] && /download|media|410|404|expired|decrypt|reupload/i.test(e.message)) {
          try {
            await enqueueSend(line, { text: labelled(forwardLabel(group, sender), `⚠ A ${MEDIA[info.type]} could not be downloaded from WhatsApp. Please check the original group.`) });
            ctx.markDone(line); continue;
          } catch (_) { /* fall through: retry */ }
        }
        failed.push(e);
      }
    }
    if (!failed.length) { try { history.recordIncoming({ chat, group, msg, info, buffer }); } catch (e) { console.error('[history]', e.message); } }
    q.setPending.run(chat, now, now + SETTINGS.replyTimeoutMinutes * 60000);
    if (ctx && failed.length) throw failed[0]; // the inbox retries the lines that failed, later, with backoff
    return;
  }

  // 2) Swipe-reply in a SERVICE LINE -> send to the client group
  if (info.quotedId) {
    const fwd = q.getForward.get(info.quotedId);
    if (!fwd) return; // reply to something else: internal chat, ignore
    if (!q.isLinked.get(fwd.client_jid, chat)) {
      return reply(chat, 'Not sent: that client group is no longer linked to this service line.');
    }
    const ids = await copyTo(fwd.client_jid, msg, info, null);
    recordCopies(msg, info, 'to_client', fwd.client_jid, ids);
    rememberSecret(msg, chat);
    try { history.recordOutgoing({ clientChat: fwd.client_jid, line: chat, msg, info, sentIds: ids }); } catch (e) { console.error('[history]', e.message); }
    q.clearPending.run(fwd.client_jid);
    q.log.run(Date.now(), chat, fwd.client_jid, msg.pushName || 'Service line', info.type, info.text);
    if (!ids.length) return reply(chat, 'Could not deliver that message type to the client.');

    if (SETTINGS.notifyOtherLines) {
      const others = q.linesForClient.all(fwd.client_jid).map((r) => r.line_jid).filter((j) => j !== chat);
      const preview = info.text ? `: ${info.text.slice(0, 200)}` : '';
      for (const o of others) {
        reply(o, `✓ ${groupLabel(fwd.client_jid)} was answered by ${groupLabel(chat)}${preview}`).catch(() => {});
      }
    }
  }
  // Anything else in a service line is internal and stays there.
}

// ---------- 10-minute timer ----------
async function checkTimers() {
  if (!state.connected) return;
  if (!SETTINGS.defaultMessageEnabled) {
    q.duePending.all(Date.now()).forEach((p) => q.clearPending.run(p.client_jid));
    return;
  }
  const now = Date.now();
  for (const p of q.duePending.all(now)) {
    q.clearPending.run(p.client_jid);
    const last = q.getDefault.get(p.client_jid);
    if (last && now - last.sent_at < SETTINGS.defaultCooldownMinutes * 60000) continue;
    try {
      const sentDefault = await reply(p.client_jid, SETTINGS.defaultMessage);
      try { history.recordBotMessage({ chat: p.client_jid, text: SETTINGS.defaultMessage, sentId: sentDefault?.key?.id }); } catch (e) { console.error('[history]', e.message); }
      q.setDefault.run(p.client_jid, now);
      q.log.run(now, 'bot', p.client_jid, 'bot', 'default', SETTINGS.defaultMessage);
    } catch (e) {
      console.error('Default message failed:', e.message);
    }
  }
}
setInterval(() => checkTimers().catch((e) => console.error('Timer error:', e.message)), 20000);

// Once a day: forget original -> copy records older than messageMapDays
const pruneMessageMap = () => {
  q.pruneMap.run(Date.now() - SETTINGS.messageMapDays * 86400000);
  q.cleanSecrets.run(Date.now() - SETTINGS.messageMapDays * 86400000);
};
pruneMessageMap();
setInterval(pruneMessageMap, 86400000).unref();

// ---------- Guaranteed forwarding (features/inbox): messages that must reach a group are saved first, retried until delivered ----------
let inbox = null;
try {
  if (process.env.INBOX_ENABLED !== 'false') {
    const { BufferJSON } = require('@whiskeysockets/baileys');
    inbox = require('./features/inbox').createInbox({
      db: require('./db').db, isConnected: () => state.connected, handle: (m, ctx) => onMessage(m, ctx),
      serialize: (m) => JSON.stringify({ ...m, messageTimestamp: Number(m.messageTimestamp) || undefined }, BufferJSON.replacer),
      deserialize: (raw) => JSON.parse(raw, BufferJSON.reviver),
      baseMs: Number(process.env.INBOX_BASE_MS) || 2000, tickMs: Number(process.env.INBOX_TICK_MS) || 1000,
    });
    inbox.start();
    inbox.cleanup();
    setInterval(() => { try { inbox.cleanup(); } catch (_) { /* ignore */ } }, 86400000).unref();
  }
} catch (e) { console.error('[inbox] disabled:', e.message); inbox = null; }

// Is this a message the bot must forward (client message in a linked group, or a swipe-reply to a forwarded message)?
function inboxWants(m) {
  if (!inbox) return false;
  try {
    const chat = m.key && m.key.remoteJid;
    if (!chat || !chat.endsWith('@g.us') || m.key.fromMe) return false;
    const info = readMessage(m);
    if (!info || !isForwardable(info.type)) return false;
    const group = ensureGroup(chat);
    if (group.is_admin) return false;
    if (q.linesForClient.all(chat).length) return true;
    return !!(info.quotedId && q.getForward.get(info.quotedId));
  } catch (_) { return false; }
}

// ---------- Connection ----------
let generation = 0; // ignore events from old connections after a restart

async function start() {
  const myGen = ++generation;
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const latest = await fetchLatestBaileysVersion().catch(() => null);

  sock = makeWASocket({
    ...(latest?.version ? { version: latest.version } : {}),
    auth: authState,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      state.qr = qr;
      console.log('\nScan the QR code on the web page, or this one: WhatsApp → Linked devices → Link a device\n');
      qrcodeTerminal.generate(qr, { small: true });
    }
    if (connection === 'open') {
      try { if (inbox) inbox.kick(); } catch (_) { /* ignore */ }
      state.qr = null;
      state.connected = true;
      state.me = sock.user?.id || null;
      state.since = Date.now();
      state.lastError = null;
      console.log('Connected as', state.me);
      try {
        const all = await refreshGroups();
        console.log(`In ${Object.keys(all).length} groups.`);
      } catch (e) {
        console.error('Could not load groups:', e.message);
      }
    }
    if (connection === 'close') {
      if (myGen !== generation) return; // an old connection closing after a reset
      state.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      state.lastError = `Disconnected (code ${code || 'unknown'})`;
      if (code === DisconnectReason.loggedOut) {
        console.error('Logged out from the phone. Use "Reset login" on the web page (or delete the auth folder) and scan again.');
        state.lastError = 'Logged out. Click "Reset login" and scan a new QR code.';
        return;
      }
      console.log('Connection closed, reconnecting in 3s… (reason', code, ')');
      setTimeout(start, 3000);
    }
  });

  sock.ev.on('groups.upsert', (groups) => groups.forEach((g) => ensureGroup(g.id, g.subject)));
  sock.ev.on('groups.update', (updates) => updates.forEach((u) => u.subject && ensureGroup(u.id, u.subject)));
  sock.ev.on('groups.update', (updates) => updates.forEach((u) => {
    if ('ephemeralDuration' in u) onEphemeral(u.id, Number(u.ephemeralDuration || 0), false).catch((e) => console.error('Disappearing error:', e.message));
  }));

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
        if (inboxWants(m)) { // saved first, forwarded by the inbox worker (retried until delivered)
          try { inbox.add(m, 'forward'); continue; } catch (e) { console.error('[inbox] could not save the message, forwarding directly:', e.message); }
        }
        await onMessage(m);
      } catch (e) {
        console.error('Message error:', e.message);
      }
    }
  });
}

// Used by the web page's "Reset login" button
async function resetLogin() {
  const fs = require('fs');
  generation++; // stop the old connection from reconnecting
  try { await sock?.logout(); } catch (_) { /* already logged out */ }
  try { sock?.end?.(); } catch (_) {}
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  state.connected = false;
  state.qr = null;
  setTimeout(start, 1000);
}

module.exports = { state, refreshGroups: () => refreshGroups(), resetLogin, SETTINGS, history, queue: sendQueue, inbox, groupName: (jid) => { try { return groupLabel(jid); } catch (_) { return jid; } } };

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));

start();
require('./web').startWeb(module.exports);
