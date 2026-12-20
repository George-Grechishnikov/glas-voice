"""Read-only checks on real local calls. No model or recognizer is run.

GLAS_TEST_LOCAL_OFFERS=1 .runtime/asr/bin/python -IB tests/test_asr_windows.py
"""
import http.client
import json
import os
from pathlib import Path
import runpy
import unittest
import wave


@unittest.skipUnless(os.environ.get("GLAS_TEST_LOCAL_OFFERS") == "1", "local archive only")
class RecordedWindows(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import numpy as np

        base = Path(__file__).resolve().parents[1]
        cls.rl = runpy.run_path(str(base / "scripts/relisten.py"))
        cls.rc = runpy.run_path(str(base / "scripts/recover.py"))
        cls.np = np
        directory = Path(os.environ.get("GLAS_TEST_AUDIO_DIR", base / ".runtime/audio"))
        connection = http.client.HTTPConnection("127.0.0.1", 4343, timeout=6)
        try:
            connection.request("GET", "/api/state")
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("local archive unavailable")
            calls = json.load(response)["calls"]
        finally:
            connection.close()
        cls.records = []
        for call in calls:
            if not call.get("recording") or not call.get("ended"):
                continue
            path = directory / (call["id"] + ".wav")
            if path.parent != directory or path.is_symlink() or not path.is_file():
                continue
            with wave.open(str(path), "rb") as wav:
                if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (8000, 2, 2):
                    raise ValueError("unexpected recording format")
                raw = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").reshape(-1, 2)
            spans = call["metrics"].get("transcriptSpans", [])
            gaps = (call.get("transcriptState") or {}).get("gaps", [])
            cls.records.append((raw, spans, gaps))
        if not cls.records:
            raise RuntimeError("no local recordings")

    def samples(self, gaps=False):
        for raw, spans, missing in self.records:
            caller, playback = raw.astype(self.np.float32).T / 32768
            for entry in missing if gaps else spans:
                if entry["speaker"] == "user":
                    yield raw, caller, playback, entry["ms"] * 8, entry["endMs"] * 8

    def test_quiet_margins_stop_at_speech_and_lost_audio(self):
        frame, floor = self.rl["FRAME"], self.rl["FLOOR"]
        margins = stopped = 0
        for _, caller, _, a, b in self.samples():
            for edge in (caller[max(0, a-1280):a][::-1], caller[b:b+1920]):
                size = self.rl["quiet"](edge, floor)
                self.assertEqual(size % frame, 0)
                self.assertTrue(self.np.all(edge[:size] != 0))
                power = self.np.mean(edge[:size].reshape(-1, frame) ** 2, axis=1)
                self.assertTrue(self.np.all(power < floor))
                margins += 1
                if size + frame <= len(edge):
                    next_frame = edge[size:size+frame]
                    self.assertTrue(0 in next_frame or self.np.mean(next_frame ** 2) >= floor)
                    stopped += 1
        self.assertGreater(margins, 0)
        print(f"Margins checked {margins}, stopped before boundary {stopped}")

    def test_number_retry_uses_only_recorded_room_tone(self):
        np = self.np
        edge, size = self.rc["MARGIN"], self.rc["FRAME"]
        allowed = rejected = 0
        for raw, caller, _, a, b in self.samples(gaps=True):
            clip = self.rc["quiet_window"](raw, a, b)
            if clip is None:
                rejected += 1
                continue
            allowed += 1
            self.assertTrue(np.array_equal(clip[edge:-edge], caller[a:b]))
            self.assertTrue(np.array_equal(clip, caller[a-edge:b+edge]))
            self.assertFalse(np.any(clip == 0))
            for samples in (clip[:edge], clip[-edge:]):
                levels = np.mean(samples.reshape(-1, size) ** 2, axis=1)
                self.assertLess(float(np.max(levels)), 10 ** (-42 / 10))
                self.assertLess(float(np.mean(levels)), 10 ** (-48 / 10))
        self.assertGreater(allowed, 0)
        self.assertGreater(rejected, 0)

    def test_retry_never_drops_sound_or_bridges_missing_packets(self):
        frame, floor = self.rl["FRAME"], self.rl["FLOOR"]
        eligible = holes = 0
        for _, caller, _, a, b in self.samples():
            sample = caller[a:b]
            frames = self.np.pad(sample, (0, -len(sample) % frame)).reshape(-1, frame)
            energy = self.np.mean(frames ** 2, axis=1)
            bounds = self.rl["retry_bounds"](sample, energy)
            if 0 in sample:
                self.assertIsNone(bounds)
                holes += 1
            if bounds:
                start, end = bounds
                self.assertTrue(self.np.all(energy[:start] < floor))
                self.assertTrue(self.np.all(energy[end:] < floor))
                self.assertGreaterEqual(len(sample[start*frame:end*frame]), 15*frame)
                eligible += 1
        self.assertGreater(eligible, 0)
        print(f"Eligible alternative boundaries {eligible}, turns with packet loss {holes}")

    def test_echo_and_quiet_do_not_trigger_decoder(self):
        def unexpected(*args):
            self.fail("ambiguous audio sent for decoding")

        from unittest.mock import patch
        counts = {"possible_echo": 0, "quiet": 0}
        with patch.dict(self.rl["asr"], decode_turn=unexpected):
            for raw, caller, playback, a, b in self.samples(gaps=True):
                hint = self.rc["acoustic_hint"](raw, a, b)
                self.assertEqual(hint, self.rl["channel_hint"](caller, playback, a, b))
                if hint:
                    counts[hint] += 1
                    pending = {}
                    result = self.rl["read_turn"](caller, playback, None, a, b, 0,
                                                  len(caller), retries=pending)
                    self.assertEqual(result, "")
                    self.assertFalse(pending)
        self.assertGreater(sum(counts.values()), 0)
        print(f"Excluded ambiguous gaps {counts}")


if __name__ == "__main__":
    unittest.main()
