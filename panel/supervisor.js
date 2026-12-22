// Runs every bot as its own child process (bot.js) with its own auth folder, database, port and log.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const { db, botDir } = require('./db');
const { numberMatches } = require('./util');
const log = require('../logger').make('supervisor');

const BOT_JS = path.join(cfg.ROOT, 'bot.js');
const BACKOFF_MS = [2000, 5000, 15000, 60000]; // then 60 s every time
const MAX_LOG = 5 * 1024 * 1024;
const POLL_MS = 10000;

const procs = new Map(); // botId -> { child, stopping, failures, timer, restarting, startedAt, log, logSize, gone }
const live = new Map();  // botId -> { connected, hasQr, me, at } last polled /api/status
const wrong = new Map(); // botId -> scanned digits (wrong number scanned)

const getBot = (id) => db.prepare('SELECT * FROM bots WHERE id = ?').get(id);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

// ----- log file with rotation -----
function openLog(p) {
  p.logPath = path.join(botDir(p.id), 'bot.log');
  try { p.logSize = fs.statSync(p.logPath).size; } catch (_) { p.logSize = 0; }
  p.log = fs.createWriteStream(p.logPath, { flags: 'a' });
}
function writeLog(p, chunk) {
  if (!p.log) return;
  p.log.write(chunk);
  p.logSize += chunk.length;
  if (p.logSize > MAX_LOG) {
    const old = p.log;
    p.log = null;
    old.end(() => {
      try { fs.renameSync(p.logPath, p.logPath + '.1'); } catch (_) {}
      openLog(p);
    });
  }
}
// Every line a bot prints is also copied to the panel's stdout (=> docker/Dokploy logs), prefixed with the bot.
function tee(p, kind, chunk) {
  p.partial = p.partial || {};
  const text = (p.partial[kind] || '') + chunk.toString('utf8');
  const lines = text.split(/\r?\n/);
  p.partial[kind] = lines.pop(); // incomplete last line waits for more data
  const out = kind === 'err' ? process.stderr : process.stdout;
  for (const l of lines) if (l.trim()) out.write(`[bot ${p.tag || p.id}] ${l}\n`);
}
const note = (p, msg, level = 'info') => {
  log[level](`[${p.tag || p.id}] ${msg}`);
  writeLog(p, Buffer.from(`[panel ${new Date().toISOString()}] ${msg}\n`));
};

// ----- lock file: one process per bot folder -----
function takeLock(id) {
  const f = path.join(botDir(id), '.lock');
  try {
    const pid = Number(fs.readFileSync(f, 'utf8'));
    const mine = [...procs.values()].some((p) => p.child && p.child.pid === pid);
    if (pid && pidAlive(pid) && !mine) return `Bot folder is already in use by process ${pid}`;
  } catch (_) { /* no lock */ }
  return null;
}

function launch(botId) {
  const bot = getBot(botId);
  const p = procs.get(botId);
  if (!bot || !p || p.stopping || p.child) return;

  const dir = botDir(botId);
  fs.mkdirSync(path.join(dir, 'auth'), { recursive: true });
  if (!p.log) openLog(p);

  const lockErr = takeLock(botId);
  if (lockErr) { note(p, lockErr, 'warn'); return scheduleRestart(p, lockErr); }

  isPortFree(bot.internal_port).then((free) => {
    if (p.stopping || p.child || procs.get(botId) !== p) return;
    if (!free) { note(p, `Port ${bot.internal_port} is busy`, 'warn'); return scheduleRestart(p, 'port busy'); }

    const env = {
      PATH: process.env.PATH,
      NODE_ENV: process.env.NODE_ENV || 'production',
      AUTH_DIR: path.join(dir, 'auth'),
      DB_PATH: path.join(dir, 'bridge.db'),
      WEB_HOST: '127.0.0.1',
      WEB_PORT: String(bot.internal_port),
      WEB_USER: 'panel',
      WEB_PASSWORD: bot.internal_password,
    };
    for (const k of ['TZ', 'LOG_LEVEL', 'BAILEYS_LOG_LEVEL', 'LOG_QR']) if (process.env[k]) env[k] = process.env[k];
    // Conversation history settings (features/history): only these names are passed on, no other panel secret
    for (const k of ['HISTORY_ENABLED', 'STORAGE_PROVIDER', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET',
      'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'HISTORY_RETENTION_DAYS', 'PANEL_PUBLIC_URL',
      'REDIS_URL', 'RUSTFS_ENDPOINT', 'RUSTFS_ACCESS_KEY', 'RUSTFS_SECRET_KEY', 'RUSTFS_BUCKET', 'RUSTFS_REGION']) if (process.env[k]) env[k] = process.env[k];
    env.BOT_NAME = bot.name;
    if (process.platform === 'win32') for (const k of ['SystemRoot', 'windir', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k];

    const child = spawn(process.execPath, [BOT_JS], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    p.child = child;
    p.restarting = false;
    p.startedAt = Date.now();
    fs.writeFileSync(path.join(dir, '.lock'), String(child.pid));
    note(p, `Started (pid ${child.pid}, port ${bot.internal_port})`);
    child.stdout.on('data', (d) => { writeLog(p, d); tee(p, 'out', d); });
    child.stderr.on('data', (d) => { writeLog(p, d); tee(p, 'err', d); });
    child.on('error', (e) => note(p, `Spawn error: ${e.message}`, 'error'));
    child.on('exit', (code, sig) => {
      try { if (fs.readFileSync(path.join(dir, '.lock'), 'utf8') === String(child.pid)) fs.rmSync(path.join(dir, '.lock'), { force: true }); } catch (_) {}
      p.child = null;
      live.delete(botId);
      for (const k of ['out', 'err']) if (p.partial?.[k]?.trim()) tee(p, k, '\n');
      note(p, `Exited (code ${code}, signal ${sig}) after ${Math.round((Date.now() - p.startedAt) / 1000)}s`, p.stopping || code === 0 ? 'info' : 'error');
      if (p.onExit) p.onExit();
      if (p.stopping) return;
      if (Date.now() - p.startedAt > 120000) p.failures = 0; // it ran fine for a while
      scheduleRestart(p, 'exited');
    });
  });
}

function scheduleRestart(p, why) {
  if (p.stopping) return;
  const delay = BACKOFF_MS[Math.min(p.failures, BACKOFF_MS.length - 1)];
  p.failures++;
  p.restarting = true;
  note(p, `Restarting in ${delay / 1000}s (${why}, failure #${p.failures})`, 'warn');
  clearTimeout(p.timer);
  p.timer = setTimeout(() => launch(p.id), delay);
}

// ----- public actions -----
function start(botId) {
  let p = procs.get(botId);
  if (p && (p.child || p.restarting) && !p.stopping) return;
  if (p && p.stopping) return; // wait for stop to finish
  p = { id: botId, tag: (getBot(botId) || {}).name ? `${getBot(botId).name}/${botId}` : botId, child: null, stopping: false, failures: 0, timer: null, restarting: false };
  procs.set(botId, p);
  launch(botId);
}

function stop(botId) {
  const p = procs.get(botId);
  if (!p) return Promise.resolve();
  log.info(`[${p.tag || botId}] Stop requested`);
  p.stopping = true;
  clearTimeout(p.timer);
  live.delete(botId);
  wrong.delete(botId);
  return new Promise((resolve) => {
    const done = () => { procs.delete(botId); if (p.log) p.log.end(); resolve(); };
    if (!p.child) return done();
    p.onExit = done;
    p.child.kill('SIGTERM');
    setTimeout(() => { if (p.child) { note(p, 'Did not exit within 5s, sending SIGKILL', 'warn'); try { p.child.kill('SIGKILL'); } catch (_) {} } }, 5000);
  });
}

async function restart(botId) {
  await stop(botId);
  start(botId);
}

function startAll() {
  // PIDs restart from a small number in every container, so a lock left by the previous container is always stale.
  try {
    for (const id of fs.readdirSync(path.join(cfg.DATA_DIR, 'bots'))) {
      const f = path.join(cfg.DATA_DIR, 'bots', id, '.lock');
      if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); log.warn(`Removed stale lock file for bot ${id} (left by a previous run)`); }
    }
  } catch (e) { log.warn(`Could not scan for stale locks: ${e.message}`); }
  const rows = db.prepare("SELECT id FROM bots WHERE desired_state = 'running'").all();
  log.info(`Auto-starting ${rows.length} bot(s) that were running before`);
  rows.forEach((r, i) => setTimeout(() => start(r.id), i * 500));
}

async function stopAll() {
  await Promise.all([...procs.keys()].map(stop));
}

// ----- talking to a bot's own web page -----
async function botFetch(bot, pathname, opts = {}) {
  const headers = { Authorization: 'Basic ' + Buffer.from(`panel:${bot.internal_password}`).toString('base64') };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(`http://127.0.0.1:${bot.internal_port}${pathname}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    redirect: opts.redirect,
    signal: AbortSignal.timeout(opts.timeout || 8000),
  });
}

// Compare the scanned number with the registered one; reset login if wrong.
// `reset` is injectable so this can be unit tested.
async function checkNumber(bot, status, reset) {
  if (!status || !status.connected || !status.me) return 'skip';
  if (numberMatches(status.me, bot.wa_phone)) { wrong.delete(bot.id); return 'ok'; }
  wrong.set(bot.id, status.me.split(':')[0].split('@')[0]);
  log.warn(`[${bot.name}/${bot.id}] WRONG NUMBER scanned (${wrong.get(bot.id)}, expected ${bot.wa_phone}); resetting login`);
  await reset(bot);
  return 'reset';
}

async function pollOne(bot) {
  const p = procs.get(bot.id);
  if (!p || !p.child) return;
  try {
    const r = await botFetch(bot, '/api/status', { timeout: 4000 });
    if (!r.ok) return;
    const s = await r.json();
    const prev = live.get(bot.id);
    live.set(bot.id, { connected: !!s.connected, hasQr: !!s.qr, me: s.me || null, at: Date.now() });
    if (!prev || prev.connected !== !!s.connected || prev.hasQr !== !!s.qr) {
      log.info(`[${bot.name}/${bot.id}] status: ${s.connected ? 'connected as ' + s.me : s.qr ? 'waiting for QR scan' : 'connecting'}${s.lastError ? ' (last error: ' + s.lastError + ')' : ''}`);
    }
    await checkNumber(bot, s, (b) => botFetch(b, '/api/reset-login', { method: 'POST', body: {} }).catch(() => {}));
  } catch (e) {
    if (live.has(bot.id)) log.warn(`[${bot.name}/${bot.id}] status poll failed: ${e.message}`);
    live.delete(bot.id);
  }
}

// Poll now if we have no status yet (e.g. just started)
const refreshIfUnknown = (bot) => (procs.get(bot.id)?.child && !live.has(bot.id) ? pollOne(bot) : Promise.resolve());

let pollTimer = null;
function startPolling() {
  pollTimer = setInterval(() => {
    for (const bot of db.prepare('SELECT * FROM bots').all()) pollOne(bot);
  }, POLL_MS);
  pollTimer.unref();
}

// Status for the UI
function statusOf(bot) {
  const p = procs.get(bot.id);
  if (!p || (!p.child && !p.restarting)) return { key: 'stopped', label: 'Stopped', cls: 'bad' };
  if (p.restarting && !p.child) return { key: 'restarting', label: 'Restarting', cls: 'wait' };
  if (wrong.has(bot.id)) return { key: 'wrong', label: 'Wrong number scanned', cls: 'bad', scanned: wrong.get(bot.id) };
  const l = live.get(bot.id);
  if (!l) return { key: 'starting', label: 'Starting…', cls: 'wait' };
  if (l.connected) return { key: 'connected', label: 'Connected', cls: 'ok' };
  if (l.hasQr) return { key: 'qr', label: 'Scan QR', cls: 'wait' };
  return { key: 'starting', label: 'Connecting…', cls: 'wait' };
}

const isRunning = (id) => !!procs.get(id)?.child;

module.exports = { start, stop, restart, startAll, stopAll, startPolling, statusOf, isRunning, botFetch, checkNumber, pollOne, refreshIfUnknown, isPortFree };
