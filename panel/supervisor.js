// Runs every bot as its own child process (bot.js) with its own auth folder, database, port and log.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const { db, botDir } = require('./db');
const { numberMatches } = require('./util');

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
const note = (p, msg) => writeLog(p, Buffer.from(`[panel ${new Date().toISOString()}] ${msg}\n`));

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
  if (lockErr) { note(p, lockErr); return scheduleRestart(p, lockErr); }

  isPortFree(bot.internal_port).then((free) => {
    if (p.stopping || p.child || procs.get(botId) !== p) return;
    if (!free) { note(p, `Port ${bot.internal_port} is busy`); return scheduleRestart(p, 'port busy'); }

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
    if (process.platform === 'win32') for (const k of ['SystemRoot', 'windir', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k];

    const child = spawn(process.execPath, [BOT_JS], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    p.child = child;
    p.restarting = false;
    p.startedAt = Date.now();
    fs.writeFileSync(path.join(dir, '.lock'), String(child.pid));
    note(p, `Started (pid ${child.pid}, port ${bot.internal_port})`);
    child.stdout.on('data', (d) => writeLog(p, d));
    child.stderr.on('data', (d) => writeLog(p, d));
    child.on('error', (e) => note(p, `Spawn error: ${e.message}`));
    child.on('exit', (code, sig) => {
      try { if (fs.readFileSync(path.join(dir, '.lock'), 'utf8') === String(child.pid)) fs.rmSync(path.join(dir, '.lock'), { force: true }); } catch (_) {}
      p.child = null;
      live.delete(botId);
      note(p, `Exited (code ${code}, signal ${sig})`);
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
  note(p, `Restarting in ${delay / 1000}s (${why})`);
  clearTimeout(p.timer);
  p.timer = setTimeout(() => launch(p.id), delay);
}

// ----- public actions -----
function start(botId) {
  let p = procs.get(botId);
  if (p && (p.child || p.restarting) && !p.stopping) return;
  if (p && p.stopping) return; // wait for stop to finish
  p = { id: botId, child: null, stopping: false, failures: 0, timer: null, restarting: false };
  procs.set(botId, p);
  launch(botId);
}

function stop(botId) {
  const p = procs.get(botId);
  if (!p) return Promise.resolve();
  p.stopping = true;
  clearTimeout(p.timer);
  live.delete(botId);
  wrong.delete(botId);
  return new Promise((resolve) => {
    const done = () => { procs.delete(botId); if (p.log) p.log.end(); resolve(); };
    if (!p.child) return done();
    p.onExit = done;
    p.child.kill('SIGTERM');
    setTimeout(() => { if (p.child) try { p.child.kill('SIGKILL'); } catch (_) {} }, 5000);
  });
}

async function restart(botId) {
  await stop(botId);
  start(botId);
}

function startAll() {
  const rows = db.prepare("SELECT id FROM bots WHERE desired_state = 'running'").all();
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
    signal: AbortSignal.timeout(opts.timeout || 8000),
  });
}

// Compare the scanned number with the registered one; reset login if wrong.
// `reset` is injectable so this can be unit tested.
async function checkNumber(bot, status, reset) {
  if (!status || !status.connected || !status.me) return 'skip';
  if (numberMatches(status.me, bot.wa_phone)) { wrong.delete(bot.id); return 'ok'; }
  wrong.set(bot.id, status.me.split(':')[0].split('@')[0]);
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
    live.set(bot.id, { connected: !!s.connected, hasQr: !!s.qr, me: s.me || null, at: Date.now() });
    await checkNumber(bot, s, (b) => botFetch(b, '/api/reset-login', { method: 'POST', body: {} }).catch(() => {}));
  } catch (_) { live.delete(bot.id); }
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
