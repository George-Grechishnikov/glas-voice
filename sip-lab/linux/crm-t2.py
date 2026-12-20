"""Single-call controller in the iPhone owner's PipeWire session.

Only the CRM can supply the fixed target and ephemeral media URL via stdin.
EOF is a stop request, including if the CRM exits during setup or speech.
"""
import json
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import time

import dbus

SERVICE = "org.pipewire.Telephony"
ROOT = "/org/pipewire/Telephony"
GATEWAY = SERVICE + ".AudioGateway1"
TRANSPORT = SERVICE + ".AudioGatewayTransport1"
CALL = SERVICE + ".Call1"
BRIDGE = Path(__file__).resolve().parent
SETUP_SECONDS = 28
RING_SECONDS = 45
CONFIRM_SECONDS = .5
ACTIVE_SECONDS = 178
SCO_RECOVERY_SECONDS = .5


def emit(event):
    print(event, flush=True)


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def matches(number, dest):
    digits = re.sub(r"\D", "", number)
    return digits in (dest[1:], "8" + dest[2:], dest[2:])


class AnswerWindow:
    """Only the first network alert starts the recipient's answer clock."""

    def __init__(self, start):
        self.deadline = start + SETUP_SECONDS
        self.alerting = False
        self.confirm_at = None

    def expired(self, state, now):
        require(state in ("dialing", "alerting"), "changed")
        if state == "alerting" and not self.alerting:
            self.alerting = True
            self.deadline = now + RING_SECONDS
            self.confirm_at = None
            emit("alerting")
        if now < self.deadline:
            return False
        # Keep polling both HFP and the control pipe during this short grace.
        # A late alert changes the phase once. Repeated alerts never extend it.
        if self.confirm_at is None:
            self.confirm_at = now + CONFIRM_SECONDS
            emit("alert_recheck" if self.alerting else "dial_recheck")
        return now >= self.confirm_at


class Phone:
    def __init__(self):
        self.bus = dbus.SessionBus()
        self.owner = self.bus.get_name_owner(SERVICE)
        # Reuse the same pinned device as the audio router. Never take the
        # first available Bluetooth phone or switch sessions mid-call.
        self.address = re.search(
            r"export const addr='([0-9A-F:]{17})'", (BRIDGE / "routes.mjs").read_text()
        ).group(1)
        self.gate, _ = self.gateway()

    def interface(self, path, interface):
        obj = self.bus.get_object(self.owner, path, introspect=False)
        return dbus.Interface(obj, interface)

    def objects(self, path):
        return self.interface(path, "org.freedesktop.DBus.ObjectManager").GetManagedObjects(timeout=1)

    def gateway(self):
        gates = [(k, v) for k, v in self.objects(ROOT).items() if GATEWAY in v]
        require(len(gates) == 1 and gates[0][1][GATEWAY]["Address"] == self.address, "wrong_device")
        return gates[0]

    def calls(self):
        return [(k, v[CALL]) for k, v in self.objects(self.gate).items() if CALL in v]

    def check(self):
        gate, device = self.gateway()
        require(gate == self.gate and not device[TRANSPORT]["RejectSCO"], "unavailable")
        require(device[GATEWAY]["MicrophoneVolume"] > 0, "muted")
        require(not self.calls() and device[TRANSPORT]["State"] == "idle", "busy")
        require(os.access(BRIDGE / "run.sh", os.X_OK), "unavailable")

    def current(self, dest):
        calls = self.calls()
        if not calls:
            return None
        require(len(calls) == 1, "other_call")
        path, info = calls[0]
        require(path.startswith(self.gate + "/") and not info.get("Multiparty", True), "other_call")
        require(matches(info.get("LineIdentification", ""), dest), "other_call")
        return path, str(info["State"])

    def hangup(self, dest, target, *, waiting=None):
        # Never use HangupAll. Re-read ID, number and state immediately before Hangup.
        current = self.current(dest)
        if not current:
            return None
        path, state = current
        require(path == target, "other_call")
        if waiting and (state == "active" or state == "alerting" and not waiting.alerting):
            return state
        require(state in ("active", "dialing", "alerting"), "changed")
        self.interface(target, CALL).Hangup(timeout=2)
        return "hung_up"

    def wait_idle(self):
        for _ in range(10):
            if not self.calls():
                emit("idle")
                return
            time.sleep(.10)
        emit("check_line")


def ports_ready():
    graph = json.loads(subprocess.check_output(["pw-dump"], timeout=1))
    streams = {n["id"]: n["info"]["props"]["media.class"] for n in graph
               if n["type"].endswith(":Node") and
               n["info"]["props"].get("api.bluez5.profile") == "headset-audio-gateway"}
    # Exact ownership, serial numbers, port direction and absence of foreign
    # links are validated again by the installed bridge before any PCM is sent.
    return len(streams) == 2 and all(any(
        p["type"].endswith(":Port") and p["info"]["props"].get("node.id") == node
        for p in graph) for node in streams)


def run(phone, dest, url):
    require(re.fullmatch(r"\+79[0-9]{9}", dest), "invalid_request")
    require(re.fullmatch(r"ws://127\.0\.0\.1:[0-9]{1,5}/media\?calltag=[a-f0-9]{32}", url), "invalid_request")
    target = active = bridge = None
    sco_lost_at = None
    requested = connected = released = False
    phone.check()
    if select.select([sys.stdin], [], [], 0)[0]:
        return
    start = time.monotonic()
    waiting = AnswerWindow(start)
    try:
        # One attempt only. D-Bus timeouts may indicate an uncertain outcome.
        emit("dial_started")
        try:
            phone.interface(phone.gate, GATEWAY).Dial(dest, timeout=4)
        except dbus.DBusException:
            if not phone.current(dest):
                raise
        while not select.select([sys.stdin], [], [], .08)[0]:
            current = phone.current(dest)
            now = time.monotonic()
            if not current:
                if not target and now - start < 3:
                    continue
                released = True
                if active is not None:
                    emit("remote_end")
                else:
                    emit("alert_ended" if waiting.alerting else "dial_ended")
                return
            path, state = current
            if target is None:
                require(state in ("active", "dialing", "alerting"), "other_call")
                target = path
                emit("dialing")
            require(path == target, "other_call")
            if state != "active":
                require(active is None, "changed")
                if not waiting.expired(state, now):
                    continue
                # The last read may already show an answer. Do not send an
                # irreversible timeout event to the CRM until this is checked.
                released = True
                state = phone.hangup(dest, target, waiting=waiting)
                if state is None:
                    emit("alert_ended" if waiting.alerting else "dial_ended")
                    return
                if state == "hung_up":
                    emit("unanswered" if waiting.alerting else "dial_timeout")
                    return
                released = False
                now = time.monotonic()
                if state == "alerting":
                    waiting.expired(state, now)
                    continue

            if active is None:
                active = now
                emit("answered")
            if now - active >= ACTIVE_SECONDS:
                emit("time_limit")
                return
            gate, device = phone.gateway()
            require(gate == phone.gate, "wrong_device")
            sco = device[TRANSPORT]["State"]
            if sco == "active":
                if not connected:
                    emit("sco")
                connected = True
                sco_lost_at = None
            elif connected:
                # The SCO transport can briefly renegotiate while the same
                # HFP call stays active. Keep polling the call and the bridge
                # without dialing, reactivating SCO or restarting the bridge.
                if sco_lost_at is None:
                    sco_lost_at = now
                require(sco in ("pending", "idle") and now - sco_lost_at < SCO_RECOVERY_SECONDS,
                        "sco_unavailable")
            else:
                require(now - active < 5, "sco_unavailable")
                if sco == "idle" and not requested and now - active > .28:
                    requested = True
                    phone.interface(gate, TRANSPORT).Activate(timeout=1)
            if bridge is None and sco_lost_at is None and sco in ("pending", "active") and ports_ready():
                bridge = subprocess.Popen([str(BRIDGE / "run.sh"), "--auto"], stdin=subprocess.PIPE,
                                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                bridge.stdin.write(url.encode())
                bridge.stdin.close()
            if bridge and bridge.poll() is not None:
                emit("bridge_end")
                return
    finally:
        try:
            if target is None and not released:
                # The CRM could close its pipe while Dial was awaiting a reply.
                pending = phone.current(dest)
                if pending and pending[1] in ("dialing", "alerting", "active"):
                    target = pending[0]
            if target is not None:
                if not released:
                    phone.hangup(dest, target)
                phone.wait_idle()
        finally:
            if bridge:
                if bridge.poll() is None:
                    bridge.terminate()
                    try:
                        bridge.wait(timeout=1)
                    except subprocess.TimeoutExpired:
                        bridge.kill()
                        bridge.wait()
                for row in bridge.stderr.read().decode(errors="replace").splitlines():
                    if row in ("RX connected", "TX connected"):
                        emit(row[:2].lower())


def main():
    os.environ["XDG_RUNTIME_DIR"] = "/run/user/" + str(os.getuid())
    os.environ.pop("PULSE_SERVER", None)
    os.chdir(BRIDGE)
    phone = Phone()
    phone.check()
    if sys.argv[1:] == ["--status"]:
        emit("ready")
        return
    require(sys.argv[1:] == ["--once"], "invalid_request")
    cfg = json.loads(sys.stdin.buffer.readline(640))
    run(phone, cfg["target"], cfg["url"])


if __name__ == "__main__":
    def interrupt(*_):
        raise InterruptedError()
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGHUP, interrupt)
    try:
        main()
    except RuntimeError as err:
        emit(str(err) if re.fullmatch(r"[a-z_]{1,32}", str(err)) else "unavailable")
        sys.exit(1)
    except Exception:
        emit("unavailable")
        sys.exit(1)
