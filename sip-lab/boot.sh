#!/bin/sh
# Runs only inside the Alpine VM.
export PATH=/bin:/sbin:/usr/bin:/usr/sbin
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t devtmpfs devtmpfs /dev
exec </dev/console >/dev/console 2>&1
mkdir -p /dev/pts /dev/shm
mount -t devpts devpts /dev/pts
mount -t tmpfs tmpfs /dev/shm
hostname sip-lab
for item in virtio_mmio rng-core virtio-rng failover net_failover virtio_net; do
  insmod /kmod/$item.ko || true
done
ip link set lo up
ip link set eth0 up
ip addr add 10.0.2.15/24 dev eth0
ip route add "$(cat /lab/subnet)" via 10.0.2.2
ip addr show eth0
echo /repo > /etc/apk/repositories
echo 'nameserver 10.0.2.3' > /etc/resolv.conf
echo '10.0.2.15 sip-lab' >> /etc/hosts
if ! apk --no-network --no-progress add asterisk asterisk-sample-config asterisk-opus asterisk-srtp; then
  echo 'Package check failed'
  poweroff -f
  sleep 120
fi
mkdir -p /run/asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /var/cache/asterisk
cp /lab/*.conf /etc/asterisk/
chown -R asterisk:asterisk /run/asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /var/cache/asterisk /etc/asterisk
chmod 640 /etc/asterisk/*.conf
ulimit -c 0
echo 'Starting isolated Asterisk'
/usr/sbin/asterisk -U asterisk -G asterisk -f -n -vvv
echo 'Asterisk exited'
poweroff -f
sleep 10
