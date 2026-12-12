// Control panel: accounts + many isolated WhatsApp bots. The only public web entry point.
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const cfg = require('./config');
const { db, botDir, insertBot } = require('./db');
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
  res.redirect('/bots');
});

app.get('/auth/login', (req, res) => (req.user ? res.redirect('/bots') : html(res, pages.loginPage())));

app.post('/auth/login', async (req, res) => {
  const b = req.body || {};
  const phone = normalizePhone(b.phone, cfg.DEFAULT_COUNTRY_CODE) || String(b.phone || '').replace(/\D/g, '').slice(0, 20);
  const keys = ['phone:' + phone, 'ip:' + req.ip];
  if (keys.some((k) => failCount(k) >= MAX_FAILS)) {
    return html(res, pages.loginPage({ error: 'Too many failed attempts. Please try again in 15 minutes.', phone: b.phone }), 429);
  }
  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  const ok = await bcrypt.compare(String(b.password || ''), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    addFail(...keys);
    return html(res, pages.loginPage({ error: 'Phone number or password is incorrect.', phone: b.phone }), 401);
  }
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(keys[0]);
  createSession(res, user.id);
  res.redirect('/bots');
});

app.post('/auth/logout', (req, res) => {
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
  fs.mkdirSync(require('path').join(botDir(bot.id), 'auth'), { recursive: true });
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
  db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(await bcrypt.hash(b.password, 12), Date.now(), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(req.user.id, req.cookies.sid); // log out other devices
  res.redirect('/account?msg=' + encodeURIComponent('Password changed.'));
});

app.use(notFound);
app.use((err, req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad request body' });
  console.error('Panel error:', err);
  if (res.headersSent) return;
  res.status(500);
  return req.path.startsWith('/api/') ? res.json({ error: 'Server error' }) : html(res, pages.messagePage('Something went wrong', 'Please try again.'), 500);
});

// ---------- start / stop ----------
if (require.main === module) {
  const server = app.listen(cfg.PORT, cfg.HOST, () => {
    console.log(`Panel: http://${cfg.HOST}:${cfg.PORT}  (data: ${cfg.DATA_DIR})`);
    sup.startAll();
    sup.startPolling();
  });
  server.on('error', (e) => { console.error('Panel could not start:', e.message); process.exit(1); });

  setInterval(() => {
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    db.prepare('DELETE FROM login_attempts WHERE at < ?').run(Date.now() - WINDOW_MS);
  }, 3600 * 1000).unref();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log('Stopping bots…');
    await sup.stopAll();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { app };
