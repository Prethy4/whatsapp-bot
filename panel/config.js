// Panel configuration (read from the project's .env; none of these secrets are passed to bots)
const path = require('path');
const ROOT = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

const bool = (v) => String(v || '').toLowerCase() === 'true';

module.exports = {
  ROOT,
  DATA_DIR: path.resolve(process.env.PANEL_DATA_DIR || path.join(ROOT, 'data')),
  PORT: Number(process.env.PANEL_PORT || 3060),
  HOST: process.env.PANEL_HOST || '127.0.0.1',
  SECURE_COOKIES: bool(process.env.PANEL_SECURE_COOKIES),
  TRUST_PROXY: bool(process.env.PANEL_TRUST_PROXY), // true when behind Caddy/nginx (uses X-Forwarded-For for the log-in rate limit)
  DEFAULT_COUNTRY_CODE: String(process.env.DEFAULT_COUNTRY_CODE || '880').replace(/\D/g, ''),
  BOT_PORT_START: Number(process.env.BOT_PORT_START || 4100),
};
