"""Read-only checks for the loopback deployment. Never dial, register or probe the WAN."""
import json
import os
from pathlib import Path
import re
import subprocess
import time


ROOT = Path.home() / "glas"
PBX = Path(__file__).resolve().with_name("pbx.sh")
LOCAL = "127.0.0.1:51820"
PRIVATE = "10.76.43.1"
PEER = "10.76.43.2"


def command(*args):
    # Keep raw output private, including peer identities and provider errors.
    return subprocess.check_output(args, cwd=ROOT, timeout=12, text=True,
                                   stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL).strip()


def inside(*args):
    return command("/usr/bin/podman", "--cgroup-manager=cgroupfs", "--log-level=error",
                   "exec", "glas-pbx", *args)


def local_api(path):
    return json.loads(command("curl", "-q", "--unix-socket", ROOT / "var/links/glas.sock",
                              "--noproxy", "*", "--max-time", "6", "--fail", "--silent",
                              "http://127.0.0.1:4344/api/" + path))


def listeners():
    if command(PBX, "binding") != LOCAL:
        raise ValueError()
    # Check actual WSL sockets in addition to the container's declared mapping.
    ports = {"51820", "5060", "4344", "8787", "15038", "54379"}
    bound = []
    for row in command("ss", "-H", "-lntu").splitlines():
        protocol, _, _, _, address, *_ = row.split()
        if address.rsplit(":", 1)[-1] in ports:
            bound.append((protocol, address))
    if bound != [("udp", LOCAL)]:
        raise ValueError()
    return f"только {LOCAL}/UDP на хосте WSL"


def tunnel():
    route = inside("ip", "-4", "route", "get", PEER).split()
    if route[:5] != [PEER, "dev", "wg-glas", "src", PRIVATE]:
        raise ValueError()
    peer, allowed = inside("wg", "show", "wg-glas", "allowed-ips").split()
    key, stamp = inside("wg", "show", "wg-glas", "latest-handshakes").split()
    if not peer or key != peer or allowed != PEER + "/32":
        raise ValueError()
    age = int(time.time()) - int(stamp)
    if age < 0:
        raise ValueError()
    recently = f"последнее рукопожатие {age} с назад" if int(stamp) else "рукопожатий ещё не было"
    return f"маршрут к {allowed} через wg-glas, {recently}"


def asterisk():
    command(PBX, "status")
    report = inside("asterisk", "-C", "/private/asterisk/asterisk.conf", "-rx", "timing test")
    match = re.search(r"(\d+) milliseconds, and we got (\d+) timer ticks", report)
    if not match or "'timerfd'" not in report or not 950 <= int(match[1]) <= 1100 or match[2] != "50":
        raise ValueError()
    return f"PJSIP, WebSocket, timerfd · 50 тактов за {match[1]} мс"


def platform():
    health = local_api("health")
    if not health.get("ok") or not health.get("database"):
        raise ValueError()
    return "CRM и PostgreSQL доступны через локальные сокеты"


def phone():
    value = local_api("phone")
    if not (value["online"] and value["vpnLocalOnly"] and value["vpnHost"] == PRIVATE):
        raise ValueError()
    return "внутренний клиент зарегистрирован" if value["registered"] else "АТС доступна, клиента сейчас нет"


def main():
    checks = [("Порты", listeners), ("WireGuard", tunnel), ("Asterisk", asterisk),
              ("Данные", platform), ("Линия", phone)]
    failed = False
    for title, check in checks:
        try:
            print(f"OK   {title} · {check()}", flush=True)
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
            print(f"FAIL {title} · требуется проверка", flush=True)
            failed = True
    return int(failed)


if __name__ == "__main__":
    os.umask(0o077)
    raise SystemExit(main())
