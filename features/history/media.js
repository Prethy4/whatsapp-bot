// Media upload queue: background, 2 at a time. Failed uploads are kept on disk and retried with backoff.
const crypto = require('crypto');
const { SizeRejected } = require('./storage/cloudinary');

const MAX_ATTEMPTS = 24;
const BACKOFF_MIN = [1, 5, 30]; // then hourly
const MAX_QUEUED_IN_MEMORY = 20; // beyond this, buffers go straight to disk instead of waiting in RAM

const safeName = (n) => String(n || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
const backoffMs = (attempts) => (BACKOFF_MIN[attempts - 1] ?? 60) * 60000;

function createMedia({ store, storage, botId, log = console, concurrency = 2, retryEveryMs = 30000 }) {
  const queue = [];
  let running = 0;
  let timer = null;
  let warned = false;
  const warnOnce = () => { if (!warned) { warned = true; log.warn(`[history] STORAGE_PROVIDER "${storage.selectedName}" is not configured: media is kept on local disk`); } };

  const keyFor = (id, conv, fileName, at) => {
    const d = new Date(at);
    return `${botId || 'single'}/${safeName(conv)}/${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}/${id}-${safeName(fileName)}`;
  };
  const keepLocal = (buffer, key) => storage.local().upload(buffer, { key });
  const set = (id, storageName, key, status, attempts, nextAt) => store.updateMedia({ id, storage: storageName, object_key: key, status, attempts, next_at: nextAt });

  async function runJob(job) {
    const row = store.getMedia(job.id);
    if (!row) return;
    const provider = storage.selected();
    try {
      const { objectKey } = await provider.upload(job.buffer, { key: row.object_key, fileName: row.file_name, mime: row.mime, kind: row.kind });
      set(row.id, provider.name, objectKey, 'stored', row.attempts, 0);
    } catch (e) {
      try {
        await keepLocal(job.buffer, row.object_key);
        if (e instanceof SizeRejected) { set(row.id, 'local', row.object_key, 'stored', row.attempts, 0); log.warn(`[history] ${provider.name} refused a file (too large); kept it locally`); return; }
        set(row.id, 'local', row.object_key, 'pending', 1, Date.now() + backoffMs(1));
      } catch (e2) {
        set(row.id, 'local', row.object_key, 'failed', 1, 0);
        log.error('[history] could not keep a media file locally:', e2.message);
      }
      log.warn(`[history] upload to ${provider.name} failed (${String(e.message || e).slice(0, 120)}); will retry`);
    }
  }

  function pump() {
    while (running < concurrency && queue.length) {
      const job = queue.shift();
      running++;
      runJob(job).catch((e) => log.error('[history]', e.message)).finally(() => { running--; pump(); });
    }
  }

  // Put a media row in place (insert, or update a placeholder) and start the background work.
  function place({ id, existing, conversationId, kind, fileName, mime, size, buffer }) {
    const now = Date.now();
    const key = keyFor(id, conversationId, fileName, now);
    const provider = storage.selected();
    const sz = size ?? (buffer ? buffer.length : null);
    const put = (storageName, status) => {
      if (existing) store.updateMedia({ id, storage: storageName, object_key: key, status, attempts: 0, next_at: 0, size: sz });
      else store.insertMedia({ id, conversation_id: conversationId, kind, file_name: fileName, mime: mime || null, size: sz, created_at: now, storage: storageName, object_key: key, status });
    };
    if (!provider) { // selected provider has no settings: keep files here
      warnOnce();
      put('local', 'pending');
      keepLocal(buffer, key).then(() => set(id, 'local', key, 'stored', 0, 0)).catch((e) => { set(id, 'local', key, 'failed', 0, 0); log.error('[history] local save failed:', e.message); });
      return;
    }
    if (queue.length >= MAX_QUEUED_IN_MEMORY) {
      put('local', 'pending');
      keepLocal(buffer, key).then(() => set(id, 'local', key, 'pending', 0, Date.now() + 60000)).catch(() => set(id, 'local', key, 'failed', 0, 0));
      return;
    }
    put(provider.name, 'pending');
    queue.push({ id, buffer });
    pump();
  }

  const newId = () => crypto.randomBytes(9).toString('hex');

  // Register a media file; returns its id right away. The upload happens in the background.
  function add({ conversationId, kind, fileName, mime, size, buffer }) {
    const id = newId();
    place({ id, existing: false, conversationId, kind, fileName, mime, size, buffer });
    return id;
  }

  // For media the bot did not forward: download in the background, then store it
  function addLater({ conversationId, kind, fileName, mime, size, getBuffer }) {
    const id = newId();
    store.insertMedia({ id, conversation_id: conversationId, kind, file_name: fileName, mime: mime || null, size: size ?? null, created_at: Date.now(), storage: 'downloading', object_key: '', status: 'pending' });
    Promise.resolve().then(getBuffer).then((buffer) => {
      if (!buffer) throw new Error('no data');
      place({ id, existing: true, conversationId, kind, fileName, mime, size, buffer });
    }).catch((e) => {
      set(id, 'local', '', 'failed', 0, 0);
      log.warn('[history] could not download a media file:', String(e.message).slice(0, 100));
    });
    return id;
  }

  async function retryDue() {
    const provider = storage.selected();
    if (!provider || provider.name === 'local') return;
    const local = storage.local();
    for (const row of store.pendingMedia(Date.now(), 5)) {
      try {
        const buffer = await local.get(row.object_key);
        const { objectKey } = await provider.upload(buffer, { key: row.object_key, fileName: row.file_name, mime: row.mime, kind: row.kind });
        set(row.id, provider.name, objectKey, 'stored', row.attempts, 0);
        await local.remove(row.object_key);
      } catch (e) {
        if (e instanceof SizeRejected) { set(row.id, 'local', row.object_key, 'stored', row.attempts, 0); continue; }
        const attempts = row.attempts + 1;
        const failed = attempts >= MAX_ATTEMPTS || /ENOENT/.test(String(e.message));
        set(row.id, 'local', row.object_key, failed ? 'failed' : 'pending', attempts, Date.now() + backoffMs(attempts));
      }
    }
  }

  function start() {
    store.failStale(); // uploads that were running when the bot stopped
    if (!storage.selected()) warnOnce();
    timer = setInterval(() => retryDue().catch((e) => log.error('[history]', e.message)), retryEveryMs);
    timer.unref();
  }

  async function removeObject(row) { // with the provider recorded in the row
    const p = storage.get(row.storage);
    if (p && row.object_key) await p.remove(row.object_key);
  }

  async function locate(row) { // { url } for r2/cloudinary, { path } for local
    if (!row || row.status === 'failed' || !row.object_key) return null;
    const p = storage.get(row.storage);
    if (!p) return null;
    if (row.storage === 'local') return { path: p.filePath(row.object_key) };
    return { url: await p.getDownloadUrl(row.object_key, { fileName: row.file_name }) };
  }

  const readBuffer = async (row) => { const p = storage.get(row.storage); return p && row.object_key ? p.get(row.object_key) : null; };

  return { add, addLater, start, retryDue, removeObject, locate, readBuffer, stop: () => clearInterval(timer), idle: () => running === 0 && !queue.length };
}

module.exports = { createMedia, safeName, backoffMs };
