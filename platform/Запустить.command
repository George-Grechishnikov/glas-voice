#!/bin/bash
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p .runtime
export PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! curl --noproxy '*' -fsS --max-time 4 -o /dev/null http://127.0.0.1:4343/api/state 2>/dev/null; then
  echo 'Запускаю Глас…'
  nohup bash scripts/start.sh </dev/null >.runtime/start.log 2>&1 &
  pid=$!
  for ((i=0;i<180;i++)); do
    if curl --noproxy '*' -fsS --max-time 4 -o /dev/null http://127.0.0.1:4343/api/state 2>/dev/null; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then tail -10 .runtime/start.log; exit 1; fi
    sleep 1
  done
fi
curl --noproxy '*' -fsS --max-time 5 -o /dev/null http://127.0.0.1:4343/api/state
open http://127.0.0.1:4343/
