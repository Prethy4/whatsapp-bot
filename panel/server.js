// Control panel: accounts + many isolated WhatsApp bots. The only public web entry point.
const logs = require('../logger');
const log = logs.make('panel');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const cfg = require('./config');
const { db, botDir, insertBot, neon } = require('./db');
const sup = require('./supervisor');
const pages = require('./pages');
const { normalizePhone, BOT_ID_RE } = require('./util');

const SESSION_MS = 7 * 24 * 3600 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const app = express();
app.disable('x-powered-by');
if (cfg.TRUST_PROXY) app.set('trust proxy', 1);
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Health check for Docker / Dokploy (no auth, not logged). Verifies the database answers.
app.get('/healthz', (_req, res) => {
  try { db.prepare('SELECT 1').get(); res.json({ ok: true, uptime: Math.round(process.uptime()) }); }
  catch (e) { log.error('healthcheck failed:', e); res.status(503).json({ ok: false }); }
});

// Access log: one line per request (method, path, status, time, ip, user)
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => log.info(`${req.method} ${req.path} -> ${res.statusCode} ${Date.now() - t}ms ip=${req.ip} user=${req.user ? req.user.id : '-'}`));
  next();
});

// ---------- helpers ----------
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const setCookie = (res, name, value, maxAgeMs) =>
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax${cfg.SECURE_COOKIES ? '; Secure' : ''}${maxAgeMs !== undefined ? `; Max-Age=${Math.floor(maxAgeMs / 1000)}` : ''}`);
const clearCookie = (res, name) => setCookie(res, name, '', 0);

const html = (res, body, status = 200) => res.status(status).set('Cache-Control', 'no-store').type('html').send(body);
const notFound = (req, res) => (req.path.startsWith('/api/')
  ? res.status(404).json({ error: 'Not found' })
  : html(res, pages.messagePage('Not found', 'That page does not exist.'), 404));

function createSession(res, userId) {
  const id = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').run(id, userId, Date.now() + SESSION_MS);
  setCookie(res, 'sid', id, SESSION_MS);
}

// ---------- security headers, CSRF, session ----------
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  next();
});

// Every POST must come from this panel's own host (Origin or Referer)
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const src = req.headers.origin || req.headers.referer;
  let ok = false;
  try { ok = !!src && new URL(src).host === req.headers.host; } catch (_) {}
  if (ok) return next();
  log.warn(`CSRF/origin check failed: ${req.method} ${req.path} origin=${req.headers.origin || '-'} referer=${req.headers.referer || '-'} host=${req.headers.host} (behind a proxy? set PANEL_TRUST_PROXY=true and forward the Host header)`);
  res.status(403);
  return req.path.startsWith('/api/') ? res.json({ error: 'Forbidden (bad origin)' }) : html(res, pages.messagePage('Forbidden', 'This request did not come from the panel.'), 403);
});

app.use((req, _res, next) => {
  req.cookies = parseCookies(req);
  const sid = req.cookies.sid;
  req.user = null;
  if (sid && /^[0-9a-f]{64}$/.test(sid)) {
    const s = db.prepare('SELECT * FROM sessions WHERE id = ? AND expires_at > ?').get(sid, Date.now());
    if (s) req.user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id) || null;
  }
  next();
});

const requireUser = (req, res, next) => {
  if (req.user) return next();
  if (req.originalUrl.startsWith('/api/')) return res.status(401).json({ error: 'Please log in' });
  return res.redirect('/auth/login');
};

// Ownership check: the bot must belong to the logged-in user, otherwise 404
function ownedBot(req, id) {
  if (!req.user || !BOT_ID_RE.test(String(id))) return null;
  return db.prepare('SELECT * FROM bots WHERE id = ? AND user_id = ?').get(id, req.user.id) || null;
}

// ---------- rate limit ----------
const failCount = (key) => db.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE key = ? AND at > ?').get(key, Date.now() - WINDOW_MS).n;
const addFail = (...keys) => keys.forEach((k) => db.prepare('INSERT INTO login_attempts (key, at) VALUES (?,?)').run(k, Date.now()));

// ---------- sign up / log in ----------
app.get('/', (req, res) => res.redirect(req.user ? '/bots' : '/auth/login'));

const signupView = (res, v, errors, status = 200) =>
  html(res, pages.signupPage({ v, errors, cc: cfg.DEFAULT_COUNTRY_CODE }), status);

app.get('/auth/signup', (req, res) => (req.user ? res.redirect('/bots') : signupView(res, {}, {})));

app.post('/auth/signup', async (req, res) => {
  if (req.user) return res.redirect('/bots');
  const b = req.body || {};
  const v = { phone: b.phone, display_name: b.display_name, company: b.company, email: b.email, notes: b.notes };
  const errors = {};
  const phone = normalizePhone(b.phone, cfg.DEFAULT_COUNTRY_CODE);
  if (!phone) errors.phone = 'Enter a valid phone number with country code.';
  else if (db.prepare('SELECT 1 FROM users WHERE phone = ?').get(phone)) errors.phone = 'An account with this phone number already exists.';
  if (!String(b.display_name || '').trim()) errors.display_name = 'Bot / User Name is required.';
  if (b.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) errors.email = 'Enter a valid email address.';
  if (String(b.password || '').length < 8) errors.password = 'Use at least 8 characters.';
  else if (b.password !== b.password2) errors.password2 = 'Passwords do not match.';
  if (Object.keys(errors).length) return signupView(res, v, errors, 400);

  const hash = await bcrypt.hash(b.password, 12);
  const now = Date.now();
  let id;
  try {
    id = db.prepare('INSERT INTO users (phone, password_hash, display_name, company, email, notes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(phone, hash, b.display_name.trim(), (b.company || '').trim() || null, (b.email || '').trim() || null, (b.notes || '').trim() || null, now, now).lastInsertRowid;
  } catch (_) {
    return signupView(res, v, { phone: 'An account with this phone number already exists.' }, 400);
  }
  createSession(res, Number(id));
  log.info(`Signup: user ${id} phone=${phone}`);
  res.redirect('/bots');
});

app.get('/auth/login', (req, res) => (req.user ? res.redirect('/bots') : html(res, pages.loginPage())));

app.post('/auth/login', async (req, res) => {
  const b = req.body || {};
  const phone = normalizePhone(b.phone, cfg.DEFAULT_COUNTRY_CODE) || String(b.phone || '').replace(/\D/g, '').slice(0, 20);
  const keys = ['phone:' + phone, 'ip:' + req.ip];
  if (keys.some((k) => failCount(k) >= MAX_FAILS)) {
    log.warn(`Login blocked (rate limit): phone=${phone} ip=${req.ip}`);
    return html(res, pages.loginPage({ error: 'Too many failed attempts. Please try again in 15 minutes.', phone: b.phone }), 429);
  }
  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  const ok = await bcrypt.compare(String(b.password || ''), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    addFail(...keys);
    log.warn(`Login failed: phone=${phone} ip=${req.ip} reason=${user ? 'bad password' : 'unknown phone'}`);
    return html(res, pages.loginPage({ error: 'Phone number or password is incorrect.', phone: b.phone }), 401);
  }
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(keys[0]);
  createSession(res, user.id);
  log.info(`Login OK: user ${user.id} phone=${phone} ip=${req.ip}`);
  res.redirect('/bots');
});

app.post('/auth/logout', (req, res) => {
  if (req.user) log.info(`Logout: user ${req.user.id}`);
  if (req.cookies.sid) db.prepare('DELETE FROM sessions WHERE id = ?').run(req.cookies.sid);
  clearCookie(res, 'sid');
  clearCookie(res, 'active_bot');
  res.redirect('/auth/login');
});

// ---------- bots list ----------
app.get('/bots', requireUser, async (req, res) => {
  const bots = db.prepare('SELECT * FROM bots WHERE user_id = ? ORDER BY created_at').all(req.user.id);
  await Promise.all(bots.map((bot) => sup.refreshIfUnknown(bot))); // fresh bots: don't wait for the 10 s poll
  const items = await Promise.all(bots.map(async (bot) => {
    const st = sup.statusOf(bot);
    let info = null;
    if (st.key === 'connected') {
      try {
        const r = await sup.botFetch(bot, '/api/data', { timeout: 1500 });
        if (r.ok) { const d = await r.json(); info = { groups: d.groups.length, links: d.links.length }; }
      } catch (_) {}
    }
    return { bot, st, info };
  }));
  html(res, pages.botsPage(req.user, items, String(req.query.msg || '').slice(0, 200)));
});

app.get('/bots/new', requireUser, (req, res) => html(res, pages.newBotPage(req.user)));

app.post('/bots/new', requireUser, async (req, res) => {
  const b = req.body || {};
  const v = { name: b.name, wa_phone: b.wa_phone, notes: b.notes };
  const errors = {};
  const name = String(b.name || '').trim();
  const waPhone = normalizePhone(b.wa_phone, cfg.DEFAULT_COUNTRY_CODE);
  if (!name) errors.name = 'Give the bot a name.';
  if (name.length > 80) errors.name = 'Name is too long.';
  if (!waPhone) errors.wa_phone = 'Enter a valid WhatsApp number with country code.';
  else if (db.prepare('SELECT 1 FROM bots WHERE wa_phone = ?').get(waPhone)) errors.wa_phone = 'This WhatsApp number is already registered to a bot.';
  if (Object.keys(errors).length) return html(res, pages.newBotPage(req.user, { v, errors }), 400);

  let bot;
  try { bot = insertBot({ userId: req.user.id, name, waPhone, notes: (b.notes || '').trim() }); }
  catch (e) {
    if (e.code === 'PHONE_TAKEN') return html(res, pages.newBotPage(req.user, { v, errors: { wa_phone: 'This WhatsApp number is already registered to a bot.' } }), 400);
    throw e;
  }
  try { fs.mkdirSync(require('path').join(botDir(bot.id), 'auth'), { recursive: true }); }
  catch (e) {
    log.error(`Could not create folder for new bot ${bot.id}; rolling back:`, e);
    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id);
    return html(res, pages.newBotPage(req.user, { v, errors: { name: 'Server storage is not writable. Check the logs.' } }), 500);
  }
  log.info(`Bot created: ${bot.id} name="${name}" wa=${waPhone} port=${bot.internal_port} by user ${req.user.id}`);
  sup.start(bot.id);
  res.redirect(`/bots/${bot.id}/open`);
});

// ---------- one bot ----------
app.get('/bots/:id/open', requireUser, (req, res) => {
  const bot = ownedBot(req, req.params.id);
  if (!bot) return notFound(req, res);
  setCookie(res, 'active_bot', bot.id);
  res.redirect('/app');
});

for (const action of ['start', 'stop', 'restart']) {
  app.post(`/bots/:id/${action}`, requireUser, async (req, res) => {
    const bot = ownedBot(req, req.params.id);
    if (!bot) return notFound(req, res);
    log.info(`Bot ${action}: ${bot.id} (${bot.name}) by user ${req.user.id}`);
    if (action === 'stop') { db.prepare("UPDATE bots SET desired_state = 'stopped' WHERE id = ?").run(bot.id); await sup.stop(bot.id); }
    else {
      db.prepare("UPDATE bots SET desired_state = 'running' WHERE id = ?").run(bot.id);
      if (action === 'restart') await sup.restart(bot.id); else sup.start(bot.id);
    }
    res.redirect('/bots');
  });
}

app.get('/bots/:id/delete', requireUser, (req, res) => {
  const bot = ownedBot(req, req.params.id);
  if (!bot) return notFound(req, res);
  html(res, pages.deletePage(req.user, bot));
});

app.post('/bots/:id/delete', requireUser, async (req, res) => {
  const bot = ownedBot(req, req.params.id);
  if (!bot) return notFound(req, res);
  if (String((req.body || {}).confirm_name || '').trim() !== bot.name) {
    return html(res, pages.deletePage(req.user, bot, 'The name does not match. Nothing was deleted.'), 400);
  }
  log.warn(`Bot DELETED: ${bot.id} (${bot.name}) by user ${req.user.id}`);
  await sup.stop(bot.id);
  fs.rmSync(botDir(bot.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id);
  if (req.cookies.active_bot === bot.id) clearCookie(res, 'active_bot');
  res.redirect('/bots?msg=' + encodeURIComponent(`Deleted "${bot.name}".`));
});

// ---------- the bot's own page, through the panel ----------
function activeBot(req) {
  return ownedBot(req, req.cookies.active_bot);
}

app.get('/app', requireUser, async (req, res) => {
  const bot = activeBot(req);
  if (!bot) return res.redirect('/bots');
  const st = sup.statusOf(bot);
  if (!sup.isRunning(bot.id) || st.key === 'stopped' || st.key === 'restarting') return html(res, pages.stoppedPage(req.user, bot, st));
  try {
    const r = await sup.botFetch(bot, '/');
    if (!r.ok) throw new Error('bot answered ' + r.status);
    const page = (await r.text()).replace('<main>', () => '<main>' + pages.injectedBar(bot, st));
    html(res, page);
  } catch (_) {
    html(res, pages.stoppedPage(req.user, bot, { key: 'starting', label: 'Starting…', cls: 'wait' }) + '<script>setTimeout(function(){location.reload()},3000)</script>', 503);
  }
});

// Binary pass-through (PDF export, media files): streamed with the original headers. Same login + ownership checks as /api.
const { Readable } = require('stream');
async function proxyBinary(req, res, pathname, search) {
  const bot = activeBot(req);
  if (!bot) return res.status(404).json({ error: 'Not found' });
  if (!sup.isRunning(bot.id)) return res.status(503).json({ error: 'Bot is stopped' });
  try {
    const r = await sup.botFetch(bot, pathname + (search || ''), { timeout: 300000, redirect: 'manual' });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) return res.redirect(302, r.headers.get('location'));
    res.status(r.status).set('Cache-Control', 'no-store');
    for (const h of ['content-type', 'content-disposition']) if (r.headers.get(h)) res.set(h, r.headers.get(h));
    if (!r.body) return res.end();
    const stream = Readable.fromWeb(r.body);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (_) {
    if (!res.headersSent) res.status(503).json({ error: 'Bot is stopped' }); else res.destroy();
  }
}
app.get('/api/history/export', requireUser, (req, res) => proxyBinary(req, res, '/api/history/export', new URL(req.originalUrl, 'http://x').search));
app.get('/media/:id', requireUser, (req, res) => {
  if (!/^[0-9a-f]{18}$/.test(req.params.id)) return res.status(404).send('Not found');
  return proxyBinary(req, res, '/media/' + req.params.id, '');
});

app.use('/api', requireUser, express.json({ limit: '5mb' }), async (req, res) => {
  const bot = activeBot(req);
  if (!bot) return res.status(404).json({ error: 'No bot selected' });
  if (!sup.isRunning(bot.id)) return res.status(503).json({ error: 'Bot is stopped' });
  const url = new URL(req.originalUrl, 'http://x');
  if (!url.pathname.startsWith('/api/') || !['GET', 'POST'].includes(req.method)) return res.status(404).json({ error: 'Not found' });
  try {
    const r = await sup.botFetch(bot, url.pathname + url.search, {
      method: req.method,
      body: req.method === 'GET' ? undefined : (req.body || {}),
      timeout: 30000,
    });
    res.status(r.status).set('Cache-Control', 'no-store').type(r.headers.get('content-type') || 'application/json').send(await r.text());
  } catch (_) {
    res.status(503).json({ error: 'Bot is stopped' });
  }
});

// ---------- account ----------
app.get('/account', requireUser, (req, res) => html(res, pages.accountPage(req.user, { flash: req.query.msg ? String(req.query.msg).slice(0, 100) : '' })));

app.post('/account', requireUser, (req, res) => {
  const b = req.body || {};
  const errors = {};
  if (!String(b.display_name || '').trim()) errors.display_name = 'Bot / User Name is required.';
  if (b.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(b.email)) errors.email = 'Enter a valid email address.';
  if (Object.keys(errors).length) return html(res, pages.accountPage(req.user, { v: b, errors }), 400);
  db.prepare('UPDATE users SET display_name=?, company=?, email=?, notes=?, updated_at=? WHERE id=?')
    .run(b.display_name.trim(), (b.company || '').trim() || null, (b.email || '').trim() || null, (b.notes || '').trim() || null, Date.now(), req.user.id);
  res.redirect('/account?msg=' + encodeURIComponent('Profile saved.'));
});

app.post('/account/password', requireUser, async (req, res) => {
  const b = req.body || {};
  const errors = {};
  if (!(await bcrypt.compare(String(b.current || ''), req.user.password_hash))) errors.current = 'Current password is incorrect.';
  if (String(b.password || '').length < 8) errors.password = 'Use at least 8 characters.';
  else if (b.password !== b.password2) errors.password2 = 'Passwords do not match.';
  if (Object.keys(errors).length) return html(res, pages.accountPage(req.user, { errors }), 400);
  log.info(`Password changed: user ${req.user.id}`);
  db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(await bcrypt.hash(b.password, 12), Date.now(), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.cookies.sid); // log out other devices
  res.redirect('/account?msg=' + encodeURIComponent('Password changed.'));
});

app.use(notFound);
app.use((err, req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request body' });
  log.error(`Unhandled error on ${req.method} ${req.path}:`, err);
  if (res.headersSent) return;
  res.status(500);
  return req.path.startsWith('/api/') ? res.json({ error: 'Server error' }) : html(res, pages.messagePage('Something went wrong', 'Please try again.'), 500);
});

// ---------- start / stop ----------
if (require.main === module) {
  logs.installCrashHandlers(log);
  log.info(`Panel starting: node ${process.version} pid=${process.pid} env=${process.env.NODE_ENV || '-'} tz=${process.env.TZ || 'UTC'}`);
  log.info(`Config: host=${cfg.HOST} port=${cfg.PORT} data=${cfg.DATA_DIR} secureCookies=${cfg.SECURE_COOKIES} trustProxy=${cfg.TRUST_PROXY} botPortStart=${cfg.BOT_PORT_START} logLevel=${process.env.LOG_LEVEL || 'info'}`);
  if (!cfg.SECURE_COOKIES) log.warn('PANEL_SECURE_COOKIES is false: set it to true when serving over HTTPS (Dokploy domain with SSL).');
  if (!cfg.TRUST_PROXY) log.warn('PANEL_TRUST_PROXY is false: behind Dokploy/Traefik set it to true or all users share the proxy IP in rate limits.');
  try { fs.accessSync(cfg.DATA_DIR, fs.constants.W_OK); } catch (e) { log.error(`Data dir ${cfg.DATA_DIR} is not writable: ${e.message}`); process.exit(1); }
  const server = http.createServer(app);
  neon.init(db).catch(() => {}).then(() => {
    log.info(`Database ready: ${db.prepare('SELECT COUNT(*) n FROM users').get().n} user(s), ${db.prepare('SELECT COUNT(*) n FROM bots').get().n} bot(s)`);
    server.listen(cfg.PORT, cfg.HOST, () => {
      log.info(`Panel listening on http://${cfg.HOST}:${cfg.PORT}`);
      sup.startAll();
      sup.startPolling();
    });
  });
  server.on('error', (e) => { log.error('Panel could not start:', e.message); process.exit(1); });

  setInterval(() => {
    const a = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()).changes;
    const b = db.prepare('DELETE FROM login_attempts WHERE at < ?').run(Date.now() - WINDOW_MS).changes;
    log.info(`Cleanup: removed ${a} expired session(s), ${b} old login attempt(s)`);
  }, 3600 * 1000).unref();

  let closing = false;
  const shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    log.info(`Received ${sig}: stopping bots, then exiting`);
    await sup.stopAll();
    server.close();
    await neon.close();
    try { db.pragma('wal_checkpoint(TRUNCATE)'); db.close(); log.info('Database closed cleanly'); } catch (e) { log.error('DB close failed:', e.message); }
    log.info('Shutdown complete');
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { app };
