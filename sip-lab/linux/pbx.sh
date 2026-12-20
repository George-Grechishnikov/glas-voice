#!/usr/bin/env bash
# Only for the dedicated Linux user running this instance.
set -euo pipefail
umask 077
cd "$HOME/glas"
dir="$(cd "$(dirname "$0")" && pwd -P)"
export PATH="$PWD/runtime/net/usr/bin:/usr/bin:/bin"
export LD_LIBRARY_PATH="$PWD/runtime/net/usr/lib/x86_64-linux-gnu"
name=glas-pbx
# A running container keeps the previous bind mount across a release switch.
# Recreate it only when the image, startup code or PBX templates have changed.
fingerprint=$(
  (cd "$dir"; sha256sum pbx.sh entrypoint.sh initialize.py config/*.conf; cat "$HOME/glas/runtime/pbx-image") |
    sha256sum | cut -d' ' -f1
)
function glasPodman() { /usr/bin/podman --cgroup-manager=cgroupfs --log-level=error "$@"; }
function asteriskQuery() {
  glasPodman exec "$name" asterisk -C /private/asterisk/asterisk.conf -rx "$1"
}
function pbxReady() {
  test -S var/links/ami.sock &&
  [[ "$(glasPodman port "$name")" == '51820/udp -> 127.0.0.1:51820' ]] &&
  [[ "$(glasPodman exec "$name" wg show wg-glas listen-port)" == 51820 ]] &&
  asteriskQuery 'module show like res_timing' | grep -Eq 'res_timing_[^ ]+ +.+ +[0-9]+ +Running' &&
  asteriskQuery 'module show like chan_websocket' | grep -Eq 'chan_websocket.so +.+ +[0-9]+ +Running' &&
  asteriskQuery 'module show like chan_pjsip' | grep -Eq 'chan_pjsip.so +.+ +[0-9]+ +Running' &&
  asteriskQuery 'pjsip show endpoints' | grep -Eq 'Endpoint: +labuser +' &&
  asteriskQuery 'core show channels count' | grep -q 'active channel'
}
function isOurs() {
  [[ "$(glasPodman inspect -f '{{index .Config.Labels "app.glas.role"}}' "$name")" == 'private-pbx' ]]
}
function usesConfig() {
  [[ "$(glasPodman inspect -f '{{index .Config.Labels "app.glas.config"}}' "$name")" == "$fingerprint" ]]
}
function stopIdle() {
  asteriskQuery 'core show channels count' | grep -Eq '^0 active channels?$' || return 1
  glasPodman stop --time 15 "$name" >/dev/null
}
function startPbx() {
  if glasPodman container exists "$name"; then
    isOurs || return 1
    if [[ "$(glasPodman inspect -f '{{.State.Running}}' "$name")" == true ]]; then
      if usesConfig; then
        pbxReady
        return
      fi
      stopIdle || return 1
    fi
    glasPodman rm "$name" >/dev/null
  fi
  python3 -IB "$dir/initialize.py"
  glasPodman run --name "$name" -d --label app.glas.role=private-pbx --label "app.glas.config=$fingerprint" \
    --cgroups=disabled --pull=never --read-only --cap-drop=ALL --cap-add=NET_ADMIN \
    --security-opt=no-new-privileges --network=slirp4netns:allow_host_loopback=false,enable_ipv6=false \
    --publish 127.0.0.1:51820:51820/udp --dns 10.0.2.3 --log-opt max-size=2mb \
    --volume "$PWD/var/pbx:/private:ro" --volume "$PWD/var/links:/links:rw" \
    --volume "$dir/entrypoint.sh:/start:ro" \
    "$(cat runtime/pbx-image)" /bin/sh /start >/dev/null
  for _ in {1..50}; do
    if pbxReady 2>/dev/null; then return; fi
    sleep .25
  done
  echo "PBX did not become ready" >&2
  return 1
}
exec 8>tmp/pbx.lock
flock -w 25 8
case "$1" in
  start) startPbx 8>&- ;;
  status) isOurs && usesConfig && pbxReady && asteriskQuery 'core show channels count' ;;
  binding) isOurs && glasPodman port "$name" 51820/udp ;;
  stop)
    if glasPodman container exists "$name"; then
      isOurs
      if [[ "$(glasPodman inspect -f '{{.State.Running}}' "$name")" == true ]]; then stopIdle; fi
    fi ;;
  *) echo 'Usage: pbx.sh start|stop|status|binding' >&2; exit 2 ;;
esac
