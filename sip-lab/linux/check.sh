#!/usr/bin/env bash
# Offline preflight. Run with the environment of the server launcher.
set -euo pipefail
umask 077
cd -P "$(dirname "$0")/../voice"
node --input-type=module - <<'JS'
import { validLocalGigaChatSetup } from './gigachat.ts'
import { speechkitConfigured } from './speechkit.ts'
if (!validLocalGigaChatSetup()) throw Error('gigachat_configuration')
if (!speechkitConfigured()) throw Error('speechkit_configuration')
console.log('GigaChat local configuration and trust anchor OK')
JS
../.runtime/stt-venv/bin/python -IB - <<'PY'
import runpy
try:
    worker = runpy.run_path("speechkit_stream.py", run_name="offline_check")
    if not worker["credential"]() or not worker["settings"]():
        raise ValueError()
except Exception:
    raise SystemExit("SpeechKit worker configuration invalid") from None
print("SpeechKit worker local configuration OK")
PY
