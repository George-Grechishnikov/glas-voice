#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
umask 077
if [[ -f .runtime/server.pid ]]; then
  pid=$(cat .runtime/server.pid)
  if [[ "$(ps -p "$pid" -o command= || true)" == *"node server/main.ts" ]] && lsof -a -p "$pid" -d cwd -Fn | grep -Fxq "n$PWD"; then
    echo "Глас уже запущен · http://127.0.0.1:${PORT:-4343}"
    exit 0
  fi
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(+process.versions.node.split(".")[0] < 26 ? 1 : 0)'; then echo "Нужен Node.js 26 или новее";exit 1;fi
if ! command -v pg_ctl >/dev/null; then echo "Установите PostgreSQL 17";exit 1;fi
if [[ ! -d ../sip-lab/voice/node_modules/ws || ! -d ../sip-lab/voice/node_modules/@ozymandiasthegreat/vad ]]; then npm --prefix ../sip-lab/voice ci --no-fund --no-audit --ignore-scripts;fi
mkdir -p .runtime/{db,socket,audio}
if [[ ! -x node_modules/.bin/vite ]]; then npm ci --no-fund --no-audit --ignore-scripts; fi
if [[ ! -f .runtime/db/PG_VERSION ]]; then
  initdb -D "$PWD/.runtime/db" --encoding=UTF8 --locale="${PG_LAB_LOCALE:-en_US.UTF-8}" -U grain --auth-local=trust --auth-host=reject >/dev/null
fi
if ! pg_ctl -D "$PWD/.runtime/db" status >/dev/null; then
  pg_ctl -D "$PWD/.runtime/db" -l "$PWD/.runtime/pg.log" -o "-c listen_addresses='' -k '$PWD/.runtime/socket' -p 54379" -w start
fi
if [[ "${1:-}" = db ]]; then exit 0; fi
npm run build
exec node server/main.ts
