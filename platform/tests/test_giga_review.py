"""Local archive tests for the GigaAM interval reader and its isolated process."""
import http.client
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
import wave


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/giga-review.py"


@unittest.skipUnless(os.environ.get("GLAS_TEST_LOCAL_OFFERS") == "1", "local archive only")
class GigaReview(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.worker = runpy.run_path(str(SCRIPT))
        connection = http.client.HTTPConnection("127.0.0.1", 4343, timeout=6)
        try:
            connection.request("GET", "/api/state")
            response = connection.getresponse()
            if response.status != 200:
                raise RuntimeError("local archive unavailable")
            calls = json.load(response)["calls"]
        finally:
            connection.close()
        directory = Path(os.environ.get("GLAS_TEST_AUDIO_DIR", ROOT / ".runtime/audio"))
        cls.records = []
        for call in calls:
            path = directory / (call["id"] + ".wav")
            if (not call.get("ended") or not call.get("recording") or path.parent != directory
                    or not path.is_file() or path.is_symlink()):
                continue
            spans = [s for s in call["metrics"].get("transcriptSpans", []) if s["speaker"] == "user"]
            gaps = [g for g in (call.get("transcriptState") or {}).get("gaps", []) if g["speaker"] == "user"]
            cls.records.append((path, spans, gaps))
        if not cls.records:
            raise RuntimeError("no local recordings")

    def test_strict_clock_only_input(self):
        _, spans, _ = max(self.records, key=lambda row: len(row[1]))
        original = spans[0]
        a, b = original["ms"], original["endMs"]
        span = {"ms": a, "endMs": b}
        windows = self.worker["windows"]
        self.assertEqual(windows([span]), [(a*8, b*8)])
        for invalid in ([original], [span] * 17, [dict(span, ms=True)], [dict(span, ms=b)],
                        [dict(span, ms=b, endMs=a)], [dict(span, endMs=b+181000)]):
            with self.assertRaises(ValueError):
                windows(invalid)
        with self.assertRaises(ValueError):
            self.worker["recording"](SCRIPT)

    def test_pcm_is_the_exact_caller_interval(self):
        import numpy as np

        selected = packet_loss = rejected_echo = 0
        for path, spans, gaps in self.records:
            tracks = self.worker["recording"](path)
            playback = tracks[:, 1].astype(np.float32) / 32768
            with wave.open(str(path), "rb") as wav:
                for span in spans + gaps:
                    a, b = span["ms"] * 8, span["endMs"] * 8
                    pcm = self.worker["caller_pcm"](tracks, playback, a, b)
                    if not pcm:
                        rejected_echo += int(span.get("acoustic") == "possible_echo")
                        continue
                    wav.setpos(a)
                    stereo = np.frombuffer(wav.readframes(b-a), dtype="<i2").reshape(-1, 2)
                    self.assertTrue(pcm == stereo[:, 0].tobytes())
                    selected += 1
                    packet_loss += int(0 in stereo[:, 0])
                self.assertIsNone(self.worker["caller_pcm"](tracks, playback, 0, len(tracks)+8))
        self.assertGreater(selected, 0)
        print(f"Recordings {len(self.records)}, eligible clips {selected}, "
              f"clips with holes {packet_loss}, rejected echo candidates {rejected_echo}")

    @unittest.skipUnless(os.environ.get("GLAS_TEST_GIGA_REVIEW") == "1", "local weights required")
    def test_two_heads_and_no_carry_over_between_turns(self):
        path, spans, _ = max(self.records, key=lambda row: len(row[1]))
        # Decode an actual interval twice with other turns in between.
        batch = [{key: span[key] for key in ("ms", "endMs")} for span in spans[:15]]
        batch.append(batch[0])
        proc = subprocess.run([sys.executable, "-IB", str(SCRIPT), str(path)],
                              input=json.dumps(batch), capture_output=True,
                              text=True, timeout=30, check=True)
        rows = json.loads(proc.stdout)
        self.assertEqual(len(rows), len(batch))
        for row in rows:
            self.assertEqual(set(row), {"text", "raw"})
            self.assertTrue(all(isinstance(value, str) for value in row.values()))
        self.assertTrue(any(row["text"] and row["raw"] for row in rows))
        self.assertTrue(rows[0] == rows[-1])


if __name__ == "__main__":
    unittest.main()
