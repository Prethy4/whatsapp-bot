// Optional BullMQ send queue + Bull Board monitor (see README in features/history for the style of optional features).
// Off unless REDIS_URL is set. Every message the bot posts becomes a job: visible, retried, and kept in Redis.
// Jobs run one at a time per bot (concurrency 1), so message order is unchanged.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function redisOptions(url) {
  const u = new URL(url);
  return {
    host: u.hostname, port: Number(u.port || 6379), username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined, db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}), maxRetriesPerRequest: null,
  };
}

const BUFFER_KEYS = ['image', 'video', 'audio', 'document', 'sticker'];

// deliver(jid, content, options) -> sent message (the bot's own paced + retrying sender)
function createSendQueue({ botId, redisUrl, dataDir, deliver, log = console }) {
  const { Queue, Worker, QueueEvents } = require('bullmq');
  const name = `wa-send-${String(botId || 'single').replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const base = { prefix: 'wabridge', connection: redisOptions(redisUrl) };
  const spool = path.join(dataDir, 'outbox');
  fs.mkdirSync(spool, { recursive: true });
  let up = false;
  let lastErr = 0; // Redis problems repeat many times a second: log at most one line every 30 s
  const warn = (...a) => { if (Date.now() - lastErr > 30000) { lastErr = Date.now(); log.error(...a); } };

  const queue = new Queue(name, base);
  const events = new QueueEvents(name, base);
  for (const c of [queue, events]) c.on('error', (e) => { up = false; warn('[queue] redis:', e.message); });

  // Buffers (media) are parked on disk; the job only carries their file name
  const pack = (content) => {
    const out = { ...content };
    for (const k of BUFFER_KEYS) if (Buffer.isBuffer(out[k])) {
      const f = `${crypto.randomBytes(8).toString('hex')}.bin`;
      fs.writeFileSync(path.join(spool, f), out[k]);
      out[k] = { __file: f };
    }
    return out;
  };
  const unpack = (content) => {
    const out = { ...content };
    for (const k of BUFFER_KEYS) if (out[k] && out[k].__file) out[k] = fs.readFileSync(path.join(spool, path.basename(out[k].__file)));
    return out;
  };
  const files = (content) => BUFFER_KEYS.map((k) => content[k] && content[k].__file).filter(Boolean);
  const dropFiles = (content) => { for (const f of files(content || {})) fs.rmSync(path.join(spool, path.basename(f)), { force: true }); };
  const summary = (c) => (c.text ? `text: ${String(c.text).slice(0, 60)}` : c.delete ? 'delete' : c.react ? 'reaction' : BUFFER_KEYS.find((k) => c[k]) || 'message');

  const worker = new Worker(name, async (job) => {
    const sent = await deliver(job.data.jid, unpack(job.data.content), job.data.options);
    return { key: sent && sent.key ? { id: sent.key.id, remoteJid: sent.key.remoteJid, fromMe: true } : null };
  }, { ...base, concurrency: 1 });
  worker.on('completed', (job) => dropFiles(job.data.content));
  worker.on('failed', (job, e) => log.error(`[queue] send to ${job && job.data && job.data.jid} failed:`, e.message));
  worker.on('error', (e) => { up = false; warn('[queue] worker:', e.message); });
  worker.on('ready', () => { up = true; });

  // forget spooled files older than a week (failed jobs keep theirs so "Retry" in the board still works)
  try { for (const f of fs.readdirSync(spool)) { const p = path.join(spool, f); if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400000) fs.rmSync(p, { force: true }); } } catch (_) { /* ignore */ }

  return {
    enabled: true, name,
    ready: () => up && queue.client && true,
    // Resolves with the sent message key (like the direct path). Rejects with {queueDown:true} if the job could not even be queued.
    async add(jid, content, options) {
      let job;
      try {
        job = await queue.add('send', { jid, summary: summary(content), content: pack(content), options: options || undefined },
          { attempts: 1, removeOnComplete: { count: 200 }, removeOnFail: { count: 500 } });
      } catch (e) { const err = new Error(`queue unavailable: ${e.message}`); err.queueDown = true; throw err; }
      const r = await job.waitUntilFinished(events, 10 * 60000);
      return r && r.key ? { key: r.key } : r;
    },
    mountBoard(app) {
      const { createBullBoard } = require('@bull-board/api');
      const { BullMQAdapter } = require('@bull-board/api/bullMQAdapter');
      const { ExpressAdapter } = require('@bull-board/express');
      const adapter = new ExpressAdapter();
      adapter.setBasePath('/admin/queues');
      createBullBoard({ queues: [new BullMQAdapter(queue)], serverAdapter: adapter });
      app.use('/admin/queues', adapter.getRouter());
    },
    async close() { try { await worker.close(); await events.close(); await queue.close(); } catch (_) { /* ignore */ } },
  };
}

module.exports = { createSendQueue, redisOptions };
