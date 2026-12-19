"""Offline checks for framing and sample continuity across GigaAM packets."""
import base64
import contextlib
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("gigaam_stream.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def line(**event):
    return json.dumps(event).encode() + b"\n"


pcm = line(audio=base64.b64encode(bytes(640)).decode())
cut = line(eou=1, lastSample=320)
end = line(finish=True)


class Protocol(unittest.TestCase):
    def test_only_complete_ordered_turns(self):
        stream = Mock()
        stream.finish.return_value = {"e2e": "", "raw": ""}
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            worker.run(stream, io.BytesIO(pcm + cut + pcm + line(eou=2, lastSample=5000) + end))
        self.assertEqual([json.loads(s)["eou"] for s in output.getvalue().splitlines()], [1, 2])
        self.assertEqual(stream.finish.call_count, 2)

    def test_reject_truncated_audio_and_wrong_boundaries(self):
        for data in (b"", end[:-1], cut, pcm + end, line(audio="AQ=="), line(audio="@"),
                     pcm + line(eou=2, lastSample=320), pcm + line(eou=True, lastSample=320),
                     pcm + line(eou=1, lastSample=0), line(finish=1), b" " * 4097):
            with self.assertRaises(ValueError):
                worker.run(Mock(), io.BytesIO(data))

    def test_network_disabled(self):
        with self.assertRaises(PermissionError):
            worker.offline("urllib.Request", ())


@unittest.skipUnless(importlib.util.find_spec("torchaudio"), "requires private GigaAM venv")
class Continuity(unittest.TestCase):
    def test_variable_packets_match_whole_resample_and_flush_once(self):
        import torch
        import torchaudio

        torch.set_num_threads(1)
        stream = worker.Stream.__new__(worker.Stream)
        stream.torch = torch
        stream.resample = torchaudio.transforms.Resample(8000, 16000)
        pieces = []

        def accept(packet, final):
            pieces.append(packet)
            return {"e2e": SimpleNamespace(text="." if final else " a"),
                    "raw": SimpleNamespace(text="" if final else " b")}

        stream.stream = Mock(transcribe_partial=accept)
        stream.reset()
        source = torch.arange(-2971, 3484, dtype=torch.int16)
        expected = stream.resample(source.float() / 32768)
        for size in (1, 160, 320, 537):
            pieces.clear()
            for piece in source.split(size):
                stream.feed(piece.numpy().tobytes())
            self.assertTrue(pieces)
            result = stream.finish()
            torch.testing.assert_close(torch.cat(pieces), expected)
            self.assertEqual(result["e2e"], (" a" * (len(pieces)-1)).strip() + ".")
            self.assertEqual(result["raw"], (" b" * (len(pieces)-1)).strip())
            self.assertFalse(stream.pending or stream.history)
