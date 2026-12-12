# WhatsApp Group Bridge

Client groups ↔ service lines, through one bot number.

- A message in a **client group** is copied to every **service line** linked to it.
- A service line member **swipe-replies** that copy → the reply is posted in the client group by the bot.
- No reply within **10 minutes** → the client group gets a default "we're reviewing it" message.
- One client group can link to several service lines, and one service line can serve many client groups.
- Links are made with WhatsApp commands (with YES/NO confirmation) or by importing a CSV on the web page.

---

## 1. Deploy on a VPS (about 20 minutes)

**Server:** Ubuntu 24.04, smallest plan (1 CPU, 1–2 GB RAM), Singapore or Bangalore region
(DigitalOcean, Hetzner, Vultr or Linode).

### 1.1 Install Node.js and PM2 (on the server)
```
ssh root@SERVER_IP
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt install -y nodejs build-essential unzip
npm install -g pm2
```

### 1.2 Upload the bot (from your laptop)
```
scp wa-group-bridge.zip root@SERVER_IP:/root/
```
To keep your existing links, also upload your current database:
```
scp bridge.db root@SERVER_IP:/root/
```

### 1.3 Install (on the server)
```
cd /root
unzip wa-group-bridge.zip
cd wa-group-bridge
mv /root/bridge.db . 2>/dev/null   # only if you uploaded one
npm install
cp .env.example .env
nano .env                          # set WEB_PASSWORD, save with Ctrl+O, Enter, Ctrl+X
```

### 1.4 Start it permanently
```
pm2 start bot.js --name wa-bridge
pm2 save
pm2 startup        # then run the command it prints
```

**Stop the bot on your laptop** before logging in on the server. Only one copy may run.

---

## 2. Open the web page and log in with the QR code

The web page only listens on the server itself (safest). Open it with an SSH tunnel.

**From your laptop:**
```
ssh -L 3000:127.0.0.1:3000 root@SERVER_IP
```
Keep that window open, then open **http://localhost:3000** in your browser and log in with `WEB_USER` / `WEB_PASSWORD`.

On the bot phone: WhatsApp → **Settings → Linked devices**. Log out any old "Chrome / Ubuntu" device, then **Link a device** and scan the QR code on the page.
The page turns **Connected** within a few seconds.

**Optional, a permanent address** like `https://bot.yourcompany.com`: point a subdomain's DNS (A record) to the server IP, then on the server:
```
apt install -y caddy
echo 'bot.yourcompany.com {
  reverse_proxy 127.0.0.1:3000
}' > /etc/caddy/Caddyfile
systemctl restart caddy
```
Caddy sets up HTTPS automatically. Keep `WEB_HOST=127.0.0.1`.

> The QR code gives full access to the WhatsApp number. Never open the page on plain `http://SERVER_IP:3000` over the internet, and use a strong password.

---

## 3. Link groups

The bot number must be a member of every client group and service line.

### Option A: CSV import (many groups at once)
1. Make a CSV with two columns (see `links-example.csv`):

   | client_group | service_line |
   |---|---|
   | ABC Corp | Service Line - Web |
   | XYZ Ltd | Service Line - Web; Service Line - Mobile |

   - One link per row, **or** several service lines in one cell separated by `;`
   - Use the **exact WhatsApp group name** or a code like `G19`
   - Header names just need to contain "client" and "service"/"line"
2. Web page → **Import links from CSV** → choose the file → **Preview**.
3. Check the list and the "skipped rows" (name not found, two groups with the same name, …).
4. Click **Yes, save these links**.

"Replace all existing links" removes every current link first, so the CSV becomes the full list.

You can also import from WhatsApp: send the CSV file to "Message yourself" on the bot phone with the caption `/import`, then reply **YES**.

### Option B: WhatsApp commands
From the bot phone, in **"Message yourself"** (never inside a client group):

```
/groups                 list groups and codes
/link G20 G19           link client group G20 to service line G19
/link G20 G19 G21       link G20 to two service lines
/unlink G20 G19         remove one link
/unlink G20             remove all links of G20
/links                  show all links
/status                 client groups waiting for a reply
/help                   all commands
```
Every change shows what will happen and waits for **YES** or **NO** (expires after 3 minutes).

Optional admin group: create a group with the bot in it, send `/adminhere` from the bot phone inside it and answer YES.
Anyone in that group can then use the commands.

---

## 4. How the team uses it

- **Clients** write in their group as usual.
- **Service line** members see `[G20 · ABC Corp | Client name]` + the message.
  **Swipe right and reply** → the bot posts the reply in the client group.
- Normal messages in a service line (not swipe-replies) stay internal.
- If a client group is linked to several service lines and one answers, the others get
  "✓ … was answered by …" so nobody replies twice.

---

## 5. Settings

At the top of `bot.js`, in `SETTINGS`:

| Setting | Default | Meaning |
|---|---|---|
| replyTimeoutMinutes | 10 | Minutes before the default message |
| defaultMessage | "Thanks for your message…" | Text sent after the timeout |
| defaultCooldownMinutes | 60 | Don't repeat the default message in the same group within this time |
| forwardLabel | 'full' | 'full', 'group' or 'none' — label on forwarded messages |
| notifyOtherLines | true | Tell other service lines when one has replied |
| sendDelayMs | 1500 | Pause between messages the bot sends |

After a change: `pm2 restart wa-bridge`

---

## 6. Everyday commands (on the server)

```
pm2 logs wa-bridge        live log
pm2 restart wa-bridge     restart
pm2 stop wa-bridge        pause the bot
pm2 start wa-bridge       start again
```

**Backup:** copy `bridge.db` (links and message log) regularly, for example
`scp root@SERVER_IP:/root/wa-group-bridge/bridge.db .`

**Update the code:** upload the new files, then `npm install && pm2 restart wa-bridge`.
`auth/` (login) and `bridge.db` (links) are kept.

---

## Notes

- Uses Baileys, an unofficial WhatsApp Web library. WhatsApp can ban the number without warning:
  use a dedicated number, keep a backup number, add it to groups gradually.
- Logged out? Web page → **Reset login** → scan the new QR code.
- Edits, deletes and reactions are not copied across.
- Upgrading from the first version: existing links are moved automatically to the new service-line links.

---

## Panel: accounts and several bots

The panel lets several people each run their own WhatsApp bots from one server. Every bot is a separate
`bot.js` process with its own login (`auth/`), database (`bridge.db`), internal port, password and log file
under `data/bots/<botId>/`. Bots never share anything.

> The CSV import is switched off for now (`CSV_IMPORT_ENABLED` in `web.js`, `csvImportEnabled` in `bot.js`).
> Use **Link groups** on the page or `/link` in WhatsApp.

**Run it locally**

1. Copy the "Panel" lines of `.env.example` into `.env`.
2. `npm install`, then `npm run panel`, then open http://localhost:3060
3. Sign up, **+ Add bot**, enter the bot's WhatsApp number, scan the QR code with exactly that phone.

`npm start` still runs a single bot the old way. Don't run it and the panel with the same login at the same time.
If both use port 3060 (`WEB_PORT` / `PANEL_PORT`), change one.

**Move the bot you already run into an account**

```
node panel/import-existing-bot.js --user-phone 8801XXXXXXXXX --bot-name "Bot 1" --wa-phone 8801YYYYYYYYY
```

Create the account in the panel first and stop the old bot (`npm start` / pm2) before running this.
`auth/` and `bridge.db` are copied, not moved, so they stay as a backup. The imported bot starts as "Stopped";
press **Start** once the old bot is stopped.

**Deploy**

- Run only the panel under PM2: `pm2 start panel/server.js --name wa-panel`. Do **not** also run `bot.js` with PM2; the panel starts the bots.
- Keep `PANEL_HOST=127.0.0.1` and put Caddy (HTTPS) in front, or use an SSH tunnel. With HTTPS set `PANEL_SECURE_COOKIES=true` and `PANEL_TRUST_PROXY=true`.
- Each bot uses roughly 100–200 MB RAM. Size the server for the number of bots.
- Back up the whole `data/` folder (accounts, logins, links).
- Bot logs: `data/bots/<botId>/bot.log` (rotated at about 5 MB).
