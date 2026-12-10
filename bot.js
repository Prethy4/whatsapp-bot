// WhatsApp group bridge — client groups <-> service lines
// Client group message -> every linked service line (exact message, labelled)
// Service line swipe-replies the forwarded message -> reply goes to that client group
// No reply within replyTimeoutMinutes -> default message in the client group
//
// Commands: from the bot phone itself (e.g. "Message yourself"), or anyone in an admin group.
// Web page (QR login, status, CSV import): see web.js and README.md

require('dotenv').config();
const logs = require('./logger');
const log = logs.patchConsole('bot'); // every console.* line now has a timestamp + level
logs.installCrashHandlers(log);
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
  Browsers,
} = require('@whiskeysockets/baileys');
const { q, ensureGroup, label, groupLabel, findGroup, planLinks, applyLinks, parseCsv, linkSummary, groupRole } = require('./db');

// ---------- Settings (edit here) ----------
const SETTINGS = {
  replyTimeoutMinutes: 10,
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
};

const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn', timestamp: pino.stdTimeFunctions.isoTime });
log.info(`Starting bot (pid ${process.pid}, node ${process.version}, auth=${AUTH_DIR}, db=${process.env.DB_PATH || 'default'})`);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { log.info(`Received ${sig}, shutting down`); process.exit(0); });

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

function enqueueSend(jid, content) {
  const p = queue.then(async () => {
    const sent = await sock.sendMessage(jid, content);
    if (sent?.key?.id) {
      ownSentIds.add(sent.key.id);
      if (ownSentIds.size > 5000) ownSentIds.clear();
    }
    await new Promise((r) => setTimeout(r, SETTINGS.sendDelayMs));
    return sent;
  });
  queue = p.catch(() => {});
  return p;
}

const reply = (jid, text) => enqueueSend(jid, { text });

// ---------- Reading messages ----------
function readMessage(msg) {
  const content = normalizeMessageContent(msg.message);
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
};

const download = (msg, info) =>
  downloadMediaMessage({ key: msg.key, message: info.content }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });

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

// ---------- Message routing ----------
async function onMessage(msg) {
  const chat = msg.key.remoteJid;
  if (!chat || chat === 'status@broadcast') return;
  if (msg.key.fromMe && ownSentIds.has(msg.key.id)) return; // the bot's own sends

  const info = readMessage(msg);
  if (!info) { log.debug(`Ignored unsupported message in ${chat}`); return; }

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
    const buffer = MEDIA[info.type] ? await download(msg, info) : null; // download media once
    for (const line of lines) {
      try {
        const ids = await copyTo(line, msg, info, forwardLabel(group, sender), buffer);
        for (const id of ids) q.addForward.run(id, chat, now);
        q.log.run(now, chat, line, sender, info.type, info.text);
        log.info(`Forwarded ${info.type} from client ${label(group)} (sender: ${sender}) -> ${groupLabel(line)}`);
      } catch (e) {
        console.error(`Forward ${label(group)} -> ${groupLabel(line)} failed:`, e.message);
      }
    }
    q.setPending.run(chat, now, now + SETTINGS.replyTimeoutMinutes * 60000);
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
    q.clearPending.run(fwd.client_jid);
    q.log.run(Date.now(), chat, fwd.client_jid, msg.pushName || 'Service line', info.type, info.text);
    log.info(`Reply ${info.type} from ${groupLabel(chat)} -> client ${groupLabel(fwd.client_jid)} (delivered ${ids.length} part(s))`);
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
  return; // default message temporarily OFF
  if (!state.connected) return;
  const now = Date.now();
  for (const p of q.duePending.all(now)) {
    q.clearPending.run(p.client_jid);
    const last = q.getDefault.get(p.client_jid);
    if (last && now - last.sent_at < SETTINGS.defaultCooldownMinutes * 60000) continue;
    try {
      await reply(p.client_jid, SETTINGS.defaultMessage);
      q.setDefault.run(p.client_jid, now);
      log.info(`Reply timeout: sent default message to ${groupLabel(p.client_jid)}`);
      q.log.run(now, 'bot', p.client_jid, 'bot', 'default', SETTINGS.defaultMessage);
    } catch (e) {
      console.error('Default message failed:', e.message);
    }
  }
}
setInterval(() => checkTimers().catch((e) => console.error('Timer error:', e.message)), 20000);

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
      log.info('New QR code ready - scan it on the bot page (WhatsApp > Linked devices > Link a device)');
      if (process.env.LOG_QR === 'true') qrcodeTerminal.generate(qr, { small: true });
    }
    if (connection === 'open') {
      state.qr = null;
      state.connected = true;
      state.me = sock.user?.id || null;
      state.since = Date.now();
      state.lastError = null;
      log.info(`Connected to WhatsApp as ${state.me}`);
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
      log.warn(`WhatsApp connection closed: code=${code || 'unknown'} reason=${lastDisconnect?.error?.message || 'n/a'}`);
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

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try {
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
  log.warn('Reset login requested: logging out and deleting auth folder');
  generation++; // stop the old connection from reconnecting
  try { await sock?.logout(); } catch (_) { /* already logged out */ }
  try { sock?.end?.(); } catch (_) {}
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  state.connected = false;
  state.qr = null;
  setTimeout(start, 1000);
}

module.exports = { state, refreshGroups: () => refreshGroups(), resetLogin, SETTINGS };

start();
require('./web').startWeb(module.exports);
