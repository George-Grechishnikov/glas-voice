"""Offline, unverified alternatives for the original caller channel only."""
import contextlib
import json
import math
import os
from pathlib import Path
import re
import sys
import time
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


def caller_bounds(timed, length):
    """Only trust ordered media-clock intervals. Never use live text."""
    bounds = []
    for turn in timed if isinstance(timed, list) else ():
        if not isinstance(turn, dict) or turn.get("speaker") != "user":
            continue
        a, b = turn.get("ms"), turn.get("endMs")
        if (type(a) is int and type(b) is int and 0 <= a < b <= length
                and (not bounds or bounds[-1][1] <= a)):
            bounds.append((a, b))
    return bounds


def aligned_groups(words, bounds):
    """Do not let one DTW word span two separate turns across a long pause.

    The decoder sometimes places an entire inter-turn pause or even a
    question from the other channel inside a word. When that happens,
    separate the turns at the media clock. A stray token on either side
    is insufficient to cover a turn. Retry the original audio instead.
    """
    chunks = [[]]
    for word in words:
        start, end = round(word["start"] * 1000), round(word["end"] * 1000)
        if end - start >= 1500:
            for (prev_start, prev_end), (a, b) in zip(bounds, bounds[1:]):
                if prev_start <= start < prev_end and a - prev_end >= 1000 and a < end <= b:
                    chunks.append([])
                    word = dict(word, start=a / 1000)
                    break
        chunks[-1].append(word)
    for chunk in chunks:
        for group in spans(chunk):
            boundary = group[0] is chunk[0] or group[-1] is chunk[-1]
            if len(chunks) == 1 or len(group) > 1 or not boundary:
                yield group


def draft(words, power, duration, corroborated=()):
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
    for idx, w in enumerate(words):
        if not any(c.isalnum() for c in w["word"]):
            continue
        a, b = round(w["start"] * 1000), round(w["end"] * 1000)
        if not previous <= a <= b <= end + 40:
            return
        if a == b:
            # DTW occasionally collapses a sentence-final word onto the
            # punctuation. Keep the *whole turn*, without assigning a
            # guessed word timestamp, only with a matching second decode
            # and actual speech immediately before the collapsed point.
            if (not idx or not 100 <= a - previous <= 600 or w["probability"] < .90
                    or not w["word"].endswith((".", "!", "?"))
                    or any(c.isdigit() for c in w["word"])
                    or idx >= len(corroborated)
                    or corroborated[idx]["word"].strip().casefold() != w["word"].strip().casefold()
                    or corroborated[idx]["probability"] < .90
                    or abs(corroborated[idx]["end"] - w["end"]) > .12
                    or np.count_nonzero(power[previous // 20:a // 20] >= 10 ** (-47 / 10)) < 4):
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


def decode_turn(sample, weights):
    segs = mlx_whisper.transcribe(
        resample_poly(sample, 2, 1).astype(np.float32), path_or_hf_repo=str(weights),
        language="ru", temperature=0., word_timestamps=True,
        condition_on_previous_text=False, verbose=None,
    )["segments"]
    if not segs or not all(usable(s) and s.get("words") and
           "".join(w["word"] for w in s["words"]).strip() == s["text"].strip() for s in segs):
        return []
    return [w for s in segs for w in s["words"]]


def retry_boundaries(audio, weights, start, end, energy, first, left, right):
    """Provide fresh acoustic context without borrowing a neighbouring turn.

    Short, tightly cut words are sensitive to the encoder window. For short
    turns, trim only the quiet margins (keep 100/140 ms). For longer ones
    the caller supplied enough room for extra *real* context. A second
    result can be shown only if all words still fit the original turn.
    """
    a, b = start, end
    if b - a < 2000:
        active = np.nonzero(energy >= 10 ** (-42 / 10))[0]
        if not len(active):
            return
        a = max(start, start + (int(active[0]) - 5) * 20)
        b = min(end, start + (int(active[-1]) + 8) * 20)
        if b - a < 300 or end - start - (b - a) < 60:
            return
    elif any(w["start"] == w["end"] for w in first):
        # A typical VAD clip includes ~120 ms before speech and ~480 ms
        # after it. Give the encoder about half a second on both sides
        # and shift by half a 20 ms frame to break DTW alignment ties.
        a -= 350
        b += 100
    else:
        a -= 2000
        b += 1200
    if a < left or b > right:
        return
    clip = audio[a * 8:b * 8]
    words = decode_turn(clip, weights)
    if not words:
        return
    # Whisper often aligns the start of the first word to the beginning
    # of preceding silence. Require its end and the start of the last word
    # inside the timed turn. Never slice out a word or truncate its text.
    if (a + words[0]["end"] * 1000 <= start or
            a + words[-1]["start"] * 1000 >= end):
        return
    bounded = [dict(w, start=max(0., w["start"] + (a - start) / 1000),
                    end=min((end - start) / 1000, w["end"] + (a - start) / 1000))
               for w in words]
    row = draft(bounded, energy, end - start, corroborated=first)
    if len(words) == 1 and words[0]["probability"] < .90:
        # A short standalone word or number requires agreement between
        # both windows in addition to the ordinary confidence thresholds.
        key = lambda w: w["word"].strip().casefold().rstrip(".!?")
        if (len(first) != 1 or key(first[0]) != key(words[0])
                or first[0]["end"] <= bounded[0]["start"] or first[0]["start"] >= bounded[0]["end"]
                or min(first[0]["probability"], words[0]["probability"]) < .70):
            return
        # Either window can supply the stronger word. Keep the original
        # timing and confidence floor of that window, never average them.
        if not row and not any(c.isdigit() for c in words[0]["word"]):
            row = draft(first, energy, end - start)
    return row


def missed_turns(audio, output, weights, bounds, rows, deadline):
    """Re-listen to whole caller turns absent from the continuous decode.

    Only PBX timestamps are used. Leave accepted words, including conflicts,
    as they were. Never feed an expected word or a neighbouring speaker's
    track to Whisper. These are review suggestions only.
    """
    length = len(audio) * 1000 // RATE
    retry, uncertain = [], []
    # Spend the bounded CPU/GPU time on missed phrases before isolated
    # syllables. Keep the original order for neighbouring turn guardrails.
    for i, (a, b) in sorted(enumerate(bounds), key=lambda x: x[1][0] - x[1][1]):
        if time.monotonic() >= deadline:
            break
        if b - a < 350 or b - a > 18000 or any(r["ms"] < b and r["endMs"] > a for r in rows):
            continue
        x, y = a * RATE // 1000, b * RATE // 1000
        sample = audio[x:y]
        if (np.count_nonzero(sample) < .85 * len(sample) or
                np.mean(output[x:y] ** 2) > np.mean(sample ** 2) * 10 ** 1.5):
            continue
        padded = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
        energy = np.mean(padded * padded, axis=1)
        if np.count_nonzero(energy >= 10 ** (-47 / 10)) < 8:
            continue
        # A failed retry must not discard the successful continuous pass.
        try:
            words = decode_turn(sample, weights)
            row = draft(words, energy, b - a) if words else None
            if not row or len(words) == 1 and words[0]["probability"] < .90:
                if (np.all(sample != 0) and np.mean(output[x:y] ** 2) <= np.mean(sample ** 2)
                        and np.max(energy) >= 10 ** (-30 / 10)):
                    queue = uncertain if len(words) == 1 and words[0]["probability"] < .70 else retry
                    queue.append((i, a, b, energy, words))
                continue
            rows.append(dict(ms=a + row["ms"], endMs=a + row["endMs"], text=row["text"]))
        except (ValueError, KeyError, TypeError, RuntimeError):
            continue
    # Prioritize complete phrases and words close to the confidence
    # threshold before spending the remaining time on isolated weak sounds.
    for i, a, b, energy, first in retry + uncertain:
        if time.monotonic() >= deadline:
            break
        try:
            left = bounds[i - 1][1] if i else 0
            right = bounds[i + 1][0] if i + 1 < len(bounds) else length
            row = retry_boundaries(audio, weights, a, b, energy, first, left, right)
            if row:
                rows.append(dict(ms=a + row["ms"], endMs=a + row["endMs"], text=row["text"]))
        except (ValueError, KeyError, TypeError, RuntimeError):
            continue


def expand_partial_turns(audio, output, weights, bounds, rows, deadline):
    """Recheck a timed turn when the continuous pass captured just one edge.

    Use a single fresh decode of the actual caller interval. Keep the old
    clause on any disagreement, never splice the two readings or append
    a second overlapping row. A call may contain more than one such turn.
    """
    def literal(text):
        return " ".join(text.casefold().split()).strip(" .!?,:;…")

    for a, b in bounds:
        if time.monotonic() >= deadline:
            break
        indices = [i for i, r in enumerate(rows) if r["ms"] < b and r["endMs"] > a]
        if len(indices) != 1 or b - a > 18000:
            continue
        i = indices[0]
        old = rows[i]
        start, end = old["ms"] - a, old["endMs"] - a
        if start < 0 or end > b - a or max(start, b - a - end) < 1000:
            continue
        x, y = a * RATE // 1000, b * RATE // 1000
        sample = audio[x:y]
        if np.any(sample == 0) or np.mean(output[x:y] ** 2) > np.mean(sample ** 2):
            continue
        frames = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
        energy = np.mean(frames ** 2, axis=1)
        # A long VAD tail alone isn't a missing phrase. Require at least
        # 400 ms above -35 dBFS outside the existing clause on one side.
        strong = energy >= 10 ** (-35 / 10)
        before = start >= 1000 and strong[:start // 20].sum() >= 20
        after = b - a - end >= 1000 and strong[(end + 19) // 20:].sum() >= 20
        if not (before or after):
            continue
        try:
            words = decode_turn(sample, weights)
            new = draft(words, energy, b - a) if words else None
        except (ValueError, KeyError, TypeError, RuntimeError):
            continue
        if not new:
            continue
        # The previous clause must occur verbatim on the same edge with
        # matching acoustic boundaries. Preserve internal punctuation,
        # including decimal separators, units and negations.
        phrase = literal(old["text"])
        full = literal(new["text"])
        if not phrase or full.count(phrase) != 1:
            continue
        if before and start - new["ms"] >= 500 and full.endswith(" " + phrase):
            edges = (words[j:] for j in range(1, len(words)))
        elif after and new["endMs"] - end >= 500 and full.startswith(phrase + " "):
            edges = (words[:j] for j in range(1, len(words)))
        else:
            continue
        matches = [ws for ws in edges if literal("".join(w["word"] for w in ws)) == phrase]
        if len(matches) != 1:
            continue
        first = round(matches[0][0]["start"] * 1000)
        last = round(matches[0][-1]["end"] * 1000)
        if (abs(first - start) > 200 or abs(last - end) > 200 or
                min(last, end) - max(first, start) < (end - start) / 2):
            continue
        rows[i] = dict(ms=a + new["ms"], endMs=a + new["endMs"], text=new["text"])


def second_pass(path, model, timed=None):
    deadline = time.monotonic() + 35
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
    bounds = caller_bounds(timed, len(pcm) * 1000 // RATE)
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
        for group in aligned_groups(words, bounds):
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
    missed_turns(pcm, output, model, bounds, rows, deadline)
    expand_partial_turns(pcm, output, model, bounds, rows, deadline)
    return sorted(rows, key=lambda row: row["ms"])


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        bounds = sys.stdin.read() if not sys.stdin.isatty() else ""
        rows = second_pass(Path(sys.argv[1]), Path(sys.argv[2]), json.loads(bounds) if bounds.strip() else [])
    print(json.dumps(rows, ensure_ascii=False, allow_nan=False))
