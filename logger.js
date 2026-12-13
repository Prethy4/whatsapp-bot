// Tiny shared logger. Everything goes to stdout/stderr so `docker logs` / Dokploy "Logs" show it all.
// Line format:  2026-01-01T12:00:00.000Z INFO  [scope] message key=value
const util = require('util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] || LEVELS.info;

const fmt = (args) => args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? (a.stack || a.message) : util.inspect(a, { depth: 4, breakLength: Infinity }))).join(' ');

function make(scope) {
  const emit = (level) => (...args) => {
    if (LEVELS[level] < threshold) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${fmt(args)}\n`;
    (LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout).write(line);
  };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}

// Route console.* through the logger so existing console.log/error calls get timestamps + levels.
function patchConsole(scope) {
  const l = make(scope);
  console.log = l.info; console.info = l.info; console.warn = l.warn; console.error = l.error; console.debug = l.debug;
  return l;
}

// Log crashes with full stack before dying (so the reason is visible in the logs).
function installCrashHandlers(l) {
  process.on('uncaughtException', (e) => { l.error('UNCAUGHT EXCEPTION', e); setTimeout(() => process.exit(1), 100); });
  process.on('unhandledRejection', (e) => l.error('UNHANDLED REJECTION', e));
  process.on('warning', (w) => l.warn('Node warning:', w));
}

module.exports = { make, patchConsole, installCrashHandlers };
