// Monitor for the guaranteed-forwarding inbox: JSON endpoints + a "Delivery queue" card for the bot page.
function registerInboxRoutes(app, inbox, { express, nameOf } = {}) {
  app.get('/api/queue', (_req, res) => {
    if (!inbox) return res.json({ enabled: false });
    res.json({ enabled: true, stats: inbox.stats(), items: inbox.list(40).map((i) => ({ ...i, name: nameOf ? nameOf(i.chat) : i.chat })) });
  });
  app.post('/api/queue/retry', (req, res) => {
    if (!inbox) return res.status(404).json({ error: 'Queue is off' });
    const id = Number(req.body && req.body.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
    inbox.retryNow(id);
    res.json({ ok: true });
  });
}

const CARD = `<div class="card" id="queueCard">
  <h2>Delivery queue</h2>
  <p class="muted">Every message to forward is saved first and retried until it is delivered. Waiting times grow the longer problems last.</p>
  <div id="queueStats" class="muted">Loading…</div>
  <div class="scroll" style="margin-top:10px"><table id="queueTable"></table></div>
</div>
<script>
(function () {
  var when = function (t) { if (!t) return '-'; var s = Math.round((t - Date.now()) / 1000); return s <= 0 ? 'now' : s < 90 ? 'in ' + s + 's' : s < 5400 ? 'in ' + Math.round(s / 60) + ' min' : 'in ' + Math.round(s / 3600) + ' h'; };
  window.retryQueueItem = async function (id) { try { await api('/api/queue/retry', { id: id }); } catch (e) { alert(e.message); } loadQueue(); };
  async function loadQueue() {
    try {
      var r = await api('/api/queue');
      var st = document.getElementById('queueStats'), t = document.getElementById('queueTable');
      if (!r.enabled) { st.textContent = 'Guaranteed delivery is switched off.'; t.innerHTML = ''; return; }
      var s = r.stats;
      st.innerHTML = '<span class="pill ' + (s.connected ? 'ok' : 'bad') + '">' + (s.connected ? 'WhatsApp connected' : 'Offline: waiting to reconnect') + '</span> ' +
        '<b>' + s.pending + '</b> waiting' + (s.retrying ? ' (<b>' + s.retrying + '</b> being retried)' : '') + ' · ' + s.doneLast24h + ' delivered in the last 24 h' +
        (s.failuresInARow ? ' · <span class="problem">' + s.failuresInARow + ' failures in a row' + (s.pausedUntil ? ', next attempt ' + when(s.pausedUntil) : '') + '</span>' : '');
      t.innerHTML = r.items.length ? '<tr><th>#</th><th>Chat</th><th>Status</th><th>Attempts</th><th>Next try</th><th>Last error</th><th></th></tr>' + r.items.map(function (i) {
        var p = i.status === 'pending';
        return '<tr><td>' + i.id + '</td><td>' + esc(i.name) + '</td><td>' + (p ? (i.attempts ? 'retrying' : 'waiting') : 'delivered') + '</td><td>' + i.attempts + '</td><td>' + (p ? when(i.next_at) : '') +
          '</td><td class="muted">' + esc(i.last_error || '') + '</td><td>' + (p ? '<button onclick="retryQueueItem(' + i.id + ')">Retry now</button>' : '') + '</td></tr>';
      }).join('') : '<tr><td class="muted">Nothing yet.</td></tr>';
    } catch (e) { /* keep last view */ }
  }
  window.addEventListener('DOMContentLoaded', function () { loadQueue(); setInterval(loadQueue, 5000); });
})();
</script>`;

module.exports = { registerInboxRoutes, CARD };
