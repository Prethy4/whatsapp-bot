#!/bin/sh
# Prepares the persistent volume, then starts the panel as the unprivileged "node" user.
set -eu
ts() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
log() { echo "$(ts) $1 [entrypoint] $2"; }

DATA="${PANEL_DATA_DIR:-/data}"
log INFO "Container starting: uid=$(id -u) data=$DATA node=$(node -v) tz=${TZ:-UTC}"

mkdir -p "$DATA/bots"
if [ "$(id -u)" = "0" ]; then
  # Named volumes are created root-owned; fix ownership so the node user can write.
  if [ "$(stat -c %u "$DATA")" != "$(id -u node)" ] || [ "$(stat -c %u "$DATA/bots")" != "$(id -u node)" ]; then
    log INFO "Fixing ownership of $DATA (this can take a while for big volumes)"
    chown -R node:node "$DATA"
  fi
  if [ "${PANEL_SECURE_COOKIES:-}" != "true" ]; then
    log WARN "PANEL_SECURE_COOKIES is not true; log-in cookies will be sent over plain HTTP"
  fi
  log INFO "Dropping privileges to user node and starting: $*"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

if ! touch "$DATA/.write-test" 2>/dev/null; then
  log ERROR "$DATA is not writable by uid $(id -u). Fix the volume permissions."
  exit 1
fi
rm -f "$DATA/.write-test"
log INFO "Starting: $*"
exec "$@"
