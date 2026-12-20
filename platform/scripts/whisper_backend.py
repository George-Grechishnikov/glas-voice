"""Use the native offline decoder while keeping the same word-level evidence."""
from functools import lru_cache
import hashlib
import io
from pathlib import Path
import sys


MODEL = "large-v3-turbo.pt"
# SHA-256 published by OpenAI for the original Whisper large-v3-turbo.
SHA256 = "aff26ae408abcba5fbf8813c21e62b0941638c5f6eebfb145be0c9839262a19a"


def require_weights(directory):
    files = (MODEL,) if sys.platform == "linux" else ("config.json", "weights.safetensors")
    if not all((directory / name).is_file() for name in files):
        raise ValueError("missing local model")


@lru_cache(maxsize=1)
def _cuda_model(directory):
    import torch
    import whisper

    if not torch.cuda.is_available():
        raise RuntimeError("whisper_cuda_unavailable")
    # Pin the official checkpoint. Do not fetch anything during a call.
    # The worker exits after one recording, releasing its GPU memory.
    # Read once across the Windows mount. Only deserialize the bytes
    # we verified, even if a different process replaces the file.
    blob = (directory / MODEL).read_bytes()
    if hashlib.sha256(blob).hexdigest() != SHA256:
        raise ValueError("whisper_checksum")
    with io.BytesIO(blob) as source:
        checkpoint = torch.load(source, map_location="cpu", weights_only=True)
    del blob
    dims = whisper.ModelDimensions(**checkpoint["dims"])
    # Avoid a second randomly initialized multi-gigabyte copy on the CPU.
    # Alignment heads are real sparse tensors and are set below.
    with torch.device("cuda"):
        model = whisper.Whisper(dims).half()
    model.load_state_dict(checkpoint["model_state_dict"], assign=True)
    del checkpoint
    # Whisper normalizes activations in FP32, even under FP16 inference.
    for layer in model.modules():
        if isinstance(layer, torch.nn.LayerNorm):
            layer.float()
    # The official loader supplies this mask when a built-in model name
    # is used. It determines word timestamps for our isolated rechecks.
    model.set_alignment_heads(whisper._ALIGNMENT_HEADS["large-v3-turbo"])
    return model.eval().to("cuda")


def transcribe(samples, weights):
    options = dict(language="ru", temperature=0., word_timestamps=True,
                   condition_on_previous_text=False, verbose=None)
    if sys.platform == "linux":
        return _cuda_model(Path(weights)).transcribe(samples, **options)
    import mlx_whisper
    return mlx_whisper.transcribe(samples, path_or_hf_repo=str(weights), **options)
