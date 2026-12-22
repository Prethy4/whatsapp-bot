// Small admin web page: QR login, connection status, groups, links, CSV import
// Protected by a username and password from .env (WEB_USER / WEB_PASSWORD)

const CSV_IMPORT_ENABLED = false; // CSV import is switched off until group matching is more accurate

const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { q, planLinks, applyLinks, parseCsv, linkSummary, groupRole } = require('./db');

// Optional features (history, link guard). If a feature file is missing or broken the page still works.
let INBOX_CARD = '', HISTORY_CARD = '', LINK_GUARD_SCRIPT = '', linkGuard = { allExisting: () => null };
try { INBOX_CARD = require('./features/inbox/routes').CARD; } catch (e) { console.error('[inbox] page card off:', e.message); }
try { HISTORY_CARD = require('./features/history/routes').CARD; } catch (e) { console.error('[history] page card off:', e.message); }
try { linkGuard = require('./features/link-guard'); LINK_GUARD_SCRIPT = linkGuard.SCRIPT; } catch (e) { console.error('[link-guard] off:', e.message); }
const guardPlan = (plan) => { try { return linkGuard.allExisting(plan); } catch (_) { return null; } };

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function startWeb(bot) {
  const user = process.env.WEB_USER || 'admin';
  const pass = process.env.WEB_PASSWORD;
  const port = Number(process.env.WEB_PORT || 3000);
  const host = process.env.WEB_HOST || '127.0.0.1';

  if (!pass || pass.length < 8) {
    console.warn('Web page is OFF: set WEB_PASSWORD (8+ characters) in the .env file to turn it on.');
    return;
  }

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  // Log every state-changing request (GETs are polled constantly and would flood the log)
  app.use((req, res, next) => {
    if (req.method === 'GET') return next();
    const t = Date.now();
    res.on('finish', () => console.log(`bot-web ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - t}ms)`));
    next();
  });

  // Basic password protection
  app.use((req, res, next) => {
    const [type, encoded] = (req.headers.authorization || '').split(' ');
    if (type === 'Basic' && encoded) {
      const [u, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
      if (safeEqual(u, user) && safeEqual(rest.join(':'), pass)) return next();
    }
    console.warn(`bot-web auth failed: ${req.method} ${req.path}`);
    setTimeout(() => {
      res.set('WWW-Authenticate', 'Basic realm="WhatsApp Bridge"').status(401).send('Login required');
    }, 800); // slows down password guessing
  });

  try { require('./features/history/routes').registerHistoryRoutes(app, bot.history, { botName: process.env.BOT_NAME }); } catch (e) { console.error('[history] routes off:', e.message); }

  try { require('./features/inbox/routes').registerInboxRoutes(app, bot.inbox, { nameOf: bot.groupName }); } catch (e) { console.error('[inbox] routes off:', e.message); }
  try { if (bot.queue) bot.queue.mountBoard(app); } catch (e) { console.error('[queue] monitor off:', e.message); }

  app.get('/', (_req, res) => res.type('html').send(PAGE));

  app.get('/api/status', async (_req, res) => {
    const s = bot.state;
    res.json({
      connected: s.connected,
      me: s.me,
      since: s.since,
      lastError: s.lastError,
      qr: s.qr ? await QRCode.toDataURL(s.qr, { margin: 1, width: 280 }) : null,
    });
  });

  app.get('/api/data', (_req, res) => {
    const groups = q.allGroups.all().map((g) => ({ code: g.code, name: g.name, jid: g.jid, role: groupRole(g) }));
    const links = linkSummary().map((s) => ({
      client: { code: s.client.code, name: s.client.name, jid: s.client.jid },
      lines: s.lines.map((l) => ({ code: l.code, name: l.name, jid: l.jid })),
    }));
    const now = Date.now();
    const waiting = q.allPending.all().map((p) => {
      const g = q.getGroup.get(p.client_jid);
      return { name: g ? `G${g.code} · ${g.name}` : p.client_jid, minutes: Math.round((now - p.since) / 60000) };
    });
    res.json({ groups, links, waiting });
  });

  app.post('/api/refresh-groups', async (_req, res) => {
    if (!bot.state.connected) return res.status(409).json({ error: 'Not connected to WhatsApp' });
    try {
      const all = await bot.refreshGroups();
      res.json({ count: Object.keys(all).length });
    } catch (e) {
      console.error('refresh-groups failed:', e.message);
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/reset-login', async (_req, res) => {
    await bot.resetLogin();
    res.json({ ok: true });
  });

  const preview = (csv) => {
    const parsed = parseCsv(csv);
    if (parsed.error) return { error: parsed.error };
    const plan = planLinks(parsed.pairs);
    return { parsed, plan };
  };

  app.post('/api/import/preview', async (req, res) => {
    if (!CSV_IMPORT_ENABLED) return res.status(403).json({ error: 'CSV import is disabled for now.' });
    if (bot.state.connected) await bot.refreshGroups().catch(() => {});
    const r = preview(req.body.csv);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json({
      columns: r.parsed.columns,
      add: r.plan.add.map((a) => ({
        client: `G${a.client.code} · ${a.client.name}`,
        line: `G${a.line.code} · ${a.line.name}`,
        exists: a.exists,
      })),
      problems: r.plan.problems,
    });
  });

  app.post('/api/import/apply', (req, res) => {
    if (!CSV_IMPORT_ENABLED) return res.status(403).json({ error: 'CSV import is disabled for now.' });
    const r = preview(req.body.csv);
    if (r.error) return res.status(400).json({ error: r.error });
    const replace = !!req.body.replace;
    const saved = applyLinks(replace ? r.plan.add : r.plan.add.filter((a) => !a.exists), replace);
    res.json({ saved, skipped: r.plan.problems.length });
  });

  app.post('/api/link/preview', (req, res) => {
    const { client_jid, line_jids } = req.body || {};
    if (!client_jid || !Array.isArray(line_jids) || !line_jids.length) return res.status(400).json({ error: 'Choose a client group and at least one service line.' });
    const plan = planLinks(line_jids.map((line) => ({ client: client_jid, line })));
    const dup = guardPlan(plan);
    if (dup) return res.status(409).json({ error: dup });
    res.json({
      add: plan.add.map((a) => ({ client: `G${a.client.code} · ${a.client.name}`, line: `G${a.line.code} · ${a.line.name}`, exists: a.exists })),
      problems: plan.problems,
    });
  });

  app.post('/api/link/apply', (req, res) => {
    const { client_jid, line_jids } = req.body || {};
    if (!client_jid || !Array.isArray(line_jids) || !line_jids.length) return res.status(400).json({ error: 'Nothing to link.' });
    const plan = planLinks(line_jids.map((line) => ({ client: client_jid, line })));
    const dup = guardPlan(plan);
    if (dup) return res.status(409).json({ error: dup });
    res.json({ saved: applyLinks(plan.add.filter((a) => !a.exists), false) });
  });

  app.post('/api/unlink', (req, res) => {
    const { client_jid, line_jid } = req.body || {};
    const n = q.delLink.run(client_jid, line_jid).changes;
    if (!q.linesForClient.all(client_jid).length) q.clearPending.run(client_jid);
    res.json({ removed: n });
  });

  app.listen(port, host, () => console.log(`Web page: http://${host === '0.0.0.0' ? 'SERVER-IP' : host}:${port}`));
}

const CSV_CARD = CSV_IMPORT_ENABLED ? `<div class="card">
  <h2>Import links from CSV</h2>
  <p class="muted">Columns: <b>client_group</b>, <b>service_line</b>. One link per row, or several service lines in one cell separated by <b>;</b>. Use exact WhatsApp group names or codes like G20.</p>
  <div class="row">
    <input type="file" id="csv" accept=".csv,text/csv">
    <label><input type="checkbox" id="replace"> Replace all existing links</label>
    <button onclick="previewImport()">Preview</button>
  </div>
  <div id="preview" style="margin-top:12px"></div>
</div>` : `<div class="card" style="opacity:.6">
  <div class="row" style="justify-content:space-between"><h2 style="margin:0">Import links from CSV</h2><span class="pill wait">Disabled for now</span></div>
  <p class="muted">Bulk linking from a CSV file is being improved for more accurate group matching. Use <b>Link groups</b> above in the meantime.</p>
  <div class="row">
    <input type="file" id="csv" accept=".csv,text/csv" disabled style="cursor:not-allowed">
    <label style="cursor:not-allowed"><input type="checkbox" id="replace" disabled style="cursor:not-allowed"> Replace all existing links</label>
    <button disabled style="cursor:not-allowed">Preview</button>
  </div>
  <div id="preview" style="margin-top:12px"></div>
</div>`;

const STEP3 = CSV_IMPORT_ENABLED
  ? '<li>Link them: one by one in <b>Link groups</b>, or many at once with <b>Import links from CSV</b>.</li>'
  : '<li>Link them in <b>Link groups</b>: choose the client group, tick its service lines, confirm.</li>';

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>WhatsApp Bridge</title>
<style>
  :root { --ink:#1b1f23; --muted:#5f6b76; --line:#dfe3e8; --bg:#f6f7f9; --green:#128c4a; --red:#c62828; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color:var(--ink); background:var(--bg); }
  main { max-width: 980px; margin: 0 auto; padding: 24px 16px 64px; }
  h1 { font-size: 22px; margin: 0 0 16px; }
  h2 { font-size: 17px; margin: 0 0 12px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:18px; margin-bottom:16px; }
  .row { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .pill { display:inline-block; padding:2px 10px; border-radius:999px; font-size:13px; font-weight:600; }
  .ok { background:#e3f4ea; color:var(--green); } .bad { background:#fdecea; color:var(--red); } .wait { background:#fff4dc; color:#8a5a00; }
  button { font:inherit; padding:7px 14px; border-radius:8px; border:1px solid var(--line); background:#fff; cursor:pointer; }
  button.primary { background:var(--green); border-color:var(--green); color:#fff; }
  button.danger { color:var(--red); }
  button:disabled { opacity:.5; cursor:default; }
  table { width:100%; border-collapse:collapse; font-size:14px; }
  th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  .muted { color:var(--muted); font-size:13px; }
  .problem { color:var(--red); font-size:13px; }
  #qr img { border:1px solid var(--line); border-radius:8px; }
  input[type=search] { font:inherit; padding:6px 10px; border:1px solid var(--line); border-radius:8px; width:260px; }
  .scroll { max-height: 360px; overflow:auto; }
  .howto ol { margin:8px 0 0; padding-left:20px; } .howto li { margin:2px 0; }
  .steps { display:grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap:14px; }
  @media (max-width: 860px) { .steps { grid-template-columns: 1fr; } }
  .step { display:flex; gap:10px; }
  .stepnum { flex:none; width:26px; height:26px; border-radius:50%; background:var(--green); color:#fff; font-weight:700; display:flex; align-items:center; justify-content:center; font-size:14px; }
  .stepbody { flex:1; min-width:0; }
  .stepbody input[type=search] { width:100%; margin:8px 0 6px; }
  .picker { border:1px solid var(--line); border-radius:8px; height:260px; overflow:auto; }
  .pick { display:flex; gap:8px; align-items:center; min-width:0; padding:6px 10px; border-bottom:1px solid var(--line); cursor:pointer; font-size:14px; }
  .pick span { overflow-wrap:anywhere; }
  .pick:hover { background:#f3f6f8; }
  .pick.sel { background:#e3f4ea; }
  .pick .code { color:var(--muted); font-size:12px; min-width:34px; }
  .pick .role { margin-left:auto; color:var(--muted); font-size:12px; white-space:nowrap; }
</style></head>
<body><main>
<h1>WhatsApp Bridge</h1>

<div class="card howto">
  <b>How to set up</b>
  <ol>
    <li>Add the bot number to every client group and service line group in WhatsApp.</li>
    <li>Click <b>Refresh groups</b> so the new groups appear in the lists below.</li>
    ${STEP3}
    <li>Test: post in the client group from another phone, then swipe-reply in the service line.</li>
  </ol>
</div>

<div class="card">
  <h2>Connection</h2>
  <div class="row"><span id="status" class="pill wait">Loading…</span><span id="me" class="muted"></span></div>
  <div id="qr" style="margin-top:12px"></div>
  <div class="row" style="margin-top:12px">
    <button onclick="refreshGroups()">Refresh groups</button>
    <button class="danger" onclick="resetLogin()">Reset login</button>
  </div>
</div>

<div class="card">
  <h2>Link groups</h2>
  <p class="muted">Messages from the <b>client group</b> go to the <b>service lines</b> you tick. Service line members swipe-reply to answer the client.</p>

  <div class="steps">
    <div class="step">
      <div class="stepnum">1</div>
      <div class="stepbody">
        <b>Choose the client group</b> <span class="muted">(where clients write)</span>
        <input type="search" id="cSearch" placeholder="Search client group" oninput="renderPickers()">
        <div id="cList" class="picker"></div>
      </div>
    </div>
    <div class="step">
      <div class="stepnum">2</div>
      <div class="stepbody">
        <b>Tick the service line(s)</b> <span class="muted">(where your team answers)</span>
        <input type="search" id="lSearch" placeholder="Search service line" oninput="renderPickers()">
        <div id="lList" class="picker"></div>
      </div>
    </div>
    <div class="step">
      <div class="stepnum">3</div>
      <div class="stepbody">
        <b>Check and confirm</b>
        <div id="linkReview" class="muted" style="margin-top:8px">Choose a client group and at least one service line.</div>
      </div>
    </div>
  </div>
</div>

${CSV_CARD}

<div class="card">
  <h2>Links</h2>
  <div class="scroll"><table id="links"></table></div>
</div>

${INBOX_CARD}

${HISTORY_CARD}

<div class="card">
  <h2>Waiting for a reply</h2>
  <div id="waiting" class="muted">—</div>
</div>

<div class="card">
  <h2>Groups</h2>
  <input type="search" id="filter" placeholder="Search groups" oninput="renderGroups()">
  <div class="scroll" style="margin-top:10px"><table id="groups"></table></div>
</div>

<script>
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let DATA = { groups: [], links: [], waiting: [] };
let csvText = null;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}

async function loadStatus() {
  try {
    const s = await api('/api/status');
    const el = document.getElementById('status');
    if (s.connected) { el.className = 'pill ok'; el.textContent = 'Connected'; }
    else if (s.qr) { el.className = 'pill wait'; el.textContent = 'Scan QR to log in'; }
    else { el.className = 'pill bad'; el.textContent = s.lastError || 'Connecting…'; }
    document.getElementById('me').textContent = s.connected ? 'as ' + (s.me || '').split(':')[0].split('@')[0] + ' since ' + new Date(s.since).toLocaleString() : '';
    document.getElementById('qr').innerHTML = s.qr
      ? '<p class="muted">On the bot phone: WhatsApp → Settings → Linked devices → Link a device, then scan:</p><img src="' + s.qr + '" width="280" height="280" alt="QR code">'
      : '';
  } catch (e) { /* keep last state */ }
}

async function loadData() {
  DATA = await api('/api/data');
  renderGroups(); renderLinks(); renderPickers();
  document.getElementById('waiting').innerHTML = DATA.waiting.length
    ? DATA.waiting.map((w) => esc(w.name) + ' — ' + w.minutes + ' min').join('<br>') : 'No client is waiting.';
}

${LINK_GUARD_SCRIPT}
let selClient = null;          // jid
const selLines = new Set();   // jids

function pickRow(g, selected, onclick, box) {
  return '<div class="pick' + (selected ? ' sel' : '') + '" onclick="' + onclick + '">' +
    (box ? '<input type="checkbox" ' + (selected ? 'checked' : '') + ' onclick="event.preventDefault()">' : '') +
    '<span class="code">G' + g.code + '</span><span>' + esc(g.name) + '</span><span class="role">' + esc(g.role) + '</span></div>';
}

function renderPickers() {
  const groups = DATA.groups.filter((g) => g.role !== 'admin');
  const cf = document.getElementById('cSearch').value.toLowerCase();
  const lf = document.getElementById('lSearch').value.toLowerCase();
  const match = (g, f) => !f || g.name.toLowerCase().includes(f) || ('g' + g.code) === f;
  document.getElementById('cList').innerHTML = groups.filter((g) => match(g, cf))
    .map((g) => clientRow(g)).join('') || '<div class="pick muted">No groups found</div>';
  document.getElementById('lList').innerHTML = groups.filter((g) => g.jid !== selClient && match(g, lf))
    .map((g) => lineRow(g)).join('') || '<div class="pick muted">No groups found</div>';
  reviewLink();
}

function chooseClient(jid) { selClient = jid; selLines.delete(jid); pruneDisabled(); renderPickers(); }
function toggleLine(jid) { selLines.has(jid) ? selLines.delete(jid) : selLines.add(jid); renderPickers(); }

let reviewTimer;
function reviewLink() {
  clearTimeout(reviewTimer);
  const box = document.getElementById('linkReview');
  if (!selClient || !selLines.size) { box.className = 'muted'; box.textContent = 'Choose a client group and at least one service line.'; return; }
  reviewTimer = setTimeout(async () => {
    try {
      const p = await api('/api/link/preview', { client_jid: selClient, line_jids: [...selLines] });
      const fresh = p.add.filter((a) => !a.exists);
      const client = p.add[0] ? p.add[0].client : '';
      box.className = '';
      box.innerHTML =
        (client ? '<div><b>Client group:</b><br>' + esc(client) + '</div>' : '') +
        '<div style="margin-top:8px"><b>Will forward to:</b><br>' + fresh.map((a) => esc(a.line)).join('<br>') + '</div>' +
        p.problems.map((x) => '<div class="problem">⚠ ' + esc(x) + '</div>').join('') +
        '<p style="margin:10px 0 6px">Is this correct?</p>' +
        '<div class="row"><button class="primary" onclick="applyLink()" ' + (fresh.length ? '' : 'disabled') + '>Yes, link</button><button onclick="clearLink()">No, clear</button></div>';
    } catch (e) { box.className = 'problem'; box.textContent = e.message; }
  }, 150);
}

async function applyLink() {
  const r = await api('/api/link/apply', { client_jid: selClient, line_jids: [...selLines] });
  clearLink();
  await loadData();
  document.getElementById('linkReview').innerHTML = '<span class="pill ok">Linked ' + r.saved + ' service line(s)</span>';
}

function clearLink() {
  selClient = null; selLines.clear();
  document.getElementById('cSearch').value = ''; document.getElementById('lSearch').value = '';
  renderPickers();
}

function renderGroups() {
  const f = document.getElementById('filter').value.toLowerCase();
  const rows = DATA.groups.filter((g) => !f || g.name.toLowerCase().includes(f) || ('g' + g.code) === f);
  document.getElementById('groups').innerHTML = '<tr><th>Code</th><th>Name</th><th>Role</th></tr>' +
    rows.map((g) => '<tr><td>G' + g.code + '</td><td>' + esc(g.name) + '</td><td>' + esc(g.role) + '</td></tr>').join('');
}

function renderLinks() {
  const t = document.getElementById('links');
  if (!DATA.links.length) { t.innerHTML = '<tr><td class="muted">No links yet.</td></tr>'; return; }
  t.innerHTML = '<tr><th>Client group</th><th>Service lines</th></tr>' + DATA.links.map((l, i) =>
    '<tr><td>G' + l.client.code + ' · ' + esc(l.client.name) + '</td><td>' +
    l.lines.map((x, j) => 'G' + x.code + ' · ' + esc(x.name) +
      ' <button class="danger" style="padding:2px 8px;font-size:12px" onclick="unlinkAt(' + i + ',' + j + ')">Remove</button>').join('<br>') +
    '</td></tr>').join('');
}

async function unlinkAt(i, j) {
  const l = DATA.links[i], x = l && l.lines[j];
  if (!x || !confirm('Remove link: ' + l.client.name + ' → ' + x.name + '?')) return;
  await api('/api/unlink', { client_jid: l.client.jid, line_jid: x.jid });
  loadData();
}

async function refreshGroups() {
  try { const r = await api('/api/refresh-groups', {}); await loadData(); alert('Found ' + r.count + ' groups.'); }
  catch (e) { alert(e.message); }
}

async function resetLogin() {
  if (!confirm('Log the bot out and show a new QR code? Forwarding stops until you scan it.')) return;
  await api('/api/reset-login', {});
  setTimeout(loadStatus, 2000);
}

async function previewImport() {
  const f = document.getElementById('csv').files[0];
  const box = document.getElementById('preview');
  if (!f) { box.innerHTML = '<span class="problem">Choose a CSV file first.</span>'; return; }
  csvText = await f.text();
  try {
    const p = await api('/api/import/preview', { csv: csvText });
    const fresh = p.add.filter((a) => !a.exists);
    const replace = document.getElementById('replace').checked;
    box.innerHTML =
      '<p class="muted">Columns used: "' + esc(p.columns.client) + '" → "' + esc(p.columns.line) + '"</p>' +
      (replace ? '<p class="problem"><b>Replace is ON:</b> all current links will be removed and only these will remain.</p>' : '') +
      '<p><b>' + fresh.length + '</b> new link(s), ' + (p.add.length - fresh.length) + ' already linked, <b>' + p.problems.length + '</b> problem(s).</p>' +
      (fresh.length ? '<div class="scroll"><table><tr><th>Client group</th><th>Service line</th></tr>' + fresh.map((a) => '<tr><td>' + esc(a.client) + '</td><td>' + esc(a.line) + '</td></tr>').join('') + '</table></div>' : '') +
      (p.problems.length ? '<p><b>Skipped rows:</b></p>' + p.problems.map((x) => '<div class="problem">⚠ ' + esc(x) + '</div>').join('') : '') +
      '<div class="row" style="margin-top:12px"><button class="primary" onclick="applyImport()" ' + ((fresh.length || replace) ? '' : 'disabled') + '>Yes, save these links</button><button onclick="document.getElementById(\\'preview\\').innerHTML=\\'\\'">No, cancel</button></div>';
  } catch (e) { box.innerHTML = '<span class="problem">' + esc(e.message) + '</span>'; }
}

async function applyImport() {
  const replace = document.getElementById('replace').checked;
  const r = await api('/api/import/apply', { csv: csvText, replace });
  document.getElementById('preview').innerHTML = '<span class="pill ok">Saved ' + r.saved + ' link(s)' + (r.skipped ? ', skipped ' + r.skipped : '') + '</span>';
  loadData();
}

loadStatus(); loadData();
setInterval(loadStatus, 4000);
setInterval(loadData, 30000);
</script>
</main></body></html>`;

module.exports = { startWeb };
