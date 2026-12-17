#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ -f .runtime/server.pid ]]; then
  pid=$(cat .runtime/server.pid)
  if [[ "$(ps -p "$pid" -o command= || true)" == *"node server/main.ts" ]] && lsof -a -p "$pid" -d cwd -Fn | grep -Fxq "n$PWD"; then
    kill -TERM "$pid"
    for ((i=0;i<80;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .2; done
    if kill -0 "$pid" 2>/dev/null; then echo 'Сервер завершает работу. Повторите после окончания текущей операции.'; exit 1;fi
  fi
fi
if pg_ctl -D "$PWD/.runtime/db" status >/dev/null; then pg_ctl -D "$PWD/.runtime/db" -m fast -w stop;fi
