#!/bin/bash
# Provisioning only. Live calls never download a model or install packages.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
root="$PWD/../.runtime/gigaam"
mkdir -p "$root/models"
if [ ! -x "$root/venv/bin/python" ]; then
  python3.12 -m venv "$root/venv"
fi
python="$root/venv/bin/python"
# Official code pinned to the revision tested with the checkpoint below.
"$python" -Im pip install --disable-pip-version-check \
  'torch==2.16.0' 'torchaudio==2.11.1' \
  'gigaam @ git+https://github.com/salute-developers/GigaAM.git@323ca6982c2238f9a7dd728e769dce09e1bcb908'
"$python" -Im pip check
"$python" -IB - <<'PY'
import hashlib
from pathlib import Path
import runpy
import subprocess
import tempfile

cfg = runpy.run_path("gigaam_stream.py")
directory = cfg["MODELS"]
base = "https://cdn.chatwm.opensmodel.sberdevices.ru/GigaAM/"


def checksum(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


for name, digest in cfg["FILES"].items():
    target = directory / name
    if target.is_file() and not target.is_symlink() and checksum(target) == digest:
        continue
    with tempfile.TemporaryDirectory(dir=directory) as stage:
        part = Path(stage) / name
        subprocess.run(["curl", "-q", "--fail", "--location", "--proto", "=https",
                        "--retry", "3", "--connect-timeout", "15", "--output", str(part),
                        base + name], check=True)
        if checksum(part) != digest:
            raise SystemExit("gigaam_checksum: " + name)
        part.replace(target)
PY
# A full offline warmup checks both decoders and the resampler.
printf '%s\n' '{"finish":true}' | "$python" -IB gigaam_stream.py
