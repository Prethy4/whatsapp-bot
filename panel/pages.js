// Server-rendered pages (same look as the bot's own page)
const { esc } = require('./util');

const CSS = `
  :root { --ink:#1b1f23; --muted:#5f6b76; --line:#dfe3e8; --bg:#f6f7f9; --green:#128c4a; --red:#c62828; }
  * { box-sizing: border-box; }
  body { margin:0; font:15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color:var(--ink); background:var(--bg); }
  main { max-width: 980px; margin: 0 auto; padding: 24px 16px 64px; }
  .narrow { max-width: 520px; }
  h1 { font-size: 22px; margin: 0 0 16px; } h2 { font-size: 17px; margin: 0 0 12px; }
  .card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:18px; margin-bottom:16px; }
  .row { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }
  .between { justify-content:space-between; }
  .pill { display:inline-block; padding:2px 10px; border-radius:999px; font-size:13px; font-weight:600; }
  .ok { background:#e3f4ea; color:var(--green); } .bad { background:#fdecea; color:var(--red); } .wait { background:#fff4dc; color:#8a5a00; }
  button, .btn { font:inherit; padding:7px 14px; border-radius:8px; border:1px solid var(--line); background:#fff; cursor:pointer; color:var(--ink); text-decoration:none; display:inline-block; }
  button.primary, .btn.primary { background:var(--green); border-color:var(--green); color:#fff; }
  button.danger, .btn.danger { color:var(--red); }
  label { display:block; font-weight:600; margin:12px 0 4px; }
  input[type=text], input[type=password], input[type=email], input[type=tel], textarea { font:inherit; width:100%; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:#fff; }
  textarea { min-height:70px; }
  .muted { color:var(--muted); font-size:13px; }
  .err { color:var(--red); font-size:13px; margin-top:4px; }
  .banner { border-radius:10px; padding:12px 16px; margin-bottom:16px; }
  .banner.bad { background:#fdecea; color:var(--red); } .banner.ok { background:#e3f4ea; color:var(--green); } .banner.wait { background:#fff4dc; color:#8a5a00; }
  .topbar { display:flex; gap:12px; align-items:center; flex-wrap:wrap; background:#fff; border:1px solid var(--line); border-radius:10px; padding:10px 16px; margin-bottom:16px; }
  .topbar .sp { flex:1; }
  .topbar form { margin:0; }
  a { color:var(--green); }
`;

function layout(title, body, { narrow = false, nav = null } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><main${narrow ? ' class="narrow"' : ''}>${nav || ''}${body}</main></body></html>`;
}

const nav = (user) => `<div class="topbar"><b>WhatsApp Bridge</b><a href="/bots">My bots</a><a href="/account">Account</a><span class="sp"></span><span class="muted">${esc(user.display_name)}</span>${logoutForm()}</div>`;
const logoutForm = () => `<form method="post" action="/auth/logout"><button>Log out</button></form>`;

const field = (name, label, { type = 'text', value = '', errors = {}, hint = '', placeholder = '', area = false, required = false, autocomplete = '' } = {}) =>
  `<label for="${name}">${esc(label)}</label>` +
  (area
    ? `<textarea id="${name}" name="${name}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
    : `<input id="${name}" type="${type}" name="${name}" value="${type === 'password' ? '' : esc(value)}" placeholder="${esc(placeholder)}" ${required ? 'required' : ''} ${autocomplete ? `autocomplete="${autocomplete}"` : ''}>`) +
  (hint ? `<div class="muted">${hint}</div>` : '') +
  (errors[name] ? `<div class="err">${esc(errors[name])}</div>` : '');

function signupPage({ v = {}, errors = {}, cc }) {
  return layout('Sign up', `<h1>Create your account</h1><div class="card">
  <form method="post" action="/auth/signup">
    ${errors._ ? `<div class="banner bad">${esc(errors._)}</div>` : ''}
    ${field('phone', 'Phone number', { type: 'tel', value: v.phone, errors, required: true, autocomplete: 'tel', hint: `With country code, e.g. +${esc(cc)}1712345678. A leading 0 is read as +${esc(cc)}.` })}
    ${field('display_name', 'Bot / User Name', { value: v.display_name, errors, required: true })}
    ${field('company', 'Company / business name', { value: v.company, errors })}
    ${field('email', 'Email (optional)', { type: 'email', value: v.email, errors })}
    ${field('password', 'Password', { type: 'password', errors, required: true, autocomplete: 'new-password', hint: 'At least 8 characters.' })}
    ${field('password2', 'Confirm password', { type: 'password', errors, required: true, autocomplete: 'new-password' })}
    ${field('notes', 'Additional info (optional)', { value: v.notes, errors, area: true })}
    <p><button class="primary">Sign up</button></p>
  </form></div><p class="muted">Already have an account? <a href="/auth/login">Log in</a></p>`, { narrow: true });
}

function loginPage({ error = '', phone = '' } = {}) {
  return layout('Log in', `<h1>Log in</h1><div class="card">
  <form method="post" action="/auth/login">
    ${error ? `<div class="banner bad">${esc(error)}</div>` : ''}
    ${field('phone', 'Phone number', { type: 'tel', value: phone, required: true, autocomplete: 'tel' })}
    ${field('password', 'Password', { type: 'password', required: true, autocomplete: 'current-password' })}
    <p><button class="primary">Log in</button></p>
  </form></div><p class="muted">No account yet? <a href="/auth/signup">Sign up</a></p>`, { narrow: true });
}

const wrongMsg = (bot, scanned) => `This bot is registered for +${esc(bot.wa_phone)}, but +${esc(scanned)} was scanned. Please scan with the correct phone.`;

function botsPage(user, items, flash) {
  const cards = items.map(({ bot, st, info }) => `
  <div class="card">
    <div class="row between"><h2 style="margin:0">${esc(bot.name)}</h2><span class="pill ${st.cls}">${esc(st.label)}</span></div>
    <div class="muted" style="margin:6px 0 10px">WhatsApp number: +${esc(bot.wa_phone)}${info ? ` · ${info.groups} group(s) · ${info.links} client group(s) linked` : ''}</div>
    ${st.key === 'wrong' ? `<div class="banner bad">${wrongMsg(bot, st.scanned)}</div>` : ''}
    ${bot.notes ? `<div class="muted" style="margin-bottom:10px">${esc(bot.notes)}</div>` : ''}
    <div class="row">
      <a class="btn primary" href="/bots/${bot.id}/open">Open</a>
      ${bot.desired_state === 'running'
        ? `<form method="post" action="/bots/${bot.id}/stop"><button>Stop</button></form>`
        : `<form method="post" action="/bots/${bot.id}/start"><button>Start</button></form>`}
      <form method="post" action="/bots/${bot.id}/restart"><button>Restart</button></form>
      <a class="btn danger" href="/bots/${bot.id}/delete">Delete</a>
    </div>
  </div>`).join('');
  return layout('My bots', `<div class="row between"><h1>My bots</h1><a class="btn primary" href="/bots/new">+ Add bot</a></div>
  ${flash ? `<div class="banner ok">${esc(flash)}</div>` : ''}
  ${cards || `<div class="card"><b>No bots yet</b>: <a href="/bots/new">add your first bot</a>.</div>`}
  <script>setTimeout(function(){ if (!document.hidden) location.reload(); }, 15000);</script>`, { nav: nav(user) });
}

function newBotPage(user, { v = {}, errors = {} } = {}) {
  return layout('Add bot', `<h1>Add bot</h1><div class="card">
  <div class="banner wait"><b>Use a dedicated number.</b> Don't use your main personal or business number.</div>
  <form method="post" action="/bots/new">
    ${errors._ ? `<div class="banner bad">${esc(errors._)}</div>` : ''}
    ${field('name', 'Bot / User Name', { value: v.name, errors, required: true, placeholder: 'Bot 1' })}
    ${field('wa_phone', 'WhatsApp number of this bot', { type: 'tel', value: v.wa_phone, errors, required: true, hint: 'With country code. You must scan the QR code with exactly this number.' })}
    ${field('notes', 'Notes (optional)', { value: v.notes, errors, area: true })}
    <p><button class="primary">Create bot and show QR code</button> <a class="btn" href="/bots">Cancel</a></p>
  </form></div>`, { narrow: true, nav: nav(user) });
}

function deletePage(user, bot, error) {
  return layout('Delete bot', `<h1>Delete bot</h1><div class="card">
  <div class="banner bad">This stops the bot and permanently deletes its WhatsApp login, <b>all its links</b>, and its log. This cannot be undone.</div>
  <form method="post" action="/bots/${bot.id}/delete">
    ${error ? `<div class="err">${esc(error)}</div>` : ''}
    <label for="confirm_name">Type the Bot / User Name to confirm: <b>${esc(bot.name)}</b></label>
    <input id="confirm_name" type="text" name="confirm_name" autocomplete="off" required>
    <p><button class="danger">Delete bot</button> <a class="btn" href="/bots">Cancel</a></p>
  </form></div>`, { narrow: true, nav: nav(user) });
}

function accountPage(user, { v, errors = {}, flash = '' } = {}) {
  v = v || user;
  return layout('Account', `<h1>Account</h1>
  ${flash ? `<div class="banner ok">${esc(flash)}</div>` : ''}
  <div class="card"><h2>Profile</h2><form method="post" action="/account">
    <div class="muted">Phone number: +${esc(user.phone)}</div>
    ${field('display_name', 'Bot / User Name', { value: v.display_name, errors, required: true })}
    ${field('company', 'Company / business name', { value: v.company, errors })}
    ${field('email', 'Email', { type: 'email', value: v.email, errors })}
    ${field('notes', 'Additional info', { value: v.notes, errors, area: true })}
    <p><button class="primary">Save</button></p></form></div>
  <div class="card"><h2>Change password</h2><form method="post" action="/account/password">
    ${field('current', 'Current password', { type: 'password', errors, required: true, autocomplete: 'current-password' })}
    ${field('password', 'New password', { type: 'password', errors, required: true, autocomplete: 'new-password', hint: 'At least 8 characters.' })}
    ${field('password2', 'Confirm new password', { type: 'password', errors, required: true, autocomplete: 'new-password' })}
    <p><button class="primary">Change password</button></p></form></div>`, { nav: nav(user) });
}

// Top bar injected into the bot's own page
function injectedBar(bot, st) {
  return `<style>.pbar{display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:#fff;border:1px solid #dfe3e8;border-radius:10px;padding:10px 16px;margin-bottom:16px}.pbar .sp{flex:1}.pbar form{margin:0}.pbar a{color:#128c4a}.pbar button{font:inherit;padding:4px 12px}</style>` +
    `<div class="pbar"><b>${esc(bot.name)}</b><span class="pill ${st.cls}">${esc(st.label)}</span><span class="sp"></span>` +
    `<a href="/bots">All bots</a><a href="/account">Account</a><form method="post" action="/auth/logout"><button>Log out</button></form></div>` +
    (st.key === 'wrong' ? `<div class="card" style="background:#fdecea;color:#c62828;border-color:#f3c3be">${wrongMsg(bot, st.scanned)}</div>` : '');
}

function stoppedPage(user, bot, st) {
  return layout(bot.name, `${injectedBar(bot, st)}<div class="card"><h2>${esc(bot.name)} is ${st.key === 'restarting' ? 'restarting' : 'not running'}</h2>
  <p class="muted">${st.key === 'restarting' ? 'The bot stopped unexpectedly and is being restarted. This page will retry shortly.' : 'Start the bot from the list of bots to use this page.'}</p>
  <a class="btn primary" href="/bots">Back to my bots</a></div>${st.key === 'restarting' ? '<script>setTimeout(function(){location.reload()},5000)</script>' : ''}`);
}

function messagePage(title, text) {
  return layout(title, `<div class="card"><h2>${esc(title)}</h2><p>${esc(text)}</p><a class="btn" href="/bots">Back to my bots</a></div>`, { narrow: true });
}

module.exports = { signupPage, loginPage, botsPage, newBotPage, deletePage, accountPage, injectedBar, stoppedPage, messagePage };
