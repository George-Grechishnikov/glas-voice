"""Re-decode a few independent caller turns, with their surrounding quiet."""
import contextlib
import json
from pathlib import Path
import runpy
import sys
import time

import numpy as np

# Use the existing offline loader, decoder and evidence checks (including
# word and digit confidence). No transcript or speech from the bot is input.
asr = runpy.run_path(str(Path(__file__).with_name("second-pass.py")))
channel_hint = runpy.run_path(str(Path(__file__).with_name("recover.py")))["channel_hint"]
FRAME = asr["FRAME"]
MS = asr["RATE"] // 1000
FLOOR = 10 ** (-47 / 10)


def quiet(samples, threshold):
    """Length in samples up to another audible frame or a missing packet."""
    frames = samples[:len(samples) // FRAME * FRAME].reshape(-1, FRAME)
    if not len(frames):
        return 0
    boundary = np.flatnonzero((np.mean(frames ** 2, axis=1) >= threshold)
                              | np.any(frames == 0, axis=1))
    return int(boundary[0] if len(boundary) else len(frames)) * FRAME


def retry_bounds(sample, energy):
    """Find a different encoder boundary without dropping audible frames."""
    active = np.flatnonzero(energy >= FLOOR)
    if len(active) < 8 or np.any(sample == 0):
        return
    # Only trim quiet margins within this same turn. Preserve 100/140 ms
    # of real context to avoid clipping soft syllables at either edge.
    start = max(0, int(active[0]) - 5)
    end = min(len(energy), int(active[-1]) + 8)
    length = min(len(sample), end * FRAME) - start * FRAME
    if length >= 15 * FRAME and len(sample) - length >= 3 * FRAME:
        return start, end


def literal(parts):
    return "".join(w["word"] for w in parts).strip().casefold().rstrip(".!?")


def retry_clip(sample, energy, first, weights, had_margin, deadline):
    bounds = retry_bounds(sample, energy)
    if not bounds:
        return ""
    start, end = bounds
    clip = sample[start * FRAME:end * FRAME]
    words = asr["decode_turn"](clip, weights)
    if not words or min(w["probability"] for w in words) < .6:
        return ""
    # A rejected draft can still contain a conflicting digit or negation.
    # Never choose between different texts by comparing decoder scores.
    if first and literal(first) != literal(words):
        return ""
    row = asr["draft"](words, energy[start:end], len(clip) // MS)
    if not row:
        return ""
    if np.mean([w["probability"] for w in words]) >= .90:
        return row["text"]
    # Short numeric replies can lose confidence when trailing room tone
    # is added. Only reconsider if there is a third, distinct window:
    # the complete original PBX turn, without trimming or extra context.
    # Both non-padded readings must pass the normal audio/digit checks.
    if not first or not had_margin or len(words) < 2 or time.monotonic() >= deadline:
        return ""
    full = asr["decode_turn"](sample, weights)
    if not full or literal(full) != literal(words) or min(w["probability"] for w in full) < .6:
        return ""
    original = asr["draft"](full, energy, len(sample) // MS)
    return original["text"] if original else ""


def read_turn(caller, playback, weights, a, b, left, right, *, retries=None):
    if a < 0 or b > len(caller) or b <= a:
        return ""
    sample = caller[a:b]
    if (len(sample) < 8 * FRAME or np.count_nonzero(sample) < .85 * len(sample)
            or np.mean(playback[a:b] ** 2) > np.mean(sample ** 2) * 10 ** 1.5
            or channel_hint(caller, playback, a, b)):
        return ""
    frames = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
    energy = np.mean(frames ** 2, axis=1)
    if np.count_nonzero(energy >= FLOOR) < 4:
        return ""
    # A loud turn must not raise the margin threshold high enough to
    # admit a quiet word from the next speaker turn.
    prefix = quiet(caller[max(left, a - 160 * MS):a][::-1], FLOOR)
    suffix = quiet(caller[b:min(right, b + 240 * MS)], FLOOR)
    words = asr["decode_turn"](caller[a - prefix:b + suffix], weights)
    # DTW may place a word's start in leading silence. Reject the entire
    # decode if a word belongs to the margin. Never splice or edit the text.
    offset = prefix / asr["RATE"]
    duration = (b - a) / asr["RATE"]
    if words and all(w["end"] > offset and w["start"] < offset + duration for w in words):
        bounded = [dict(w, start=max(0., w["start"] - offset),
                        end=min(duration, w["end"] - offset)) for w in words]
        row = asr["draft"](bounded, energy, (b - a) // MS)
        if row:
            return row["text"]
    if retries is not None and np.mean(playback[a:b] ** 2) <= np.mean(sample ** 2):
        retries[a, b] = sample, energy, words, bool(prefix or suffix)
    return ""


def relisten(path, weights, spans):
    deadline = time.monotonic() + 13
    weights = weights.resolve(strict=True)
    asr["whisper_backend"].require_weights(weights)
    caller, playback = asr["original"](path)
    if not isinstance(spans, list) or len(spans) > 8:
        raise ValueError("invalid turn count")
    bounds = []
    for span in spans:
        a, b = span["ms"], span["endMs"]
        if type(a) is not int or type(b) is not int or not 0 <= a < b <= 181000:
            raise ValueError("invalid turn")
        # A media timestamp rounded up to milliseconds may land up to
        # seven samples beyond EOF. Longer overruns are invalid windows.
        end = b * MS
        bounds.append((a * MS, min(end, len(caller)) if end - len(caller) < MS else end))
    texts = []
    pending = {}
    for a, b in bounds:
        left = max((end for _, end in bounds if end <= a), default=0)
        right = min((start for start, _ in bounds if start >= b), default=len(caller))
        texts.append(read_turn(caller, playback, weights, a, b, left, right, retries=pending))
    # Preserve the first pass on every turn before spending spare time.
    for i, turn in enumerate(bounds):
        if turn not in pending or texts[i]:
            continue
        if time.monotonic() >= deadline:
            break
        try:
            sample, energy, first, had_margin = pending[turn]
            texts[i] = retry_clip(sample, energy, first, weights, had_margin, deadline)
        except (ValueError, KeyError, TypeError, RuntimeError):
            continue
    return texts


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        result = relisten(Path(sys.argv[1]), Path(sys.argv[2]), json.load(sys.stdin))
    print(json.dumps(result, ensure_ascii=False))
