#!/bin/sh
# Inside a rootless network namespace. The only published port is WireGuard.
set -eu
umask 077
ulimit -c 0
mkdir -p /run/asterisk
ip link add wg-glas type wireguard
wg setconf wg-glas /private/vpn.conf
ip addr add 10.76.43.1/32 dev wg-glas
ip link set wg-glas mtu 1280 up
ip route add 10.76.43.2/32 dev wg-glas

# These are fixed endpoints. No general access to the host or its filesystem.
socat UNIX-LISTEN:/links/ami.sock,mode=0600,unlink-early,fork TCP4:127.0.0.1:15038 &
ami=$!
socat TCP4-LISTEN:8787,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/links/media.sock &
voice=$!
socat TCP4-LISTEN:4344,bind=10.76.43.1,range=10.76.43.2/32,reuseaddr,fork UNIX-CONNECT:/links/glas.sock &
crm=$!
asterisk -C /private/asterisk/asterisk.conf -f -n &
pbx=$!
stop() {
    trap - INT TERM
    kill -TERM "$pbx" "$ami" "$voice" "$crm" 2>/dev/null || true
    wait || true
}
trap 'stop; exit 0' TERM INT
wait -n "$pbx" "$voice" "$ami" "$crm" || true
stop
exit 1
