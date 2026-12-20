"""Re-decode a bounded batch of PBX caller intervals with local GigaAM."""
import contextlib
import json
import os
from pathlib import Path
import runpy
import stat
import struct
import sys
import time

import numpy as np

VOICE = Path(__file__).resolve().parents[2] / "sip-lab" / "voice"
GIGA = runpy.run_path(str(VOICE / "gigaam_stream.py"))
RATE = 8000
FRAME = RATE // 50
MS = RATE // 1000
HEADER = struct.Struct("<4sI4s4sIHHIIHH4sI")


def recording(path):
    """Only the fixed PCM16 stereo RIFF emitted by our recorder."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        size = info.st_size - HEADER.size
        if not stat.S_ISREG(info.st_mode) or not 0 < size <= 181*RATE*4 or size % 4:
            raise ValueError("invalid recording size")
        header = HEADER.pack(b"RIFF", info.st_size - 8, b"WAVE", b"fmt ", 16, 1, 2,
                             RATE, 4*RATE, 4, 16, b"data", size)
        if source.read(HEADER.size) != header:
            raise ValueError("invalid recording header")
        data = source.read(size+1)
        if len(data) != size:
            raise ValueError("truncated recording")
    return np.frombuffer(data, dtype="<i2").reshape(-1, 2)


def windows(spans):
    if not isinstance(spans, list) or len(spans) > 16:
        raise ValueError("invalid batch")
    bounds = []
    for span in spans:
        if not isinstance(span, dict) or set(span) != {"ms", "endMs"}:
            raise ValueError("invalid interval")
        a, b = span["ms"], span["endMs"]
        if type(a) is not int or type(b) is not int or not 0 <= a < b <= 181000:
            raise ValueError("invalid timestamps")
        bounds.append((a * MS, b * MS))
    return bounds


def fingerprint(frames):
    spectrum = np.abs(np.fft.rfft(frames * np.hanning(frames.shape[1]), axis=1))
    bands = spectrum[:, 4:144].reshape(len(frames), 70, 2).sum(axis=2)
    bands -= bands.mean(axis=1, keepdims=True)
    return bands / np.maximum(np.linalg.norm(bands, axis=1, keepdims=True), 1e-10)


def echo(sample, output, start):
    # Detect a single consistent 30–800 ms delay across voiced frames.
    # Comparison only. Outgoing samples never reach the decoder.
    hop, size = RATE // 100, RATE // 20
    lag = min(80, start // hop)
    if lag < 3:
        return False
    near = np.lib.stride_tricks.sliding_window_view(sample, size)[::hop]
    reference = output[start-lag*hop:start+len(sample)]
    far = np.lib.stride_tricks.sliding_window_view(reference, size)[::hop]
    level = np.mean(near * near, axis=1)
    emitted = np.mean(far * far, axis=1)
    idx = np.flatnonzero(level >= 10 ** (-47/10))
    if len(idx) < 8 or emitted.max() < level[idx].min()*4:
        return False
    incoming, remote = fingerprint(near[idx]), fingerprint(far)
    weights = np.minimum(level[idx], 10 ** (-35/10))
    weights /= weights.sum()
    for delay in range(3, lag + 1):
        j = idx + lag - delay
        similarity = np.sum(incoming * remote[j], axis=1)
        louder = emitted[j] >= level[idx]*4
        if np.sum(weights * similarity * louder) > .54 and np.mean(louder & (similarity > .40)) >= .55:
            return True
    return False


def caller_pcm(tracks, playback, start, end):
    # Keep the original sample clock, including short packet holes.
    if end - len(tracks) >= MS or not 0 <= start < end or end-start > RATE*30:
        return
    pcm = tracks[start:end, 0]
    if len(pcm) < 8*FRAME or np.count_nonzero(pcm) < .75*len(pcm):
        return
    sample = pcm.astype(np.float32) / 32768
    frames = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
    power = np.mean(frames ** 2, axis=1)
    if np.count_nonzero(power >= 10 ** (-47/10)) < 4:
        return
    if np.mean(playback[start:end] ** 2) > np.mean(sample ** 2) * 10 ** 1.5:
        return
    if echo(sample, playback, start):
        return
    return pcm.tobytes()


def review(path, spans):
    deadline = time.monotonic() + 24
    bounds = windows(spans)
    tracks = recording(path)
    playback = tracks[:, 1].astype(np.float32) / 32768
    rows = [{"text": "", "raw": ""} for _ in bounds]
    decoder = None
    for i, (start, end) in enumerate(bounds):
        if time.monotonic() >= deadline:
            break
        pcm = caller_pcm(tracks, playback, start, end)
        if not pcm:
            continue
        if decoder is None:
            decoder = GIGA["Stream"](standby=True)
        decoder.reset()
        result = decoder.finish(pcm)
        rows[i] = {"text": result["e2e"], "raw": result["raw"]}
    return rows


if __name__ == "__main__":
    sys.addaudithook(GIGA["offline"])
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                      HF_HUB_DISABLE_TELEMETRY="1")
    if len(sys.argv) != 2:
        raise ValueError("expected recording path")
    payload = sys.stdin.buffer.read(8193)
    if len(payload) > 8192:
        raise ValueError("invalid batch size")
    with contextlib.redirect_stdout(sys.stderr):
        rows = review(sys.argv[1], json.loads(payload))
    print(json.dumps(rows, ensure_ascii=False))
