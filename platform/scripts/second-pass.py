"""Offline, unverified alternatives for the original caller channel only."""
import contextlib
import json
import math
import os
from pathlib import Path
import re
import sys
import wave
import zlib

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1")

import numpy as np
from scipy.signal import resample_poly
import mlx_whisper

RATE = 8000
FRAME = RATE // 50
CREDITS = re.compile(
    r"\b(?:субтитр\w*|продолжение\s+следует|спасибо\s+за\s+просмотр|"
    r"подписывайтесь\s+на\s+канал|редактор\s+текста|subtitles?|thanks\s+for\s+watching)\b",
    re.IGNORECASE,
)


def original(path):
    with wave.open(str(path), "rb") as wav:
        if (wav.getnchannels(), wav.getframerate(), wav.getsampwidth()) != (2, RATE, 2):
            raise ValueError("unexpected recording format")
        n = wav.getnframes()
        if n > 181 * RATE:
            raise ValueError("unexpected recording length")
        # Preserve pauses and packet gaps exactly. Compacting the audio would
        # invalidate the links to the original recording.
        raw = wav.readframes(n)
        if len(raw) != n * 4:
            raise ValueError("truncated recording")
        tracks = np.frombuffer(raw, dtype="<i2").reshape(-1, 2).astype(np.float32) / 32768
        return tracks[:, 0], tracks[:, 1]


def spans(words):
    """Split only at word boundaries, keeping the decoder's literal wording."""
    i = 0
    while i < len(words):
        j = i + 1
        clause = None
        while j < len(words):
            prev, nxt = words[j - 1], words[j]
            part = prev["word"].rstrip()
            pause = nxt["start"] - prev["end"]
            if re.search(r"[.!?…][»”\"]?$", part) or pause >= .6:
                break
            if j - i >= 3 and (part.endswith((",", ";", ":")) or pause >= .35):
                clause = j
            if j - i >= 10 or prev["end"] - words[i]["start"] >= 5:
                # Prefer a nearby comma to breaking a price and its units.
                if clause is not None:
                    j = clause
                    break
                if not any(c.isdigit() for c in part) and nxt["word"][:1].isspace():
                    break
            j += 1
        yield words[i:j]
        i = j


def draft(words, power, duration):
    # Do not silently drop uncertain words, particularly negations or units,
    # and stitch their neighbours into an apparently confident phrase.
    text = "".join(w["word"] for w in words).strip()
    tokens = re.findall(r"[^\W_]+", text.casefold())
    if not tokens or CREDITS.search(text):
        return
    for k in range(1, len(tokens) // 3 + 1):
        if any(tokens[i:i+3*k] == tokens[i:i+k] * 3 for i in range(len(tokens)-3*k+1)):
            return
    start = round(words[0]["start"] * 1000)
    end = round(words[-1]["end"] * 1000)
    if not (0 <= start < end <= duration + 40):
        return
    end = min(end, duration)
    active = power[start // 20:(end + 19) // 20] >= 10 ** (-47 / 10)
    if end - start < 160 or active.sum() < 4:
        return
    if sum(map(len, tokens)) > min((end - start) * .026, active.sum() * .82) + 3:
        return
    scores = []
    previous = start
    for w in words:
        if not any(c.isalnum() for c in w["word"]):
            continue
        a, b = round(w["start"] * 1000), round(w["end"] * 1000)
        if not previous <= a < b <= end + 40:
            return
        previous = b
        # DTW boundaries are approximate. Allow soft syllables close to
        # voiced frames without treating A-law silence or holes as speech.
        support = power[max(0, a // 20 - 6):(b + 19) // 20 + 6]
        if not (support >= 10 ** (-51 / 10)).any():
            return
        p = w["probability"]
        if not (.30 <= p <= 1) or (any(c.isdigit() for c in w["word"]) and p < .60):
            return
        scores.append(p)
    if not scores or np.mean(scores) < (.75 if len(scores) == 1 else .72):
        return
    return {"ms": start, "endMs": end, "text": text}


def usable(seg):
    if not (seg["no_speech_prob"] <= .55 and seg["avg_logprob"] >= -.95):
        return False
    if seg["compression_ratio"] <= 2.3:
        return True
    # Whisper assigns the entire decoding window's compression ratio to
    # each segment, even when repetition only occurred much later. A clause
    # can survive that veto only with stronger independent evidence. Guard
    # against both loops in a single clause and repeated hallucinated rows.
    words = seg.get("words", [])
    literal = seg["text"].strip().encode()
    return (len(words) >= 2 and seg["no_speech_prob"] <= .3
            and seg["avg_logprob"] >= -.55
            and np.mean([w["probability"] for w in words]) >= .9
            and len(literal) / len(zlib.compress(literal)) <= 2.3)


def second_pass(path, model):
    model = model.resolve(strict=True)
    if not all((model / name).is_file() for name in ("config.json", "weights.safetensors")):
        raise ValueError("missing local model")
    pcm, output = original(path)
    if len(pcm) < RATE // 5:
        return []
    frames = np.pad(pcm, (0, -len(pcm) % FRAME)).reshape(-1, FRAME)
    power = np.mean(frames * frames, axis=1)
    if np.count_nonzero(power >= 10 ** (-47 / 10)) < 4:
        return []
    # One continuous decoding pass with natural acoustic context. Do not
    # prompt with the live transcript, product names or expected numbers.
    audio = resample_poly(pcm, 2, 1).astype(np.float32)
    result = mlx_whisper.transcribe(
        audio, path_or_hf_repo=str(model), language="ru", temperature=0.,
        word_timestamps=True, condition_on_previous_text=False, verbose=None,
    )
    rows = []
    for seg in result["segments"]:
        if not usable(seg):
            continue
        words = seg.get("words", [])
        if not words or CREDITS.search(seg["text"]):
            continue
        if not all(math.isfinite(w[k]) for w in words for k in ("start", "end")):
            continue
        if "".join(w["word"] for w in words).strip() != seg["text"].strip():
            continue
        for group in spans(words):
            row = draft(group, power, len(pcm) * 1000 // RATE)
            if not row or (rows and row["ms"] < rows[-1]["endMs"]):
                continue
            if seg["compression_ratio"] > 2.3 and any(
                row["ms"] - prev["endMs"] <= 30000 and row["text"].casefold() == prev["text"].casefold()
                for prev in rows
            ):
                continue
            start, end = row["ms"] * RATE // 1000, row["endMs"] * RATE // 1000
            sound = pcm[start:end]
            # A clock hole or a very loud outgoing track is not a reliable
            # source for a draft of what the caller said. The unreviewed
            # original audio and the PBX's existing gaps are kept intact.
            if np.count_nonzero(sound) < .85 * len(sound):
                continue
            if np.mean(output[start:end] ** 2) > np.mean(sound ** 2) * 10 ** (15 / 10):
                continue
            rows.append(row)
    return rows


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        rows = second_pass(Path(sys.argv[1]), Path(sys.argv[2]))
    print(json.dumps(rows, ensure_ascii=False, allow_nan=False))
