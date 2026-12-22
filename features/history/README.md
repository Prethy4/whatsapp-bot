# Conversation history + PDF export

Records messages of **linked client groups** (from the day it is switched on; nothing is imported) in `history.db`, next to each bot's `bridge.db`. Service-line internal chat is not stored. No phone numbers are stored, only display names and WhatsApp ids.

- Recorded: client messages, replies delivered to the client (with the developer's name and service line), the default message (if enabled), edits and deletes (the original row is kept and marked).
- Media goes to the storage provider chosen by `STORAGE_PROVIDER` (`r2` default, `cloudinary`, `local`). Each row remembers its provider, so files stay downloadable after you switch. If a provider is missing settings or an upload fails, the file is kept in `history-media/` and retried (1 min, 5 min, 30 min, then hourly, 24 tries).
- The bot's page has a **Conversations** card with an Export PDF button. `GET /api/history/export`, `GET /media/:id` are behind the same login (through the panel: owner only).
- Old rows and files are deleted after `HISTORY_RETENTION_DAYS`.
- Every hook in `bot.js` is wrapped: an error here only prints a `[history]` line, forwarding is not affected. `HISTORY_ENABLED` other than `true` = everything off.

Settings: see the History section in `.env.example`.
