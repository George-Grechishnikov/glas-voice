"""Local-only drafts from gaps in an already recorded stereo conversation."""
import contextlib
import json
import os
import re
import sys
import time
import wave
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                  HF_HUB_DISABLE_TELEMETRY="1")

import numpy as np
import mlx_whisper
from scipy.signal import resample_poly

RATE = 8000
FRAME = RATE // 50  # 20 ms of G.711 decoded to PCM16
CREDITS = re.compile(
    r"\b(?:субтитр\w*|продолжение\s+следует|спасибо\s+за\s+просмотр|"
    r"подписывайтесь\s+на\s+канал|редактор\s+текста|subtitles?|thanks\s+for\s+watching)\b",
    re.IGNORECASE,
)


def speech_frames(pcm):
    # Even encoded A-law silence is ±8, not zero. Missing packets are zeros.
    frames = pcm[:len(pcm) // FRAME * FRAME].reshape(-1, FRAME)
    power = np.mean(frames * frames, axis=1)
    # Require sound above -42 dBFS and within 22 dB of the louder frames.
    threshold = max(10 ** (-42 / 10), np.percentile(power, 90) * 10 ** (-22 / 10))
    return power >= threshold


def repeats(tokens):
    # Short decoder loops are often too short for the compression ratio test.
    for width in range(1, min(6, len(tokens) // 3) + 1):
        for i in range(len(tokens) - 3 * width + 1):
            if tokens[i:i + 3 * width] == tokens[i:i + width] * 3:
                return True
    return False


def proposal(segments, duration, active):
    # Reject the whole draft on a suspect word rather than removing or
    # joining words around a potentially missing number or negation.
    parts = []
    scores = []
    last_end = 0.
    for seg in segments:
        if not (seg['no_speech_prob'] <= .45 and seg['avg_logprob'] >= -.8
                and seg['compression_ratio'] <= 2.2):
            return None
        if not seg.get('words') or ''.join(w['word'] for w in seg['words']).strip() != seg['text'].strip():
            return None
        parts.append(seg['text'].strip())
        for word in seg['words']:
            if not any(c.isalnum() for c in word['word']):
                continue
            start, end = word['start'], word['end']
            if not (last_end <= start < end <= duration + .06):
                return None
            last_end = end
            # Word alignments are approximate. Require some acoustic
            # support in the word or within 60 ms on either side.
            if not active[max(0, int(start * 50) - 3):int(end * 50) + 4].any():
                return None
            score = word['probability']
            if not 0 <= score <= 1 or (any(c.isdigit() for c in word['word']) and score < .60):
                return None
            scores.append(score)
    text = ' '.join(parts).strip()
    tokens = re.findall(r'[^\W_]+', text.casefold())
    if not tokens or not scores or repeats(tokens) or CREDITS.search(text):
        return None
    # Brief clips have little context and the recognizer may be confident
    # even about background noise. Also check the rate per voiced second.
    brief = duration < 1 or len(tokens) == 1
    if not (min(scores) >= (.75 if brief else .25) and
            np.mean(scores) >= (.9 if brief else .7)):
        return None
    if sum(map(len, tokens)) > min(duration * 24, active.sum() * .02 * 36) + 2:
        return None
    return text


def recover(path, weights, requests):
    # Leave headroom for the caller's 45 s deadline. Unprocessed gaps
    # remain visible for review without losing earlier proposals.
    deadline = time.monotonic() + 35
    with wave.open(str(path), 'rb') as audio:
        if (audio.getnchannels(), audio.getframerate(), audio.getsampwidth()) != (2, RATE, 2):
            raise ValueError('unsupported audio')
        if audio.getnframes() > RATE * 181:
            raise ValueError('unsupported length')
        frames = audio.getnframes()
        data = audio.readframes(frames)
        if len(data) != frames * 4:
            raise ValueError('truncated recording')
        tracks = np.frombuffer(data, dtype='<i2').reshape(-1, 2)
    weights = weights.resolve(strict=True)
    if not all((weights / name).is_file() for name in ('config.json', 'weights.safetensors')):
        raise ValueError('missing local model')
    model = str(weights)
    rows = []
    for i, req in enumerate(requests):
        if req.get('reviewed') or req['speaker'] not in ('user', 'assistant'):
            continue
        if time.monotonic() >= deadline:
            return {'rows': rows, 'finished': False}
        start = max(0, int(req['ms']) * RATE // 1000)
        end = min(len(tracks), int(req['endMs']) * RATE // 1000)
        if end - start < RATE * .3:
            continue
        channel = 0 if req['speaker'] == 'user' else 1
        pcm = tracks[start:end, channel].astype(np.float32) / 32768.
        active = speech_frames(pcm)
        if active.sum() < 10 or active.mean() < .15:
            continue
        # A weak input while the PBX plays a much louder answer may
        # be acoustic bleed from the handset. It still needs review.
        if channel == 0:
            other = tracks[start:end, 1].astype(np.float32) / 32768.
            if np.mean(other ** 2) > np.mean(pcm ** 2) * 10 ** (15 / 10):
                continue
        if np.count_nonzero(pcm) < .85 * len(pcm):
            continue
        # The lab captures 8 kHz per track. Decode only the missing time range.
        samples = resample_poly(pcm, 2, 1).astype(np.float32)
        segments = mlx_whisper.transcribe(
            samples, path_or_hf_repo=model, language='ru', temperature=0.,
            word_timestamps=True, condition_on_previous_text=False, verbose=None,
        )['segments']
        text = proposal(segments, len(pcm) / RATE, active)
        if text:
            rows.append({'index': i, 'text': text})
    return {'rows': rows, 'finished': True}


if __name__ == '__main__':
    gaps = json.load(sys.stdin)
    with contextlib.redirect_stdout(sys.stderr):
        result = recover(Path(sys.argv[1]), Path(sys.argv[2]), gaps)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
