# syntax=docker/dockerfile:1
# ---------- build stage: install deps (native module better-sqlite3 + git-hosted Baileys deps) ----------
FROM node:22-bookworm-slim AS deps
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
 && npm cache clean --force

# ---------- runtime stage ----------
FROM node:22-bookworm-slim
# tini = proper PID 1 (forwards SIGTERM so bots shut down cleanly, reaps zombies)
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PANEL_HOST=0.0.0.0 \
    PANEL_PORT=3060 \
    PANEL_DATA_DIR=/data \
    PANEL_TRUST_PROXY=true \
    PANEL_SECURE_COOKIES=true \
    LOG_LEVEL=info \
    BAILEYS_LOG_LEVEL=warn \
    TZ=UTC
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY logger.js bot.js db.js web.js ./
COPY panel ./panel
COPY features ./features
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i "s/\r$//" /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh && mkdir -p /data && chown -R node:node /app /data
VOLUME ["/data"]
EXPOSE 3060
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PANEL_PORT||3060)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "panel/server.js"]
