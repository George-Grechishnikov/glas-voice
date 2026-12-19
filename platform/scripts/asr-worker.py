"""Serialize offline Whisper jobs on one Mac, including separate Node processes."""
import fcntl
import os
from pathlib import Path
import runpy
import signal
import stat
import sys
import time


def main():
    script, audio, wait, budget = sys.argv[1:]
    if script not in ("second-pass.py", "recover.py", "relisten.py"):
        raise ValueError("unknown decoder")
    scripts = Path(__file__).resolve().parent
    runtime = scripts.parent / ".runtime"
    flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(runtime / "whisper.lock", flags, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            raise RuntimeError("invalid decoder lock")
        # Acquire before importing MLX or loading model weights. A killed
        # process releases its lock automatically. Never unlink the inode.
        started = time.monotonic()
        signal.alarm(int(wait))
        fcntl.flock(fd, fcntl.LOCK_EX)
        signal.alarm(int(budget))
        print(round(1000 * (time.monotonic() - started)), flush=True)
        sys.argv = [str(scripts / script), audio, str(runtime / "whisper-turbo")]
        runpy.run_path(sys.argv[0], run_name="__main__")
    finally:
        signal.alarm(0)
        os.close(fd)


if __name__ == "__main__":
    main()
