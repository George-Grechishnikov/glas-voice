"""Measure separate synthetic input and PJSUA return WAVs on the same timeline."""
import argparse
from array import array
import statistics
import sys
import wave


def intervals(path, gap):
    with wave.open(path, 'rb') as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
            raise ValueError('Нужен моно WAV PCM 16 бит')
        size = wav.getframerate() // 100
        hits = []
        for i in range(wav.getnframes() // size):
            samples = array('h', wav.readframes(size))
            if sys.byteorder != 'little':
                samples.byteswap()
            if sum(x*x for x in samples) > size * 327.68**2:
                hits.append(i * 10)
    groups = []
    for time in hits:
        if not groups or time - groups[-1][-1] > gap:
            groups.append([])
        groups[-1].append(time)
    return [(g[0], g[-1]+10) for g in groups if len(g) > 5]


def measure(caller, replies):
    delays = []
    for i, (_, end) in enumerate(caller):
        limit = caller[i+1][0] if i+1 < len(caller) else float('inf')
        first = next((start for start, _ in replies if end < start < limit), None)
        delays.append(first-end if first is not None else None)
    return delays


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('caller')
    parser.add_argument('returned')
    args = parser.parse_args()
    delays = measure(intervals(args.caller, 1000), intervals(args.returned, 750))
    present = [x for x in delays if x is not None]
    print('От конца реплики до первого звука, мс', delays)
    if present:
        print('Среднее', round(statistics.mean(present)), 'медиана', statistics.median(present),
              'максимум', max(present), 'до 1500 мс', sum(x <= 1500 for x in present), '/', len(delays))
    if not present or len(present) != len(delays):
        sys.exit(1)
