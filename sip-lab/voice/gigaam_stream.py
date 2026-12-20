"""One private GigaAM v4 stream per call. stdin carries 8 kHz mono PCM, never paths."""
import base64
import hashlib
import json
import os
from pathlib import Path
import sys

MODELS = Path(__file__).resolve().parents[1] / ".runtime" / "gigaam" / "models"
FILES = {
    "v4_rnnt.ckpt": "3b44d3f09af3619e5a36efa86debc2807158e077457d41f683b9155ca7bd5f19",
    "v4_rnnt_e2e_tokenizer.model": "f547bcb38e071694ef1ddb25d9d40c86b4ab88cd0b16ab9fd52f27dd52c48e39",
    "v4_rnnt_raw_tokenizer.model": "dcbe2598d1b374065091832970593a06065d498a43fbb1787de73e180d0556bc",
}


def offline(event, args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto", "urllib.Request"):
        raise PermissionError("offline")


def verify():
    for name, digest in FILES.items():
        with (MODELS / name).open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != digest:
                raise ValueError("gigaam_checksum")


class Stream:
    def __init__(self, *, standby=False):
        verify()
        import torch
        import torchaudio
        import gigaam

        # Keep the pre-existing CPU path on the Mac. A GPU deployment
        # must opt in explicitly so it cannot hide a missing CUDA driver.
        self.device = "cuda" if os.environ.get("GLAS_GIGA_CUDA") == "1" else "cpu"
        if self.device == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("gigaam_cuda_unavailable")
        if sys.platform == "darwin":
            torch.backends.mkldnn.enabled = False
        torch.set_num_threads(1)
        self.torch = torch
        self.standby = standby
        self.resample = torchaudio.transforms.Resample(8000, 16000)
        # A standby receives a complete span. Use the encoder's full
        # supported lookahead without waiting for any additional audio.
        self.stream = gigaam.load_model("v4_rnnt", download_root=str(MODELS), device=self.device,
                                        streaming=True, future_context_ms=None if standby else 160,
                                        language="ru")
        self.reset()
        # Exercise both decoder heads before allowing the dialler to proceed.
        self.feed(bytes(6400))
        self.finish()

    def reset(self):
        self.stream.reset_state()
        self.pending = bytearray()
        self.history = bytearray()
        self.parts = {"e2e": [], "raw": []}

    def feed(self, pcm):
        self.pending.extend(pcm)
        # Keep a 16-sample overlap either side of the resampling boundary.
        # The first block also needs the feature extractor's window overlap.
        size = (160 if self.history else 200) * 16
        while len(self.pending) >= size + 32:
            self.decode(size, False)
            size = 160 * 16

    def decode(self, size, final):
        data = self.history + self.pending[:size + 32]
        samples = self.torch.frombuffer(data, dtype=self.torch.int16).float() / 32768
        first = len(self.history)
        # 2 bytes at 8 kHz become 2 float samples at 16 kHz.
        packet = self.resample(samples)[first:first + size]
        self.history = self.pending[size-32:size]
        del self.pending[:size]
        # GigaAM publishes deltas, including spaces, with the last one on flush.
        result = self.stream.transcribe_partial(packet, final=final)
        for key in self.parts:
            self.parts[key].append(result[key].text)

    def finish(self, pcm=b""):
        # A standby already has both sides of each word. For sustained
        # speech spanning at least four encoder windows (excluding our
        # pre-roll and endpoint pause), decode the whole utterance once
        # with the same weights. Short replies retain the streaming path.
        if pcm and self.standby:
            window_ms = max(self.stream.supported_future_context_ms)
            if len(pcm) >= 16 * (120 + 4 * window_ms + 480):
                with self.torch.inference_mode():
                    samples = self.torch.frombuffer(bytearray(pcm), dtype=self.torch.int16)
                    wave = self.resample(samples.float() / 32768).unsqueeze(0)
                    lengths = self.torch.tensor([wave.shape[-1]])
                    model = self.stream.model
                    encoded, lens = model(wave.to(self.device), lengths.to(self.device), language="ru")
                    decoded = model.decode(encoded, lens)
                    return {key: decoded[key][0].strip() for key in self.parts}
        self.pending.extend(pcm)
        self.decode(len(self.pending), True)
        result = {key: "".join(values).strip() for key, values in self.parts.items()}
        self.reset()
        return result


def emit(event):
    print(json.dumps(event, ensure_ascii=False), flush=True)


def run(stream, source):
    turn, samples, first, last = 1, 0, 0, 0
    while line := source.readline(4097):
        if len(line) > 4096 or not line.endswith(b"\n"):
            raise ValueError("gigaam_frame")
        m = json.loads(line)
        if not isinstance(m, dict):
            raise ValueError("gigaam_frame")
        if set(m) == {"audio"} and isinstance(m["audio"], str):
            pcm = base64.b64decode(m["audio"], validate=True)
            samples += len(pcm) // 2
            if not 0 < len(pcm) <= 1920 or len(pcm) % 2 or samples > 181 * 8000:
                raise ValueError("gigaam_pcm")
            stream.feed(pcm)
        elif set(m) == {"eou", "lastSample"}:
            if (type(m["eou"]) is not int or m["eou"] != turn or samples <= first
                    or type(m["lastSample"]) is not int or not last < m["lastSample"] <= 181 * 8000):
                raise ValueError("gigaam_order")
            last = m["lastSample"]
            result = stream.finish()
            emit({"eou": turn, "text": result["e2e"], "raw": result["raw"]})
            turn += 1
            first = samples
        elif set(m) == {"finish"} and m["finish"] is True and samples == first:
            return
        else:
            raise ValueError("gigaam_order")
    raise ValueError("gigaam_eof")


def run_standby(stream, source):
    turn = 0
    while header := source.read(4):
        length = int.from_bytes(header, "little")
        if len(header) != 4 or not 0 < length <= 30 * 8000 * 2 or length % 2:
            raise ValueError("gigaam_pcm")
        data = source.read(length)
        if len(data) != length:
            raise ValueError("gigaam_eof")
        turn += 1
        result = stream.finish(data)
        emit({"eou": turn, "text": result["e2e"], "raw": result["raw"]})
        del data, result


if __name__ == "__main__":
    sys.addaudithook(offline)
    model = Stream(standby=sys.argv[1:] == ["--standby"])
    if sys.argv[1:] == ["--standby"]:
        emit({"ready": True, "standby": True})
        run_standby(model, sys.stdin.buffer)
    else:
        emit({"ready": True})
        run(model, sys.stdin.buffer)
