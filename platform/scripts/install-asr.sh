#!/bin/bash
# Optional offline speech recovery for Apple Silicon. No access to recordings.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if [[ "$(uname -s)/$(uname -m)" != Darwin/arm64 ]]; then
  echo 'Для MLX требуется Mac с Apple Silicon.' >&2
  exit 1
fi
mkdir -p .runtime/whisper-turbo
base=https://huggingface.co/mlx-community/whisper-large-v3-turbo-8bit/resolve/62103fc276a35fdc76e318f314d8ff47987fba89
stage=$(mktemp -d .runtime/mlx-download.XXXXXXXX)
trap 'rm -f "$stage/config.json" "$stage/weights.safetensors"; rmdir "$stage"' EXIT
fetch_verified_model_file(){
  local src="$1" dest="$2" hash="$3"
  if [[ -f ".runtime/whisper-turbo/$dest" ]] && printf '%s  %s\n' "$hash" ".runtime/whisper-turbo/$dest" | shasum -a 256 -c -; then return; fi
  curl --proto '=https' --proto-redir '=https' -fL --retry 3 "$base/$src" -o "$stage/$dest"
  printf '%s  %s\n' "$hash" "$stage/$dest" | shasum -a 256 -c -
  mv "$stage/$dest" ".runtime/whisper-turbo/$dest"
}
fetch_verified_model_file config.json config.json f79a081378ac52606707abdfdae4a9cc41410f47ffc2ad2cd582dc8cc8e29e6f
fetch_verified_model_file model.safetensors weights.safetensors 1dffa280543756dcdd5324250c811c2a1ba8654c363d7d0b1a5da2b1563629df
"${ASR_PYTHON:-python3.11}" -m venv .runtime/asr
.runtime/asr/bin/python -m pip install 'mlx-whisper==0.4.3' scipy
.runtime/asr/bin/python -I -c 'import mlx_whisper,numpy,scipy'
echo 'Локальное распознавание установлено.'
