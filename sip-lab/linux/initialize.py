"""Initialize a single private Zoiper extension. Secrets never go into the image."""
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys
import tempfile


ROOT = Path.home() / "glas"
PBX = ROOT / "var/pbx"
CONF = PBX / "asterisk"
PHONE = ROOT / "var/phone"
WG = ROOT / "runtime/net/usr/bin/wg"
SERVER = "10.76.43.1"
CLIENT = "10.76.43.2"


def directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    if path.resolve() != path or path.owner() != ROOT.owner() or path.stat().st_mode & 0o077:
        raise ValueError(f"Unprotected directory {path.name}")


def write(path, content):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as out:
        out.write(content)
    os.replace(out.name, path)


def saved(path, generate):
    if not path.exists():
        with path.open("x") as f:
            f.write(generate())
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o600):
        raise ValueError("Invalid secret file")
    value = path.read_text().strip()
    if not value or not value.isascii() or any(c in value for c in "\r\n;[] "):
        raise ValueError("Invalid configuration")
    return value


def key(command, private=""):
    return subprocess.check_output([WG, command], input=private, text=True).strip()


def wireguard():
    # Never mount the subscriber's credentials or the CRM directory in the PBX.
    server = saved(ROOT / "var/wg-server", lambda: key("genkey"))
    client = saved(PHONE / "private", lambda: key("genkey"))
    shared = saved(PHONE / "shared", lambda: key("genpsk"))
    write(PHONE / "server.pub", key("pubkey", server) + "\n")
    write(PBX / "vpn.conf", f"""[Interface]
PrivateKey = {server}
ListenPort = 51820

[Peer]
PublicKey = {key("pubkey", client)}
PresharedKey = {shared}
AllowedIPs = {CLIENT}/32
""")


def configure():
    user = saved(PHONE / "sip-pass", lambda: secrets.token_hex(12))
    control = saved(ROOT / "var/sip/ami", lambda: secrets.token_hex(32))
    template = Path(__file__).resolve().parent / "config"
    # Keep module defaults from the pinned image without loading the stock
    # extensions or any of the demo accounts.
    for module in ("stasis", "pjproject", "indications", "features", "acl", "udptl",
                   "ccss", "resolver_unbound"):
        write(CONF / (module + ".conf"), f"#include /etc/asterisk/{module}.conf\n")
    for module in ("cdr", "cel"):
        write(CONF / (module + ".conf"), "[general]\nenable=no\n")
    write(CONF / "chan_websocket.conf", "[global]\ncontrol_message_format=plain-text\n")
    for path in sorted(template.glob("*.conf")):
        text = path.read_text().replace("@SERVER@", SERVER).replace("@CLIENT@", CLIENT)
        write(CONF / path.name, text.replace("@AMI@", control).replace("@PASSWORD@", user))


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) > 1:
        raise SystemExit("No credentials on the command line")
    for folder in (ROOT, ROOT / "var", ROOT / "var/sip", ROOT / "var/links", PBX, CONF, PHONE):
        directory(folder)
    wireguard()
    configure()
