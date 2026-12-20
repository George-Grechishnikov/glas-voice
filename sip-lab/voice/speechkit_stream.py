"""One local NDJSON worker per call. TLS preflight is separate from billing.

The authenticated RecognizeStreaming RPC starts only on valid caller PCM.
The host sends an explicit eou for every turn, including any final tail.
https://aistudio.yandex.ru/ru/docs/speechkit/stt-v3/api-ref/grpc/Recognizer/recognizeStreaming
"""
import asyncio
import base64
from collections import deque
from typing import NamedTuple
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

import grpc
from yandex.cloud.ai.stt.v3 import stt_pb2 as stt, stt_service_pb2_grpc as service


class Failure(Exception):
    """Only hard-coded diagnostic names are safe for the local protocol."""


def require(condition, code):
    if not condition:
        raise Failure(code)


def credential():
    override = os.environ.get("GLAS_SPEECHKIT_DIR")
    private = Path(override) if override else Path(__file__).resolve().parents[1] / ".runtime"
    require(private.is_absolute(), "stt_config")
    info = private.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "stt_config")
    fd = os.open(private / "speechkit-stt.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and not info.st_mode & 0o077 and info.st_size < 4096, "stt_config")
        cfg = json.load(file)
    require(re.fullmatch(r"[a-z0-9-]{8,64}", cfg["folder"]) and
            re.fullmatch(r"[A-Za-z0-9._-]{20,512}", cfg["key"]) and
            not cfg["key"].startswith("sk-"), "stt_config")
    # Service-account credentials already identify the folder.
    return cfg["key"]


def settings():
    pcm = stt.RawAudio(audio_encoding=stt.RawAudio.LINEAR16_PCM,
                       sample_rate_hertz=8000, audio_channel_count=1)
    model = stt.RecognitionModelOptions(
        model="general", audio_processing_type=stt.RecognitionModelOptions.REAL_TIME,
        audio_format=stt.AudioFormatOptions(raw_audio=pcm),
        language_restriction=stt.LanguageRestrictionOptions(
            restriction_type=stt.LanguageRestrictionOptions.WHITELIST, language_code=["ru-RU"]),
        text_normalization=stt.TextNormalizationOptions(
            text_normalization=stt.TextNormalizationOptions.TEXT_NORMALIZATION_DISABLED))
    return stt.StreamingRequest(session_options=stt.StreamingOptions(
        recognition_model=model, eou_classifier=stt.EouClassifierOptions(
            external_classifier=stt.ExternalEouClassifier())))


class Boundary(NamedTuple):
    number: int
    last_sample: int


class Covered(NamedTuple):
    number: int


def packet(line):
    require(0 < len(line) <= 4096 and line.endswith(b"\n"), "stt_input")
    try:
        event = json.loads(line)
        require(type(event) is dict, "stt_input")
        if set(event) == {"eou", "lastSample"}:
            n, last = event["eou"], event["lastSample"]
            require(type(n) is int and 0 < n < 2**53 and type(last) is int and 0 < last <= 180 * 8000, "stt_id")
            return Boundary(n, last)
        require(len(event) == 1, "stt_input")
        if event.get("finish") is True:
            return None
        if "covered" in event:
            num = event["covered"]
            require(type(num) is int and 0 < num < 2**53, "stt_id")
            return Covered(num)
        if "eou" in event:
            num = event["eou"]
            require(type(num) is int and 0 <= num < 2**53, "stt_id")
            return num
        require(isinstance(event.get("audio"), str), "stt_input")
        data = base64.b64decode(event["audio"], validate=True)
        require(0 < len(data) <= 1600 and len(data) % 2 == 0, "stt_pcm")
        return data
    except (ValueError, RecursionError):
        raise Failure("stt_input") from None


class Turns:
    def __init__(self):
        self.samples = self.ack = self.previous_cut = 0
        self.residual = self.unreliable_through = 0
        self.pending = deque()
        self.ids = set()
        self.covered = set()
        self.finals = {}
        self.final_candidate = None
        self.closing = False
        self.unassigned = False

    def request(self, item):
        if isinstance(item, Covered):
            # Private acknowledgement from the local decoder, never sent
            # to SpeechKit. An actual cloud ACK can race this message.
            require(item.number in self.ids, "stt_eou_order")
            self.covered.add(item.number)
            return None
        if self.pending:
            waiting = next((p for p in self.pending if p[0] not in self.covered), None)
            if waiting:
                require(time.monotonic() < waiting[2], "stt_eou_timeout")
        if isinstance(item, bytes):
            self.samples += len(item) // 2
            require(self.samples <= 180 * 8000, "stt_limit")
            return stt.StreamingRequest(chunk=stt.AudioChunk(data=item))
        number, last = item if isinstance(item, Boundary) else (item, self.samples)
        require(number not in self.ids and self.previous_cut < last <= self.samples, "stt_eou_order")
        self.previous_cut = self.samples
        self.ids.add(number)
        self.pending.append((number, self.samples, time.monotonic() + 6, last))
        return stt.StreamingRequest(eou=stt.Eou())

    def response(self, msg):
        kind = msg.WhichOneof("Event")
        cur = msg.audio_cursors
        if kind == "final":
            self.final_candidate = None
        if kind == "final" and msg.final.alternatives:
            best = msg.final.alternatives[0]
            text = best.text.strip()
            through = cur.final_time_ms or best.end_time_ms
            # A final alone doesn't prove EOU. Record only a final received
            # while the oldest cut is pending, inside that cut's observed
            # silence. Never infer a cut from a word/alternative timestamp.
            if self.pending and self.ack < cur.final_time_ms <= cur.received_data_ms:
                turn, sent, _, last = self.pending[0]
                if cur.eou_time_ms < through and last // 8 <= through <= sent // 8:
                    self.final_candidate = (turn, through, cur.final_index + 1)
            if text and through > self.ack:
                # Multiple final fragments may precede an EOU. An empty
                # duplicate must never overwrite a non-empty fragment.
                require(through <= (self.samples + 7) // 8 and len(text) <= 8192, "stt_final")
                key = (through, cur.final_index)
                require(self.finals.get(key, text) == text, "stt_conflict")
                self.finals[key] = text
                # If an earlier EOU cut through speech, never let a fragment
                # from that tail become a new price or a separate consent.
                if self.residual and (not best.words or best.words[0].start_time_ms * 8 < self.residual):
                    self.unreliable_through = max(self.unreliable_through, through)
        if kind == "eou_update":
            end = cur.eou_time_ms or msg.eou_update.time_ms
        elif kind in ("status_code", "partial") and self.pending:
            # SpeechKit repeats an already emitted EOU in AudioCursors.
            # Recover a missing eou_update only with the same final time,
            # its next index, and the same outstanding cut. A receive
            # cursor, a partial hypothesis or a stale EOU cannot close it.
            # If no final arrived, leave recovery to the local decoder.
            end = cur.eou_time_ms
            if (self.final_candidate != (self.pending[0][0], end, cur.final_index)
                    or cur.final_time_ms != end or cur.received_data_ms < end):
                return None
        else:
            return None
        # With ExternalEouClassifier this is the received audio duration
        # at the EOU request. The live received_data_ms can be further ahead.
        if end <= self.ack or (self.closing and not self.pending):
            return None
        self.final_candidate = None
        # The service acknowledges its received audio cursor. It may still
        # be behind the client's send cursor. Match the first outstanding
        # boundary by order and actual trailing silence, never a fixed fudge.
        # A dropped EOU can leave an older cut at the queue head when the
        # service acknowledges a later one. Never move a combined cloud
        # transcript onto either caller turn. Release affected turns to the
        # local decoder in order, and resume after this cursor. A cursor
        # beyond the entire sent stream remains a protocol error.
        require(end * 8 < self.samples + 8, "stt_eou_cursor")
        crossed = []
        while self.pending and end * 8 >= self.pending[0][1] + 8:
            missing, sent, _, _ = self.pending.popleft()
            crossed.append({"eou": missing, "text": "", "uncertain": True,
                            "cursorOverrunMs": end - sent // 8})
        if not self.pending:
            # The service crossed a cut while the next local utterance was
            # still open. No result can prove that its beginning survived.
            self.ack = end
            self.unassigned = True
            self.finals = {k: v for k, v in self.finals.items() if k[0] > end}
            return crossed or None
        turn, sent, _, last = self.pending.popleft()
        unsafe = bool(crossed) or self.unassigned or end * 8 + 7 < last or self.unreliable_through > self.ack
        self.unassigned = False
        self.ack = end
        self.residual = sent if end * 8 + 7 < last else 0
        parts = [self.finals.pop(key) for key in sorted(self.finals) if key[0] <= end]
        text = "" if unsafe else " ".join(parts)
        require(len(text) <= 8192, "stt_final")
        result = {"eou": turn, "text": text}
        if sent // 8 != end:
            result["cursorLagMs"] = max(0, sent // 8 - end)
        if unsafe:
            result["uncertain"] = True
        return [*crossed, result] if crossed else result


def emit(event):
    print(json.dumps(event, ensure_ascii=False, separators=(",", ":")), flush=True)


# This is local idle time only. Voice warmup, authentication and the iPhone's
# dialing and alerting windows can overlap the wait. The RPC and the three-
# minute audio limit start only once the first media packet arrives.
PRE_MEDIA_TIMEOUT = 240


async def process(readline, open_rpc, output=emit):
    output({"ready": True})
    first = packet(await asyncio.wait_for(readline(), PRE_MEDIA_TIMEOUT))
    if first is None:
        return
    require(isinstance(first, bytes), "stt_audio_required")
    state = Turns()
    call = open_rpc()

    async def send():
        await call.write(settings())
        item = first
        while item is not None:
            request = state.request(item)
            if request is not None:
                await call.write(request)
            item = packet(await asyncio.wait_for(readline(), 8))
        state.closing = True
        await call.done_writing()

    async def receive():
        async for message in call:
            result = state.response(message)
            if isinstance(result, list):
                for item in result:
                    output(item)
            elif result is not None:
                output(result)
        require(state.closing and all(p[0] in state.covered for p in state.pending), "stt_incomplete")

    writer, reader = asyncio.create_task(send()), asyncio.create_task(receive())
    try:
        done, _ = await asyncio.wait((writer, reader), return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
        await asyncio.wait_for(asyncio.gather(writer, reader), 6)
    finally:
        call.cancel()
        writer.cancel()
        reader.cancel()
        await asyncio.gather(writer, reader, return_exceptions=True)


async def worker():
    try:
        token = credential()
    except Exception:
        raise Failure("stt_config") from None
    stdin = asyncio.StreamReader(limit=4096)
    transport, _ = await asyncio.get_running_loop().connect_read_pipe(
        lambda: asyncio.StreamReaderProtocol(stdin), sys.stdin.buffer)
    try:
        async with grpc.aio.secure_channel("stt.api.cloud.yandex.net:443", grpc.ssl_channel_credentials(),
                                           options=(("grpc.enable_retries", 0),)) as channel:
            try:
                await asyncio.wait_for(channel.channel_ready(), 12)
            except TimeoutError:
                raise Failure("stt_preflight_timeout") from None
            stub = service.RecognizerStub(channel)
            await process(stdin.readline, lambda: stub.RecognizeStreaming(
                timeout=190, metadata=(("authorization", "Api-Key " + token),)))
    finally:
        transport.close()


if __name__ == "__main__":
    try:
        require(sys.argv[1:] == ["--worker"], "stt_mode")
        asyncio.run(worker())
    except Failure as err:
        emit({"error": str(err)})
        sys.exit(1)
    except grpc.aio.AioRpcError as err:
        emit({"error": "stt_" + err.code().name.lower()})
        sys.exit(1)
    except TimeoutError:
        emit({"error": "stt_timeout"})
        sys.exit(1)
    except Exception:
        emit({"error": "stt_worker"})
        sys.exit(1)
