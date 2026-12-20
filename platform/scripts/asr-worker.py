"""One private offline decoder per recording. CPU and MLX have separate locks."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import runpy
import signal
import stat
import sys


SCRIPTS = Path(__file__).resolve().parent
RUNTIME = SCRIPTS.parent / ".runtime"
WEIGHTS = RUNTIME / "whisper-turbo"
PASSES = {"second-pass.py": "second_pass", "recover.py": "recover", "relisten.py": "relisten"}


def whisper(audio):
    # The next set of intervals is determined by the previous pass in Node.
    # No transcript, customer data or expected answer crosses this pipe.
    remaining = list(PASSES)
    while remaining:
        signal.alarm(10)
        line = sys.stdin.buffer.readline(500001)
        if not line:
            return
        if not line.endswith(b"\n") or len(line) > 500000:
            raise ValueError("invalid decoder input")
        name, seconds, spans = json.loads(line)
        if name not in remaining or type(seconds) is not int or not 1 <= seconds <= 45:
            raise ValueError("invalid decoder stage")
        signal.alarm(seconds)
        with contextlib.redirect_stdout(sys.stderr):
            if sys.platform == "darwin" and len(remaining) == len(PASSES):
                runpy.run_path(str(SCRIPTS / "whisper-alignment.py"))["install"](WEIGHTS)
            remaining = remaining[remaining.index(name) + 1:]
            decode = runpy.run_path(str(SCRIPTS / name))[PASSES[name]]
            result = decode(Path(audio), WEIGHTS, spans)
        print(json.dumps(result, ensure_ascii=False, allow_nan=False), flush=True)
        del spans, result


def main():
    mode, audio, wait = sys.argv[1:]
    if mode not in ("whisper", "giga-review"):
        raise ValueError("unknown decoder")
    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(RUNTIME / (mode + ".lock"), flags, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            raise RuntimeError("invalid decoder lock")
        # A killed process releases the lock. Never unlink the inode.
        signal.alarm(int(wait))
        fcntl.flock(fd, fcntl.LOCK_EX)
        print("ready", flush=True)
        if mode == "whisper":
            whisper(audio)
        else:
            signal.alarm(30)
            sys.argv = [str(SCRIPTS / "giga-review.py"), audio]
            runpy.run_path(sys.argv[0], run_name="__main__")
    finally:
        signal.alarm(0)
        os.close(fd)


if __name__ == "__main__":
    main()
