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
sys.path.append(str(Path(__file__).resolve().parent))
import whisper_backend
from scipy.signal import resample_poly

RATE = 8000
FRAME = RATE // 50  # 20 ms of G.711 decoded to PCM16
MARGIN = FRAME * 6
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


def acoustic_hint(tracks, start, end):
    """Flag ambiguous audio for review by comparing it to actual playback.
    Echo on softphones may be delayed, filtered or partly suppressed, so raw
    sample correlation and simultaneous playback alone are not sufficient.
    """
    return channel_hint(tracks[:, 0], tracks[:, 1], start, end, scale=32768.)


def quiet_energy(energy):
    return np.max(energy) < 10 ** (-42 / 10) and np.mean(energy) < 10 ** (-48 / 10)


def channel_hint(caller, playback, start, end, *, scale=1.):
    """Same acoustic check on either raw PCM or unit-range channels."""
    if start < 0 or end > min(len(caller), len(playback)) or end - start < RATE * .24:
        return
    sample = caller[start:end].astype(np.float32) / scale
    # An absent packet is not quiet audio.
    if np.any(sample == 0):
        return
    frames = np.pad(sample, (0, -len(sample) % FRAME)).reshape(-1, FRAME)
    energy = np.mean(frames ** 2, axis=1)
    if quiet_energy(energy):
        return 'quiet'
    if np.max(energy) > 10 ** (-21 / 10) or len(sample) > RATE*20:
        return
    hop, size, lag = RATE // 100, RATE // 20, 80
    if start < lag * hop:
        return
    near = np.lib.stride_tricks.sliding_window_view(sample, size)[::hop]
    far = playback[start-lag*hop:end].astype(np.float32) / scale
    ref = np.lib.stride_tricks.sliding_window_view(far, size)[::hop]
    level = np.mean(near * near, axis=1)
    playing = np.mean(ref * ref, axis=1)
    idx = np.nonzero(level >= 10 ** (-47 / 10))[0]
    if len(idx) < 8:
        return
    def fingerprint(windows):
        # Paired bins from 80 to 2880 Hz, at the same sample rate and time
        # resolution on both channels. Mean removal discards broadband gain.
        spectrum = np.abs(np.fft.rfft(windows * np.hanning(size), axis=1))[:,4:144]
        bins = spectrum.reshape(len(windows), -1, 2).sum(axis=2)
        bins -= bins.mean(axis=1, keepdims=True)
        return bins / np.maximum(np.linalg.norm(bins, axis=1, keepdims=True), 1e-10)
    incoming, remote = fingerprint(near[idx]), fingerprint(ref)
    weight = np.minimum(level[idx], 10 ** (-35 / 10))
    weight /= weight.sum()
    # One single physically plausible delay must explain most of the
    # incoming signal. Matching each voiced frame at a different lag can
    # incorrectly flag independent speakers with similar pitch.
    scores, coverage = [], []
    for delay in range(3, lag + 1):
        compare = idx + lag - delay
        louder = playing[compare] >= level[idx] * 4
        similarity = np.sum(incoming * remote[compare], axis=1)
        scores.append(np.sum(weight * similarity * louder))
        coverage.append(np.mean(louder & (similarity > .40)))
    best = np.argmax(scores)
    if scores[best] > .54 and coverage[best] >= .55 and scores[best] > np.percentile(scores, 60) + .1:
        return 'possible_echo'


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


def quiet_window(tracks, start, end):
    """Return original caller audio with room tone on both sides, or nothing."""
    if start < MARGIN or end + MARGIN > len(tracks) or not RATE <= end - start <= 3 * RATE:
        return
    clip = tracks[start - MARGIN:end + MARGIN, 0].astype(np.float32) / 32768.
    if np.any(clip == 0):
        return
    for edge in (clip[:MARGIN], clip[-MARGIN:]):
        if not quiet_energy(np.mean(edge.reshape(-1, FRAME) ** 2, axis=1)):
            return
    return clip


def retry_number(clip, model, active, original):
    """One more alignment of the same words. Never select between different amounts."""
    samples = resample_poly(clip, 2, 1).astype(np.float32)
    segments = whisper_backend.transcribe(samples, model)['segments']
    if len(segments) != 1 or segments[0]['text'].strip().casefold() != original.strip().casefold():
        return
    offset = MARGIN / RATE
    duration = (len(clip) - 2 * MARGIN) / RATE
    for word in segments[0].get('words', []):
        if word['end'] <= offset or word['start'] >= offset + duration:
            return
        word['start'] = max(0., word['start'] - offset)
        word['end'] = min(duration, word['end'] - offset)
    return proposal(segments, duration, active)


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
    whisper_backend.require_weights(weights)
    model = str(weights)
    rows = []
    acoustic = []
    retries = []
    failed = False
    for i, req in enumerate(requests):
        if req.get('reviewed') or req['speaker'] not in ('user', 'assistant'):
            continue
        if time.monotonic() >= deadline:
            return {'rows': rows, 'acoustic': acoustic, 'finished': False}
        start = max(0, int(req['ms']) * RATE // 1000)
        end = min(len(tracks), int(req['endMs']) * RATE // 1000)
        if req['speaker'] == 'user':
            hint = acoustic_hint(tracks, start, end)
            if hint:
                acoustic.append({'index': i, 'hint': hint})
                # Do not let a confident transcription of the assistant's
                # echo become a caller draft. Keep the gap for inspection.
                continue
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
        try:
            segments = whisper_backend.transcribe(samples, model)['segments']
            text = proposal(segments, len(pcm) / RATE, active)
        except (ValueError, KeyError, TypeError, RuntimeError):
            # One decoder fault should not discard earlier suggestions.
            failed = True
            continue
        if text:
            rows.append({'index': i, 'text': text})
        elif (channel == 0 and req.get('reason') == 'empty_transcript' and
              len(retries) < 3 and len(segments) == 1 and re.search(r'\d', segments[0]['text'])):
            clip = quiet_window(tracks, start, end)
            if clip is not None:
                retries.append((i, clip, active, segments[0]['text']))
    # Give every original window its first pass before spending spare time.
    for i, clip, active, original in retries:
        if time.monotonic() + 2 >= deadline:
            break
        try:
            text = retry_number(clip, model, active, original)
        except (ValueError, KeyError, TypeError, RuntimeError):
            continue
        if text:
            rows.append({'index': i, 'text': text})
    rows.sort(key=lambda row: row['index'])
    return {'rows': rows, 'acoustic': acoustic, 'finished': not failed}


if __name__ == '__main__':
    gaps = json.load(sys.stdin)
    with contextlib.redirect_stdout(sys.stderr):
        result = recover(Path(sys.argv[1]), Path(sys.argv[2]), gaps)
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
