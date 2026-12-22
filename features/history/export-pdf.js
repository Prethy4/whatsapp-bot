// Builds the PDF of one conversation. Streams into `out` (never holds the whole conversation in memory).
const PDFDocument = require('pdfkit');

// Standard PDF fonts draw Latin text only. Anything else (emoji, other scripts) is dropped instead of crashing.
const UNDRAWABLE = /[^\n\x20-\x7e\u00a1-\u00ff\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac]/g;
const clean = (s) => String(s == null ? '' : s).replace(/\r/g, '').replace(/\t/g, ' ').replace(UNDRAWABLE, '');

const pad = (n) => String(n).padStart(2, '0');
const dateStr = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const timeStr = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const sizeStr = (n) => (!n ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const GREY = '#777777', BLUE = '#1a56b0', INK = '#1b1f23';
const PAGE_ROWS = 200, MAX_THUMB_BYTES = 8 * 1024 * 1024;

function rangeOf(from, to) { // start of `from` (inclusive) to the day after `to` (exclusive), server local time
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return { start: new Date(fy, fm - 1, fd).getTime(), end: new Date(ty, tm - 1, td + 1).getTime() };
}

async function exportPdf({ store, media, getGroup, conversationId, from, to, botName, publicUrl, out }) {
  const conv = store.getConversation(conversationId);
  const { start, end } = rangeOf(from, to);
  const total = store.countRange(conversationId, start, end);
  const groupName = (conv && conv.name) || conversationId;
  const base = String(publicUrl || '').replace(/\/+$/, '');
  const link = (id) => (base && id ? `${base}/media/${id}` : null);
  const lineName = (jid) => { try { const g = getGroup && getGroup(jid); return (g && g.name) || jid; } catch (_) { return jid; } };

  const doc = new PDFDocument({ size: 'A4', margins: { top: 48, bottom: 56, left: 44, right: 44 }, info: { Title: clean(groupName) } });
  const done = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('close', resolve); out.on('error', reject); doc.on('error', reject); });
  doc.pipe(out);

  let pageNo = 1;
  const footer = () => {
    const x = doc.x, y = doc.y, b = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(GREY).text(`Page ${pageNo}`, 44, doc.page.height - 32, { width: doc.page.width - 88, align: 'center', lineBreak: false });
    doc.page.margins.bottom = b;
    doc.x = x; doc.y = y;
  };
  footer();
  doc.on('pageAdded', () => { pageNo++; footer(); });

  const W = () => doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const need = (h) => { if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage(); };
  const text = (s, o = {}) => doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 10).fillColor(o.color || INK).text(clean(s), doc.page.margins.left, doc.y, { width: W() });
  const linkText = (label, url) => doc.font('Helvetica').fontSize(9).fillColor(BLUE).text(clean(label), doc.page.margins.left, doc.y, { width: W(), link: url, underline: true });

  text(groupName, { bold: true, size: 18 });
  text([conv && conv.code != null ? `G${conv.code}` : '', botName ? `Bot: ${botName}` : ''].filter(Boolean).join('   -   '), { color: GREY });
  text(`Period: ${from} to ${to}`, { color: GREY });
  text(`Exported: ${dateStr(Date.now())} ${timeStr(Date.now())}`, { color: GREY });
  text(`Messages: ${total}`, { color: GREY });
  doc.moveDown(0.5);
  doc.moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).strokeColor('#cccccc').stroke();
  doc.moveDown(0.6);

  async function thumbnail(m) {
    if (m.m_status !== 'stored' || !/^image\/(jpeg|png)/.test(m.m_mime || '') || (m.m_size || 0) > MAX_THUMB_BYTES) return;
    try {
      const buf = await media.readBuffer({ storage: m.m_storage, object_key: m.m_object_key });
      if (!buf || buf.length > MAX_THUMB_BYTES) return;
      const img = doc.openImage(buf);
      const scale = Math.min(200 / img.width, 220 / img.height, 1);
      const w = img.width * scale, h = img.height * scale;
      need(h + 6);
      doc.image(img, doc.page.margins.left + 8, doc.y, { width: w, height: h });
      doc.y += h + 4;
    } catch (_) { /* no thumbnail, the link is still shown */ }
  }

  let lastDay = '', afterId = 0;
  for (;;) {
    const rows = store.page(conversationId, start, end, afterId, PAGE_ROWS);
    if (!rows.length) break;
    for (const m of rows) {
      afterId = m.id;
      const day = dateStr(m.created_at);
      if (day !== lastDay) { lastDay = day; need(40); doc.moveDown(0.4); text(day, { bold: true, color: GREY }); doc.moveDown(0.2); }
      need(46);
      const who = m.direction === 'client' ? `${m.sender_name || 'Client'} (client)`
        : m.direction === 'team' ? `${m.sender_name || 'Team'} (team via ${lineName(m.service_line)})` : 'Bot (bot)';
      text(`${timeStr(m.created_at)}  -  ${who}`, { bold: true, size: 9, color: m.direction === 'client' ? INK : '#0b6b3a' });

      const edited = !!m.edited_at;
      const shown = edited && m.edited_text != null ? m.edited_text : m.text;
      const kind = m.m_kind;
      const l = link(m.media_id);
      if (kind === 'image') {
        await thumbnail(m);
        if (l) linkText(`Image: ${m.m_file_name || ''}`, l); else text(`[Image] ${m.m_file_name || ''}`, { size: 9, color: GREY });
      } else if (kind === 'video' || kind === 'voice') {
        const name = kind === 'video' ? 'Video' : 'Voice note';
        if (l) linkText(`[${name}] ${m.m_file_name || ''} (open)`, l); else text(`[${name}] ${m.m_file_name || ''}`, { size: 9, color: GREY });
      } else if (kind === 'document') {
        const info = `${m.m_file_name || 'file'}  (${m.m_mime || 'unknown type'}${m.m_size ? ', ' + sizeStr(m.m_size) : ''})`;
        if (l) linkText(`[Document] ${info}`, l); else text(`[Document] ${info}`, { size: 9, color: GREY });
      } else if (m.type === 'sticker') {
        text('[sticker]', { size: 9, color: GREY });
      }
      const mapOnly = m.type === 'location' && /^https?:/.test(m.text || '');
      if (mapOnly) linkText('[Location] open map', m.text);
      if (shown && !mapOnly && m.type !== 'sticker') text(shown);
      if (edited && m.edited_text != null) text(`(edited, original: ${m.text || ''})`, { size: 8, color: GREY });
      if (edited && m.edited_text == null) text('(edited, new text unavailable)', { size: 8, color: GREY });
      if (m.deleted_at) text('(deleted by sender)', { size: 8, color: GREY });
      doc.moveDown(0.5);
    }
    await new Promise((r) => setImmediate(r));
  }
  if (!total) text('No messages in this period.', { color: GREY });
  doc.end();
  await done;
}

module.exports = { exportPdf, clean, rangeOf, dateStr };
