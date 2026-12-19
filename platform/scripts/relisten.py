"""Re-decode a few independent caller turns, with their surrounding quiet."""
import contextlib
import json
from pathlib import Path
import runpy
import sys

import numpy as np

# Use the existing offline loader, decoder and evidence checks (including
# word and digit confidence). No transcript or speech from the bot is input.
asr = runpy.run_path(str(Path(__file__).with_name("second-pass.py")))
FRAME = asr["FRAME"]
MS = asr["RATE"] // 1000


def quiet(samples, threshold):
    """Length in samples up to another audible frame or a missing packet."""
    frames = samples[:len(samples) // FRAME * FRAME].reshape(-1, FRAME)
    if not len(frames):
        return 0
    boundary = np.flatnonzero((np.mean(frames ** 2, axis=1) >= threshold)
                              | ~np.any(frames, axis=1))
    return int(boundary[0] if len(boundary) else len(frames)) * FRAME


def read_turn(caller, playback, weights, a, b, left, right):
    sample = caller[a:b]
    if (len(sample) < 8 * FRAME or np.count_nonzero(sample) < .85 * len(sample)
            or np.mean(playback[a:b] ** 2) > np.mean(sample ** 2) * 10 ** 1.5):
        return ""
    frames = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
    energy = np.mean(frames ** 2, axis=1)
    floor = 10 ** (-47 / 10)
    if np.count_nonzero(energy >= floor) < 4:
        return ""
    threshold = max(floor, np.percentile(energy, 90) * 10 ** (-22 / 10))
    prefix = quiet(caller[max(left, a - 160 * MS):a][::-1], threshold)
    suffix = quiet(caller[b:min(right, b + 240 * MS)], threshold)
    words = asr["decode_turn"](caller[a - prefix:b + suffix], weights)
    # DTW may place a word's start in leading silence. Reject the entire
    # decode if a word belongs to the margin. Never splice or edit the text.
    offset = prefix / asr["RATE"]
    duration = (b - a) / asr["RATE"]
    if not words or any(w["end"] <= offset or w["start"] >= offset + duration for w in words):
        return ""
    bounded = [dict(w, start=max(0., w["start"] - offset),
                    end=min(duration, w["end"] - offset)) for w in words]
    row = asr["draft"](bounded, energy, (b - a) // MS)
    return row["text"] if row else ""


def relisten(path, weights, spans):
    weights = weights.resolve(strict=True)
    if not all((weights / name).is_file() for name in ("config.json", "weights.safetensors")):
        raise ValueError("missing local model")
    caller, playback = asr["original"](path)
    if not isinstance(spans, list) or len(spans) > 8:
        raise ValueError("invalid turn count")
    bounds = []
    for span in spans:
        a, b = span["ms"], span["endMs"]
        if type(a) is not int or type(b) is not int or not 0 <= a < b <= 181000:
            raise ValueError("invalid turn")
        bounds.append((a * MS, min(b * MS, len(caller))))
    texts = []
    for a, b in bounds:
        left = max((end for _, end in bounds if end <= a), default=0)
        right = min((start for start, _ in bounds if start >= b), default=len(caller))
        texts.append(read_turn(caller, playback, weights, a, b, left, right))
    return texts


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        result = relisten(Path(sys.argv[1]), Path(sys.argv[2]), json.load(sys.stdin))
    print(json.dumps(result, ensure_ascii=False))
