// Express routes for the bot's web page: conversation list, PDF export, media download.
// Registered after the page's login middleware, so everything here is behind the same login.
const { exportPdf, rangeOf } = require('./export-pdf');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MEDIA_ID_RE = /^[0-9a-f]{18}$/;
const safeFile = (s) => String(s || 'conversation').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'conversation';

function registerHistoryRoutes(app, history, { botName } = {}) {
  app.get('/api/history/conversations', (_req, res) => {
    if (!history || !history.enabled) return res.json({ enabled: false, conversations: [] });
    res.json({ enabled: true, conversations: history.store.conversations() });
  });

  app.get('/api/history/export', async (req, res) => {
    if (!history || !history.enabled) return res.status(404).json({ error: 'History is switched off' });
    const { conversation, from, to } = req.query;
    if (!conversation || !DATE_RE.test(String(from)) || !DATE_RE.test(String(to))) return res.status(400).json({ error: 'Choose a conversation and a from/to date.' });
    const conv = history.store.getConversation(String(conversation));
    if (!conv) return res.status(404).json({ error: 'Conversation not found' });
    const { start, end } = rangeOf(String(from), String(to));
    if (!(end > start)) return res.status(400).json({ error: 'The end date is before the start date.' });
    res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${safeFile(conv.name)}-${from}-${to}.pdf"` });
    try {
      await exportPdf({ store: history.store, media: history.media, getGroup: history.getGroup, conversationId: conv.id,
        from: String(from), to: String(to), botName, publicUrl: process.env.PANEL_PUBLIC_URL, out: res });
    } catch (e) {
      console.error('[history] export failed:', e.message);
      if (!res.headersSent) res.status(500).json({ error: 'Export failed' }); else res.destroy();
    }
  });

  app.get('/media/:id', async (req, res) => {
    if (!history || !history.enabled || !MEDIA_ID_RE.test(req.params.id)) return res.status(404).send('Not found');
    try {
      const row = history.store.getMedia(req.params.id);
      const where = await history.media.locate(row);
      if (!where) return res.status(404).send('Not found');
      res.set('Cache-Control', 'no-store');
      if (where.url) return res.redirect(302, where.url);
      res.type(row.mime || 'application/octet-stream');
      res.set('Content-Disposition', `inline; filename="${String(row.file_name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"`);
      res.sendFile(where.path, (err) => { if (err && !res.headersSent) res.status(404).send('Not found'); });
    } catch (e) {
      console.error('[history] media route failed:', e.message);
      res.status(500).send('Error');
    }
  });
}

// The "Conversations" card (HTML + script). Uses esc() and api() from the page.
const CARD = `<div class="card" id="historyCard">
  <h2>Conversations</h2>
  <p class="muted">Message history of linked client groups, from when history was switched on. Choose a period and export a PDF.</p>
  <div class="scroll"><table id="historyTable"><tr><td class="muted">Loading…</td></tr></table></div>
</div>
<script>
(function () {
  var day = function (t) { var d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  window.exportHistory = function (i) {
    var f = document.getElementById('hf' + i).value, t = document.getElementById('ht' + i).value;
    if (!f || !t) { alert('Choose both dates.'); return; }
    location.href = '/api/history/export?conversation=' + encodeURIComponent(window.__hist[i].id) + '&from=' + f + '&to=' + t;
  };
  async function loadHistory() {
    var box = document.getElementById('historyTable');
    try {
      var r = await api('/api/history/conversations');
      if (!r.enabled) { box.innerHTML = '<tr><td class="muted">History is switched off (HISTORY_ENABLED).</td></tr>'; return; }
      var keep = {};
      (window.__hist || []).forEach(function (c, i) { var a = document.getElementById('hf' + i), b = document.getElementById('ht' + i); if (a && b) keep[c.id] = [a.value, b.value]; });
      window.__hist = r.conversations;
      if (!r.conversations.length) { box.innerHTML = '<tr><td class="muted">No messages recorded yet.</td></tr>'; return; }
      box.innerHTML = '<tr><th>Client group</th><th>Messages</th><th>Last message</th><th>From</th><th>To</th><th></th></tr>' +
        r.conversations.map(function (c, i) {
          var k = keep[c.id] || [day(c.first_at), day(Date.now())];
          return '<tr><td>' + (c.code != null ? 'G' + c.code + ' · ' : '') + esc(c.name) + '</td><td>' + c.messages + '</td><td>' + new Date(c.last_at).toLocaleString() + '</td>' +
            '<td><input type="date" id="hf' + i + '" value="' + k[0] + '"></td><td><input type="date" id="ht' + i + '" value="' + k[1] + '"></td>' +
            '<td><button class="primary" onclick="exportHistory(' + i + ')">Export PDF</button></td></tr>';
        }).join('');
    } catch (e) { box.innerHTML = '<tr><td class="problem">' + esc(e.message) + '</td></tr>'; }
  }
  window.addEventListener('DOMContentLoaded', function () { loadHistory(); setInterval(loadHistory, 60000); });
})();
</script>`;

module.exports = { registerHistoryRoutes, CARD };
