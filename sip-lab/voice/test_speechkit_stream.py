"""Offline configuration and transport checks. No cloud requests."""
import asyncio
import base64
import importlib.util
import json
from pathlib import Path
import unittest


def load_worker():
    spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("speechkit_stream.py"))
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


w = load_worker()
stt = w.stt


def ndjson(obj):
    return json.dumps(obj).encode() + b"\n"


def audio(data):
    return ndjson({"audio": base64.b64encode(data).decode("ascii")})


async def run(lines, open_call):
    it = iter(lines)

    async def read():
        return next(it, b"")

    events = []
    await w.process(read, open_call, events.append)
    return events


class Limits(unittest.IsolatedAsyncioTestCase):
    async def test_no_rpc_before_audio(self):
        events = await run([ndjson({"finish": True})], self.fail)
        self.assertEqual(events, [{"ready": True}])
        for line in (b"", b"}\n", audio(b""), ndjson({"eou": 0})):
            with self.assertRaises(w.Failure):
                await run([line], self.fail)

    def test_external_only(self):
        options = w.settings().session_options
        self.assertTrue(options.eou_classifier.HasField("external_classifier"))
        raw = options.recognition_model.audio_format.raw_audio
        self.assertEqual((raw.sample_rate_hertz, raw.audio_channel_count, raw.audio_encoding),
                         (8000, 1, stt.RawAudio.LINEAR16_PCM))


if __name__ == "__main__":
    unittest.main()
