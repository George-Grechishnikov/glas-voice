#!/usr/bin/env bash
# Private instance on WSL. Run manually after the distribution is started.
set -euo pipefail
umask 077
export GLAS_PRIVATE_SOCKET=1 PORT=4344
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
export LC_ALL=C.UTF-8
G="$HOME/glas"
if [ -f "$G/var/sip/t2-grant.json" ];then export GLAS_T2_GRANT="$G/var/sip/t2-grant.json";fi
export GLAS_GIGACHAT_DIR="$G/var/sip" GLAS_SPEECHKIT_DIR="$G/var/sip"
export PATH="$G/runtime/node/bin:$G/runtime/bin:/usr/lib/postgresql/18/bin:/usr/bin:/bin"
export PGDATA="$G/var/platform/db" PGUSER=grain PGHOST="$G/var/platform/socket" PGPORT=54379 PGDATABASE=postgres
pidfile="$G/var/platform/server.pid"
if [ -e "$G/runtime/giga-cuda" ];then export GLAS_GIGA_CUDA=1;else export GLAS_GIGA_CUDA=0;fi
function check_health() {
  local soc="$G/var/links/glas.sock"
  if ! test -S "$soc";then soc="$G/var/platform/glas.sock";fi
  test -S "$soc" && curl --unix-socket "$soc" --max-time 4 --fail --silent "http://127.0.0.1:4344/api/health"
}
function running_app() {
 test -f "$pidfile" || return 1
 id=$(cat "$pidfile")
 [[ "$id" =~ ^[0-9]+$ ]] && test -O "/proc/$id" && [ "$(readlink -f /proc/"$id"/cwd)" = "$(readlink -f "$G/current/platform")" ] && grep -aFq 'server/main.ts' "/proc/$id/cmdline"
}
function stop_app() {
 if running_app;then
  local info
  info=$(check_health) && [[ "$info" != *'"active":true'* ]] || { echo 'Busy or unavailable, not stopping';return 1; }
  kill -TERM "$id"
  for _ in {1..120};do test ! -f "$pidfile" && return 0;sleep .15;done
  return 1
 fi
}
function start_app() {
 if [ -f "$G/current/platform/server/private-pbx.ts" ];then
   export GLAS_PBX_DIR="$G/var/links" GLAS_DISABLE_CALLS=0
   "$G/current/sip-lab/linux/pbx.sh" start || return 1
   GLAS_WG_BIND=$("$G/current/sip-lab/linux/pbx.sh" binding) || return 1
   export GLAS_WG_BIND
 else
   unset GLAS_PBX_DIR GLAS_WG_BIND
   export GLAS_DISABLE_CALLS=1
 fi
 if ! pg_ctl status >/dev/null;then pg_ctl -l "$G/logs/postgres.log" -w start;fi
 if running_app;then check_health;return;fi
 cd -P "$G/current/platform"
 test -f "$PWD/dist/index.html" && test -x "$G/runtime/node/bin/node"
 nohup setsid -f "$G/runtime/node/bin/node" server/main.ts </dev/null >>"$G/logs/server.log" 2>&1
 for _ in {1..100}; do if check_health;then printf '\n';return;fi;sleep .15;done
 echo 'Failed to start the private server. See ~/glas/logs/server.log.' >&2;return 1
}
exec 9>"$G/tmp/cli.lock"
flock -w 15 9
case "$1" in
 status) check_health; printf '\n' ;;
 start) start_app 9>&- ;;
 stop) stop_app ;;
 pbx) "$G/current/sip-lab/linux/pbx.sh" status ;;
 doctor) python3 -IB "$G/current/sip-lab/linux/doctor.py" ;;
 check) "$G/current/sip-lab/linux/check.sh" ;;
 shutdown) stop_app; if test -x "$G/current/sip-lab/linux/pbx.sh";then "$G/current/sip-lab/linux/pbx.sh" stop;fi; if pg_ctl status >/dev/null;then pg_ctl -m fast -w stop 9>&-;fi ;;
 activate)
  [[ "$2" =~ ^b[0-9a-f]{11}$ ]]
  test -f "$G/releases/$2/platform/dist/index.html"
  (cd "$G/releases/$2"; sha256sum --check --quiet sources.sha256)
  if test -x "$G/releases/$2/sip-lab/linux/check.sh";then "$G/releases/$2/sip-lab/linux/check.sh"; fi
  old=$(readlink "$G/current" || true)
  stop_app
  ln -s "$G/releases/$2" "$G/tmp/next-$$"
  mv -T "$G/tmp/next-$$" "$G/current"
  if ! start_app 9>&-;then
    if [[ -n "$old" ]] && ! running_app; then
      ln -s "$old" "$G/tmp/prev-$$"
      mv -T "$G/tmp/prev-$$" "$G/current"
      start_app 9>&-
    fi
    exit 1
  fi ;;
 *) echo 'Usage: glas status|pbx|doctor|check|start|stop|shutdown|activate RELEASE' >&2;exit 2 ;;
esac
