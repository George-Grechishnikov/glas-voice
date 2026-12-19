"""Offline only. Reuse observed recognition events, never make an RPC."""
import asyncio
import base64
import os
import hashlib
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import wave


def load_worker():
    spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("speechkit_stream.py"))
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    return worker


w = load_worker()
stt = w.stt
root = Path(__file__).resolve().parents[2]
result = root / "sip-lab/.runtime/speechkit-replay/result.json"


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


@unittest.skipUnless(result.with_name("speechkit-cursors.json").is_file(), "Local timing capture unavailable")
class ExternalEOU(unittest.TestCase):
    def test_external_cursor_within_actual_silence(self):
        # Numeric events from a single permitted replay on 18 Dec 2026.
        # Last voice sample and send cursor are measured on the Mac.
        rows = json.loads(result.with_name('speechkit-cursors.json').read_text())
        first = rows.pop(0)
        t = w.Turns()
        t.samples = int(first["sent"] * 8)
        t.request(w.packet(ndjson({"eou": 1, "lastSample": 5340 * 8})))
        events = []
        for row in rows:
            t.samples = int(row["sent"] * 8)
            msg = stt.StreamingResponse()
            c = msg.audio_cursors
            c.received_data_ms, c.final_time_ms = row["recv"], row["final_ms"]
            c.final_index, c.eou_time_ms = row["idx"], row["eou_ms"]
            if row["kind"] == "final":
                self.assertEqual(row["chars"], 0)
                msg.final.alternatives.add(text="", start_time_ms=row["start"], end_time_ms=row["end"])
            else:
                msg.eou_update.time_ms = row["end"]
            answer = t.response(msg)
            if answer is not None:
                events.append(answer)
        self.assertEqual(events, [{"eou": 1, "cursorLagMs": 220, "text": ""}])
        self.assertFalse(t.pending)

    @unittest.skipUnless(result.with_name("short-events.jsonl").is_file(), "Local status events unavailable")
    def test_status_cursor_recovers_only_a_matching_final(self):
        # Replay the archived external EOU trace. Withhold just its first
        # EOU update. The later status has already advanced received_data_ms
        # beyond the EOU, but still carries the original final and EOU time.
        rows = [json.loads(line) for line in result.with_name("short-events.jsonl").read_text().splitlines()]
        cut = next(row for row in rows if row.get("kind") == "sent_eou")
        trace = []
        for row in rows[rows.index(cut)+1:]:
            kind = row.get("kind")
            if kind not in ("status_code", "final", "eou_update"):
                continue
            msg = stt.StreamingResponse()
            c = msg.audio_cursors
            c.received_data_ms, c.final_time_ms = row["recv"], row["final_ms"]
            c.final_index, c.eou_time_ms = row["idx"], row["eou_ms"]
            if kind == "final":
                self.assertEqual(row["chars"], 0)
                msg.final.alternatives.add(text="", start_time_ms=row["start"], end_time_ms=row["end"])
            elif kind == "status_code":
                msg.status_code.code_type = row["status"]
            else:
                msg.eou_update.time_ms = row["end"]
            trace.append((kind, int(row["sent"] * 8), msg))

        # Without the actual final, or without proof the cursor falls in
        # the trailing silence, no later status may stand in for the ACK.
        for mode in ("matched", "no_final", "no_silence"):
            with self.subTest(mode=mode):
                t = w.Turns()
                t.samples = int(cut["sent"] * 8)
                t.request(1 if mode == "no_silence" else w.Boundary(1, 5340 * 8))
                events = []
                for kind, samples, msg in trace:
                    t.samples = samples
                    if kind == "eou_update" or (mode == "no_final" and kind == "final"):
                        continue
                    reply = t.response(msg)
                    if reply is not None:
                        self.assertEqual(kind, "status_code")
                        events.append(reply)
                if mode == "matched":
                    self.assertEqual(events, [{"eou": 1, "cursorLagMs": 220, "text": ""}])
                    self.assertFalse(t.pending)
                    for kind, _, msg in trace:
                        if kind == "eou_update":
                            self.assertIsNone(t.response(msg))
                else:
                    self.assertFalse(events)
                    self.assertEqual(len(t.pending), 1)


def observed(report):
    # The archived probe used Yandex's internal EOU. We replay its observed
    # end times as the requested boundaries to test correlation, not VAD.
    by_id = {row["finalIndex"]: row for row in report["finals"]}
    for row in report["eou"]:
        ix, end = row["finalIndex"], row["endMs"]
        final = by_id[ix]
        fragment = stt.StreamingResponse()
        fragment.audio_cursors.final_time_ms = final["cursorMs"]
        fragment.audio_cursors.final_index = ix
        fragment.audio_cursors.received_data_ms = final["receivedMs"]
        fragment.final.alternatives.add(text=final["text"], start_time_ms=final["ms"],
                                        end_time_ms=final["endMs"])
        ack = stt.StreamingResponse()
        ack.audio_cursors.eou_time_ms = end
        ack.audio_cursors.received_data_ms = row["receivedMs"]
        ack.eou_update.time_ms = end
        yield end, ix, fragment, ack


@unittest.skipUnless(result.is_file(), "Local SpeechKit probe unavailable")
class Replay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        info = result.stat()
        if info.st_mode & 0o077:
            raise RuntimeError("private_probe_required")
        report = json.loads(result.read_text())
        if report["status"] != "completed":
            raise unittest.SkipTest("No completed SpeechKit probe")
        cls.events = list(observed(report))
        cls.expected = {r["finalIndex"]: r["text"].strip() for r in report["finals"] if r["text"].strip()}
        cls.pcm = None
        for path in (root / "platform/.runtime/audio").glob("*.wav"):
            if path.stat().st_size != report["durationMs"] * 32 + 44:
                continue
            with wave.open(str(path), "rb") as wav:
                frames = wav.readframes(wav.getnframes())
            track = bytearray(len(frames) // 2)
            track[0::2], track[1::2] = frames[0::4], frames[1::4]
            if hashlib.sha256(track).hexdigest() == os.environ.get('GLAS_TEST_AUDIO_SHA256'):
                cls.pcm = bytes(track)
                break
        if cls.pcm is None:
            raise unittest.SkipTest("Caller recording unavailable")

    def test_order_and_empty_duplicates(self):
        # Queue all the real boundaries before returning any responses.
        turns = w.Turns()
        previous = 0
        for end, ix, _, _ in self.events:
            if end <= previous:
                continue
            for start in range(previous, end, 100):
                segment = self.pcm[start * 16:min(end, start + 100) * 16]
                request = turns.request(w.packet(audio(segment)))
                self.assertTrue(request.chunk.data == segment)
            turns.request(ix)
            previous = end
        actual = []
        for _, _, fragment, ack in self.events:
            self.assertIsNone(turns.response(fragment))
            event = turns.response(ack)
            if event is not None:
                actual.append(event)
        self.assertFalse(turns.pending)
        self.assertEqual(len(actual), len(self.expected))
        # Do not dump private text in a failed assertion.
        self.assertTrue({row["eou"]: row["text"] for row in actual} == self.expected)

    def test_real_empty_and_multi_final(self):
        spoken = [r for r in self.events if r[1] in self.expected]
        turns = w.Turns()
        end, ix, _, ack = spoken[1]
        turns.request(self.pcm[:16 * end])
        turns.request(ix)
        for _, _, fragment, _ in spoken[:2]:
            turns.response(fragment)
        result = turns.response(ack)
        self.assertTrue(result["text"] == " ".join(self.expected[r[1]] for r in spoken[:2]))
        turns = w.Turns()
        end, ix, empty, ack = next(r for r in self.events if r[1] not in self.expected)
        turns.request(self.pcm[:16 * end])
        turns.request(ix)
        turns.response(empty)
        self.assertEqual(turns.response(ack), {"eou": ix, "text": ""})

    def test_bounds_and_mismatched_cursor(self):
        turns = w.Turns()
        turns.request(self.pcm[:1600])
        turns.request(0)
        with self.assertRaises(w.Failure):
            turns.response(self.events[0][3])
        with self.assertRaises(w.Failure):
            turns.request(0)
        with self.assertRaises(w.Failure):
            turns.request(self.pcm)
            turns.request(self.pcm)

    def test_missing_ack_does_not_move_words_between_turns(self):
        # Replay archived packets and final events. Omit only the first
        # acknowledgment. The next one must not close the whole RPC or put
        # both readings on a single line. The third is independently usable.
        first, second, third = [r for r in self.events if r[1] in self.expected][:3]
        turns = w.Turns()
        start = 0
        for end, ix, fragment, _ in (first, second, third):
            turns.request(self.pcm[start * 16:end * 16])
            turns.request(ix)
            turns.response(fragment)
            start = end
        recovered = turns.response(second[3])
        self.assertEqual([x["eou"] for x in recovered], [first[1], second[1]])
        self.assertTrue(all(x.get("uncertain") and not x["text"] for x in recovered))
        self.assertEqual(recovered[0]["cursorOverrunMs"], second[0] - first[0])
        self.assertIsNone(turns.response(first[3]))
        self.assertIsNone(turns.response(second[3]))
        self.assertTrue(turns.response(third[3])["text"] == self.expected[third[1]])
        self.assertFalse(turns.pending)

    def test_long_pause_after_a_local_result_does_not_expire_the_next_turn(self):
        # Two actual, consecutive nonempty probe results, including the
        # recorded pause. No sleeping or remote request is needed.
        first, second = [r for r in self.events if r[1] > 0 and r[1] in self.expected][:2]
        self.assertGreater(second[0] - first[0], 6000)
        coverage = w.packet(ndjson({"covered": first[1]}))
        for covered in (False, True):
            turns = w.Turns()
            with self.assertRaises(w.Failure):
                turns.request(coverage)
            with patch.object(w.time, "monotonic", return_value=first[0] / 1000):
                turns.request(self.pcm[:first[0] * 16])
                turns.request(first[1])
                if covered:
                    self.assertIsNone(turns.request(coverage))
            with patch.object(w.time, "monotonic", return_value=second[0] / 1000):
                clip = self.pcm[first[0] * 16:second[0] * 16]
                if not covered:
                    with self.assertRaisesRegex(w.Failure, "stt_eou_timeout"):
                        turns.request(clip)
                    continue
                turns.request(clip)
                turns.request(second[1])
                turns.response(second[2])
                repaired = turns.response(second[3])
                self.assertEqual([x["eou"] for x in repaired], [first[1], second[1]])
                self.assertTrue(all(x["uncertain"] and not x["text"] for x in repaired))
                self.assertFalse(turns.pending)

    def test_unsolicited_cut_quarantines_only_the_open_span(self):
        first, second, third = [r for r in self.events if r[1] in self.expected][:3]
        turns = w.Turns()
        turns.request(self.pcm[:first[0] * 16])
        turns.response(first[2])
        self.assertIsNone(turns.response(first[3]))
        turns.request(self.pcm[first[0] * 16:second[0] * 16])
        turns.request(second[1])
        turns.response(second[2])
        result = turns.response(second[3])
        self.assertTrue(result["uncertain"] and not result["text"])
        turns.request(self.pcm[second[0] * 16:third[0] * 16])
        turns.request(third[1])
        turns.response(third[2])
        self.assertTrue(turns.response(third[3])["text"] == self.expected[third[1]])

    def test_fractional_packet_lengths_preserve_sample_clock(self):
        end, ix, fragment, ack = self.events[0]
        turns = w.Turns()
        # Split an actual span at submillisecond sample offsets.
        for i in range(0, end * 16, 1598):
            part = self.pcm[i:min(i + 1598, end * 16)]
            turns.request(w.packet(audio(part)))
        turns.request(ix)
        turns.response(fragment)
        self.assertTrue(turns.response(ack)["text"] == self.expected[ix])

    def test_tail_and_single_rpc(self):
        end, ix, fragment, ack = next(r for r in self.events if r[1] > 0 and r[1] in self.expected)
        sent = []

        class LocalStream:
            def __init__(self):
                self.done = asyncio.Event()
                self.writes = 0
                sent.append(self)

            async def write(self, request):
                self.writes += 1
                self.last_kind = request.WhichOneof("Event")

            async def done_writing(self):
                self.done.set()

            async def __aiter__(self):
                await self.done.wait()
                yield fragment
                yield ack

            def cancel(self):
                pass

        track = self.pcm[:end * 16]
        lines = [audio(track[i:i + 1600]) for i in range(0, len(track), 1600)]
        # Only settings, audio and EOU go to the recognition stream.
        expected_writes = len(lines) + 2
        lines.extend((ndjson({"eou": ix}), ndjson({"covered": ix}), ndjson({"finish": True})))
        responses = asyncio.run(run(lines, LocalStream))
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0].writes, expected_writes)
        self.assertEqual(sent[0].last_kind, "eou")
        self.assertEqual(len(responses), 2)
        self.assertTrue(responses[-1] == {"eou": ix, "text": self.expected[ix]})


if __name__ == "__main__":
    unittest.main()
