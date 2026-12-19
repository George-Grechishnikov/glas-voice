"""Offline Russian synthesis using VoiceStudio's installed runtime."""
import argparse
import base64
import hashlib
import json
import logging
import os
from pathlib import Path
import signal
import threading
import queue
import subprocess
import sys
import tempfile
import time
import wave

HERE = Path(__file__).resolve().parent
PRIVATE = HERE.parent / ".runtime" / "omnivoice"
RUNTIME = Path.home() / "Library/Application Support/VoiceStudio/runtime/project"
MODEL = (Path.home() / ".cache/huggingface/hub/models--k2-fsa--OmniVoice/snapshots"
         / "c5fdb5ccb189668d56333f77ba2629f4cd7535f4")


def worker_output():
    # Keep one private descriptor for the protocol. Native libraries can write
    # to fd 1 directly, and diagnostics from tokenizers may contain input text.
    output = os.fdopen(os.dup(1), "wb")
    with open(os.devnull, "wb") as null:
        os.dup2(null.fileno(), 1)
        os.dup2(null.fileno(), 2)
    logging.disable(logging.CRITICAL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    return output


def alaw(audio, rate):
    # OmniVoice fade_and_pad_audio appends 100 ms of zeros on either side.
    # Never trim nonzero samples, even if they are very quiet.
    pad = int(rate * 0.1)
    if pad and len(audio) > 2 * pad:
        if not audio[:pad].any():
            audio = audio[pad:]
        if not audio[-pad:].any():
            audio = audio[:-pad]
    # VoiceStudio ships Python 3.11 and libsoxr. No ffmpeg process per phrase.
    import audioop
    import soxr
    import numpy as np
    pcm = soxr.resample(audio, rate, 8000, quality="HQ")
    pcm = np.rint(np.clip(pcm, -1, 1) * 32767).astype("<i2")
    if not pcm.size:
        raise ValueError("Empty audio")
    return audioop.lin2alaw(pcm.tobytes(), 2)


class Requests:
    def __init__(self):
        self.queue = queue.Queue(maxsize=2)
        self.active = None
        self.cancelled = None

    def read(self):
        # IDs are monotonic. A late cancellation must never affect a new turn.
        try:
            for line in sys.stdin.buffer:
                message = json.loads(line)
                if type(message.get("cancel")) is int:
                    self.cancelled = message["cancel"]
                else:
                    self.queue.put(message)
        finally:
            self.queue.put(None)

    def check(self, *_):
        if self.active is not None and self.cancelled == self.active:
            from local_inference import Cancelled
            raise Cancelled()


def serve(output, synthesize, rate, requests, engine, voice):
    from local_inference import Cancelled

    def send(message):
        output.write((json.dumps(message, separators=(",", ":")) + "\n").encode("ascii"))
        output.flush()

    alaw(synthesize("Секунду, уточню информацию.", 8), rate)
    threading.Thread(target=requests.read, daemon=True).start()
    send({"ready": True, "engine": engine, "voice": voice})
    while (request := requests.queue.get()) is not None:
        request_id = None
        try:
            if type(request["id"]) is not int:
                raise ValueError
            requests.active = request_id = request["id"]
            text, steps = request["text"], request["steps"]
            if not isinstance(text, str) or not text.strip() or len(text) > 250:
                raise ValueError
            if type(steps) is not int or not 4 <= steps <= 32:
                raise ValueError
            start = time.monotonic()
            requests.check()
            raw = alaw(synthesize(text.strip(), steps), rate)
            requests.check()
            reply = {"id": request_id, "audio": base64.b64encode(raw).decode("ascii"),
                     "ms": round(1000 * (time.monotonic() - start))}
        except Cancelled:
            reply = {"id": request_id, "cancelled": True}
        except Exception:
            reply = {"id": request_id, "error": "synthesis_failed"}
        finally:
            requests.active = None
        send(reply)


def private_file(path):
    if path.is_symlink() or not path.is_file():
        return False
    info = path.stat()
    return info.st_uid == os.getuid() and info.st_nlink == 1 and not info.st_mode & 0o077


def load_profile(voice):
    # Never substitute the other speaker, including in offline previews.
    directory, name, bot = {
        "omni": (PRIVATE, "Локальный голос", "Глас"),
        "eva": (PRIVATE / "eva", "Ева", "Ева"),
    }[voice]
    path = directory / "profile.json"
    if directory.is_symlink() or not private_file(path) or path.stat().st_size > 16_384:
        sys.exit("Личный профиль не настроен или доступен другим пользователям.")
    profile = json.loads(path.read_text())
    if profile.get("name") != name or profile.get("botName") != bot:
        sys.exit("Выбран другой голос. Синтез отменён.")
    if not isinstance(profile.get("transcript"), str) or not profile["transcript"].strip():
        sys.exit("Для локального профиля нужна расшифровка.")
    source = Path(profile["source"])
    if voice == "eva" and (profile.get("local_audition_only") is not True or
                           source != directory / "reference.wav" or not private_file(source)):
        sys.exit("Нет закрытого локального образца Ева для пробы.")
    if not source.is_file() or hashlib.sha256(source.read_bytes()).hexdigest() != profile["sha256"]:
        sys.exit("Исходная запись отсутствует или изменилась. Синтез отменён.")
    return directory, profile, source


def build():
    parser = argparse.ArgumentParser(description="Синтез речи на этом Mac без звонка")
    parser.add_argument("text", nargs="?", help="Пробная реплика без звонка.")
    parser.add_argument("--preview", metavar="TEXT", help="Сохранить пробную реплику.")
    parser.add_argument("--worker", action="store_true", help="Локальный протокол JSON Lines.")
    parser.add_argument("--voice", choices=("omni", "eva"), default="omni",
                        help="omni — Глас, eva — Ева.")
    args = parser.parse_args()
    os.umask(0o077)
    if sum((args.worker, args.preview is not None, args.text is not None)) != 1:
        parser.error("Выберите один режим синтеза.")
    if args.preview is not None:
        args.text = args.preview
    output = worker_output() if args.worker else None
    if args.text is not None and not 1 <= len(args.text.strip()) <= 250:
        parser.error("Нужна реплика от 1 до 250 символов.")
    directory, profile, source = load_profile(args.voice)
    if not MODEL.is_dir():
        sys.exit("Не найден установленный снимок OmniVoice.")

    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_DATASETS_OFFLINE="1",
                      PYTORCH_ENABLE_MPS_FALLBACK="1", HF_HUB_DISABLE_TELEMETRY="1")
    sys.path[:0] = [str(RUNTIME), str(RUNTIME / "backend")]
    import torch
    import numpy as np
    from omnivoice.models.omnivoice import OmniVoice
    from omnivoice.utils.dtype import tts_dtype_name

    device = "mps" if torch.backends.mps.is_available() else "cpu"
    model = OmniVoice.from_pretrained(str(MODEL), device_map=device,
                                       dtype=getattr(torch, tts_dtype_name(device)), local_files_only=True,
                                       load_asr=False, allow_tokenizer_fallback=False)
    rate = int(model.sampling_rate)
    # Use the same decoded PCM16 reference as the original WAV-based CLI, but
    # never put a copy on disk. Keep only the reusable prompt in the worker.
    reference = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
         "-i", str(source), "-ss", str(profile["start"]), "-t", str(profile["duration"]),
         "-map_metadata", "-1", "-ac", "1", "-ar", "24000",
         "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
    ).stdout
    samples = np.frombuffer(reference, dtype="<i2").astype(np.float32) / 32768.0
    prompt = model.create_voice_clone_prompt(
        ref_audio=(torch.from_numpy(samples).reshape(1, -1), 24000),
        ref_text=profile["transcript"], preprocess_prompt=True,
    )
    del samples, reference

    requests = Requests()
    engine = "torch"
    fast = None
    if args.worker and device == "mps":
        # Load the *same* local k2-fsa weights; no new model or API.
        try:
            from local_inference import mlx_synth
            fast = mlx_synth(MODEL, profile, prompt, model.duration_estimator,
                             model.text_tokenizer, requests.check)
        except (ImportError, OSError, RuntimeError, ValueError, AttributeError):
            fast = None
    if fast:
        engine = "mlx"
        del model
        torch.mps.empty_cache()
    elif args.worker:
        model.register_forward_pre_hook(requests.check)

    def synthesize(text, steps):
        if fast:
            audio = fast(text, steps)
        else:
            result = model.generate(text=text, language="ru", voice_clone_prompt=prompt,
                                    seed=profile["seed"], num_step=steps,
                                    speed=profile.get("speed"), denoise=profile.get("denoise", True),
                                    duration=profile.get("audition_duration") if text == profile.get("audition_text") else None,
                                    guidance_scale=profile["guidance"])[0]
            audio = result.detach().cpu().float().numpy().reshape(-1)
        if not (0.25 < len(audio) / rate < 40 and np.isfinite(audio).all() and np.abs(audio).max() > .03):
            raise ValueError("Недопустимый сигнал")
        return audio / max(1.0, float(np.abs(audio).max()))

    if args.worker:
        return serve(output, synthesize, rate, requests, engine, args.voice)

    start = time.monotonic()
    audio = synthesize(args.text, profile["steps"])
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        sample = Path(tmp) / "preview.wav"
        with wave.open(str(sample), "wb") as w:
            w.setparams((1, 2, rate, 0, "NONE", ""))
            w.writeframes(np.rint(audio * 32767).astype("<i2").tobytes())
        sample.replace(directory / "preview.wav")
    print(f"Проба · {len(audio)/rate:.2f} с звука за {time.monotonic()-start:.2f} с")
    print(directory / "preview.wav")


if __name__ == "__main__":
    python = RUNTIME / ".venv/bin/python"
    if not python.is_file():
        sys.exit("Не установлена локальная среда VoiceStudio.")
    if Path(sys.prefix) != RUNTIME / ".venv":
        os.execv(str(python), [str(python), "-B", "-u", str(Path(__file__).resolve()), *sys.argv[1:]])
    build()
