"""Local Linux inference using the same OmniVoice snapshot and audio protocol."""
import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = (HERE.parent / ".runtime").resolve() / "omnivoice"
MODEL = ROOT / "model"


def load_worker():
    # Keep the application script distinct from the installed omnivoice
    # package. -I also keeps the working directory out of the import path.
    spec = importlib.util.spec_from_file_location("voice_worker", HERE / "omnivoice.py")
    worker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(worker)
    worker.PRIVATE = ROOT
    return worker


@contextmanager
def checked_snapshot(worker):
    """Read each large WSL asset once and load only the verified bytes."""
    manifest = ROOT / "model.sha256"
    if not worker.private_file(manifest):
        raise ValueError("missing_omnivoice_manifest")
    required = {"model.safetensors", "config.json", "tokenizer.json",
                "tokenizer_config.json", "audio_tokenizer/model.safetensors",
                "audio_tokenizer/config.json", "audio_tokenizer/preprocessor_config.json"}
    # Keep temporary files in RAM on WSL. No code, credentials or user
    # samples are ever read from the shared model volume.
    with tempfile.TemporaryDirectory(prefix="glas-omni-", dir="/dev/shm") as folder:
        cache = Path(folder)
        (cache / "audio_tokenizer").mkdir(mode=0o700)
        for line in manifest.read_text().splitlines():
            expected, name = line.split("  ", 1)
            if name not in required | {"audio_tokenizer/LICENSE", "chat_template.jinja"}:
                raise ValueError("invalid_omnivoice_asset")
            source = (MODEL / name).resolve(strict=True)
            if not source.is_relative_to(MODEL.resolve(strict=True)) or not source.is_file():
                raise ValueError("invalid_omnivoice_asset")
            digest = hashlib.sha256()
            with source.open("rb") as src, (cache / name).open("xb") as dst:
                while block := src.read(4 * 1024 * 1024):
                    digest.update(block)
                    dst.write(block)
            if digest.hexdigest() != expected:
                raise ValueError("omnivoice_checksum")
            required.discard(name)
        if required:
            raise ValueError("missing_omnivoice_asset")
        yield cache


def prepare(worker, voice, requests):
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", USE_HUB_KERNELS="NO",
                      HF_HUB_DISABLE_TELEMETRY="1", HF_DATASETS_OFFLINE="1")
    import torch
    import numpy as np
    from omnivoice.models.omnivoice import OmniVoice

    if not torch.cuda.is_available():
        raise RuntimeError("omnivoice_cuda_unavailable")
    _, profile, source = worker.load_profile(voice)
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    with checked_snapshot(worker) as snapshot:
        model = OmniVoice.from_pretrained(str(snapshot), device_map="cuda", dtype=dtype,
                                           local_files_only=True, use_kernels=False, load_asr=False)
    reference = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
         "-i", str(source), "-ss", str(profile["start"]), "-t", str(profile["duration"]),
         "-map_metadata", "-1", "-ac", "1", "-ar", "24000",
         "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
    ).stdout
    samples = np.frombuffer(reference, dtype="<i2").astype(np.float32) / 32768
    prompt = model.create_voice_clone_prompt(
        ref_audio=(torch.from_numpy(samples).reshape(1, -1), 24000),
        ref_text=profile["transcript"], preprocess_prompt=True,
    )
    del samples, reference
    rate = int(model.sampling_rate)
    model.register_forward_pre_hook(requests.check)

    @torch.inference_mode()
    def synthesize(text, steps):
        torch.manual_seed(profile["seed"])
        audio = model.generate(
            text=text, language="ru", voice_clone_prompt=prompt,
            num_step=steps, speed=profile.get("speed"), denoise=profile.get("denoise", True),
            guidance_scale=profile["guidance"],
        )[0]
        if torch.is_tensor(audio):
            audio = audio.detach().cpu().float().numpy()
        audio = np.asarray(audio, dtype=np.float32).reshape(-1)
        peak = np.max(np.abs(audio), initial=0.)
        if not (0.25 < len(audio) / rate < 40 and np.isfinite(audio).all() and peak > .03):
            raise ValueError("invalid_audio")
        return audio / max(1., peak)

    return synthesize, rate


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--voice", choices=("omni", "eva"), required=True)
    args = parser.parse_args()
    local = load_worker()
    output = local.worker_output()
    sys.path.append(str(HERE))
    requests = local.Requests()
    synthesize, rate = prepare(local, args.voice, requests)
    local.serve(output, synthesize, rate, requests, "torch", args.voice)
