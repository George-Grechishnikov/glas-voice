#!/usr/bin/env bash
# Run from any working directory after installing the two npm lockfiles.
# Stop on the first failure. No dependency installation or SIP startup here.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:$PATH"

node -e 'if (Number(process.versions.node.split(".")[0]) < 26) throw Error("Нужен Node.js 26 или новее")'
for dir in sip-lab/voice platform; do
  if [[ ! -x "$dir/node_modules/.bin/tsc" ]]; then
    echo "Установите зависимости командой npm --prefix $dir ci --ignore-scripts" >&2
    exit 1
  fi
done

npm --prefix sip-lab run check
npm --prefix platform run check
npm --prefix platform run build
node --test --test-concurrency=3 sip-lab/voice/*.test.ts
npm --prefix platform test

# Framing and profile tests can run without any models. The two ASR
# environments have different dependencies and cannot replace each other.
if [[ -x sip-lab/.runtime/gigaam/venv/bin/python ]]; then
  (cd sip-lab/voice && ../.runtime/gigaam/venv/bin/python -B -m unittest test_gigaam_stream.py)
elif command -v python3 >/dev/null; then
  (cd sip-lab/voice && python3 -B -m unittest test_gigaam_stream.py)
else
  echo 'Проверка GigaAM пропущена. Нет Python 3.'
fi

if command -v python3 >/dev/null; then
  (cd sip-lab/voice && python3 -B -m unittest test_omnivoice.py)
  (cd sip-lab/linux && python3 -B -m unittest test_crm_t2.py)
else
  echo 'Проверка OmniVoice пропущена. Нет Python 3.'
fi

if [[ -x sip-lab/.runtime/stt-venv/bin/python ]]; then
  (cd sip-lab/voice && ../.runtime/stt-venv/bin/python -B -m unittest test_speechkit_stream.py)
else
  echo 'Проверка Python для SpeechKit пропущена. Нет локального окружения stt-venv.'
fi

# These tests read existing recordings from the local installation. Never
# download models, dial or query a speech provider as part of verification.
if [[ "${GLAS_TEST_LOCAL_OFFERS:-0}" == 1 ]]; then
  whisper="${GLAS_ASR_PYTHON:-platform/.runtime/asr/bin/python}"
  if [[ ! -x "$whisper" && -z "${GLAS_ASR_PYTHON:-}" ]]; then
    whisper="$HOME/Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python"
  fi
  giga="sip-lab/.runtime/gigaam/venv/bin/python"
  if [[ -x "$whisper" ]]; then
    "$whisper" -IB platform/tests/test_asr_windows.py
  else
    echo 'Проверка интервалов Whisper пропущена. Нет окружения распознавания.'
  fi
  if [[ -x "$giga" ]]; then
    "$giga" -IB platform/tests/test_giga_review.py
  elif [[ "${GLAS_TEST_GIGA_REVIEW:-0}" == 1 ]]; then
    echo 'Для GLAS_TEST_GIGA_REVIEW требуется локальное окружение GigaAM.' >&2
    exit 1
  else
    echo 'Проверка интервалов GigaAM пропущена. Нет локального окружения.'
  fi
fi
