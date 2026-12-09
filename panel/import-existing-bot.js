// Copy the bot that runs from the project root (auth/ + bridge.db) into an account.
//   node panel/import-existing-bot.js --user-phone 8801XXXXXXXXX --bot-name "Bot 1" --wa-phone 8801YYYYYYYYY [--force]
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const cfg = require('./config');
const { db, botDir, insertBot } = require('./db');
const { normalizePhone } = require('./util');

function args() {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--force') o.force = true;
    else if (a[i].startsWith('--')) o[a[i].slice(2)] = a[++i];
  }
  return o;
}

// Best-effort check for a running root bot ("node bot.js" outside the panel's data/bots folders)
function rootBotLooksRunning() {
  const rootBot = path.join(cfg.ROOT, 'bot.js').toLowerCase();
  const panelPids = new Set();
  const botsDir = path.join(cfg.DATA_DIR, 'bots');
  for (const id of fs.existsSync(botsDir) ? fs.readdirSync(botsDir) : []) {
    try { panelPids.add(Number(fs.readFileSync(path.join(botsDir, id, '.lock'), 'utf8'))); } catch (_) {}
  }
  let procs = [];
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.CommandLine }"], { encoding: 'utf8' });
      procs = out.split(/\r?\n/).filter(Boolean).map((l) => ({ pid: Number(l.split('|')[0]), cmd: l.slice(l.indexOf('|') + 1) }));
    } else {
      const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
      procs = out.split('\n').filter(Boolean).map((l) => { const m = l.trim().match(/^(\d+)\s+(.*)$/); return m && { pid: Number(m[1]), cmd: m[2] }; }).filter(Boolean);
      for (const p of procs) { try { p.cwd = fs.readlinkSync(`/proc/${p.pid}/cwd`); } catch (_) {} }
    }
  } catch (_) { return false; }
  return procs.some((p) => {
    if (p.pid === process.pid || panelPids.has(p.pid)) return false;
    const cmd = p.cmd.toLowerCase().replace(/\\/g, '/');
    if (!/(^|[\s"/])bot\.js(["\s]|$)/.test(cmd)) return false;
    if (cmd.includes(rootBot.replace(/\\/g, '/'))) return true;
    if (p.cwd) return path.resolve(p.cwd).toLowerCase() === path.resolve(cfg.ROOT).toLowerCase();
    return !cmd.includes('/data/bots/'); // relative "node bot.js": cwd unknown on Windows, assume the root bot
  });
}

(async () => {
  const o = args();
  if (!o['user-phone'] || !o['bot-name'] || !o['wa-phone']) {
    console.error('Usage: node panel/import-existing-bot.js --user-phone 8801XXXXXXXXX --bot-name "Bot 1" --wa-phone 8801YYYYYYYYY [--force]');
    process.exit(1);
  }
  const userPhone = normalizePhone(o['user-phone'], cfg.DEFAULT_COUNTRY_CODE);
  const waPhone = normalizePhone(o['wa-phone'], cfg.DEFAULT_COUNTRY_CODE);
  if (!userPhone || !waPhone) { console.error('Invalid phone number.'); process.exit(1); }

  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(userPhone);
  if (!user) { console.error(`No account for ${userPhone}. Sign up in the panel first.`); process.exit(1); }
  if (db.prepare('SELECT 1 FROM bots WHERE wa_phone = ?').get(waPhone)) { console.error(`WhatsApp number ${waPhone} already belongs to a bot.`); process.exit(1); }

  const srcAuth = path.join(cfg.ROOT, 'auth'), srcDb = path.join(cfg.ROOT, 'bridge.db');
  if (!fs.existsSync(srcAuth)) { console.error(`No ${srcAuth} folder to copy.`); process.exit(1); }

  console.warn('WARNING: Stop the old single bot (`npm start` / pm2 process) before starting the panel. Two processes must never use the same WhatsApp login.');
  if (!o.force && rootBotLooksRunning()) {
    console.error('The root bot (node bot.js) appears to be running. Stop it first, or re-run with --force if you are sure it is not.');
    process.exit(1);
  }

  const bot = insertBot({ userId: user.id, name: o['bot-name'], waPhone, notes: 'Imported from the single-bot setup' });
  // Created as stopped so nothing starts until you have stopped the old bot and start it yourself.
  db.prepare("UPDATE bots SET desired_state = 'stopped' WHERE id = ?").run(bot.id);
  const dest = botDir(bot.id);
  try {
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(srcAuth, path.join(dest, 'auth'), { recursive: true });
    if (fs.existsSync(srcDb)) {
      const src = new Database(srcDb, { fileMustExist: true });
      await src.backup(path.join(dest, 'bridge.db')); // includes anything still in the WAL file
      src.close();
    }
  } catch (e) {
    fs.rmSync(dest, { recursive: true, force: true });
    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id);
    console.error('Copy failed, nothing was imported:', e.message);
    process.exit(1);
  }
  console.log(`Imported as bot ${bot.id} for account ${userPhone} (port ${bot.internal_port}).`);
  console.log('The old auth/ and bridge.db were copied, not moved: they stay as a backup.');
  console.log('The bot is set to "Stopped". After stopping the old bot, press Start on the panel\'s bots page.');
})();
