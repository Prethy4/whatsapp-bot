const crypto = require('crypto');

// "+880 1712-345678", "8801712345678", "01712345678" -> "8801712345678"
function normalizePhone(input, countryCode) {
  let raw = String(input || '').trim();
  if (!/^[+\d\s().-]+$/.test(raw)) return null;
  const plus = raw.startsWith('+');
  let d = raw.replace(/\D/g, '');
  if (!plus && d.startsWith('00')) d = d.slice(2);
  else if (!plus && d.startsWith('0')) d = countryCode + d.slice(1);
  if (d.length < 8 || d.length > 15) return null;
  return d;
}

// Digits of a WhatsApp id such as "8801712345678:12@s.whatsapp.net"
function phoneFromJid(jid) {
  return String(jid || '').split(':')[0].split('@')[0].replace(/\D/g, '');
}

// Does the scanned WhatsApp account match the number the bot is registered for?
function numberMatches(me, waPhone) {
  const scanned = phoneFromJid(me);
  return !!scanned && scanned === String(waPhone);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BOT_ID_RE = /^[A-Za-z0-9_-]{12}$/;
const newBotId = () => crypto.randomBytes(9).toString('base64url'); // 12 URL-safe chars

module.exports = { normalizePhone, phoneFromJid, numberMatches, safeEqual, esc, BOT_ID_RE, newBotId };
