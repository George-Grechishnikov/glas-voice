"""Reuse one Whisper encoder result for word timing in the offline worker."""
from pathlib import Path


class _AlignmentReuse:
    def __init__(self, model, mx):
        self._model = model
        self._mx = mx
        self._last = None

    def __getattr__(self, name):
        return getattr(self._model, name)

    def decode(self, mel, *args, **kwargs):
        # A failed decode, a silent window or a temperature retry must
        # never leave the preceding window available for alignment.
        self._last = None
        result = self._model.decode(mel, *args, **kwargs)
        features = getattr(result, "audio_features", None)
        if mel.ndim == 2 and features is not None and features.ndim == 2:
            self._last = mel[None, :], features[None, :]
        return result

    def forward_with_cross_qk(self, mel, tokens):
        last, self._last = self._last, None
        if last is not None:
            source, features = last
            if (source.shape == mel.shape and source.dtype == mel.dtype
                    and self._mx.array_equal(source, mel).item()):
                logits, _, attention = self._model.decoder(tokens, features)
                return logits, attention
        return self._model.forward_with_cross_qk(mel, tokens)


def install(weights: Path) -> bool:
    """Wrap only the pinned local model in this isolated, serial process."""
    if not all((weights / f).is_file() for f in ("config.json", "weights.safetensors")):
        return False
    try:
        import mlx.core as mx
        from mlx_whisper import __version__
        from mlx_whisper.transcribe import ModelHolder
    except ImportError:
        return False
    # ModelHolder is private to mlx-whisper. Other releases keep their
    # original forward pass until their decoding contract is verified.
    if __version__ != "0.4.3" or not hasattr(mx, "array_equal"):
        return False
    model = ModelHolder.get_model(str(weights.resolve(strict=True)), mx.float16)
    if not isinstance(model, _AlignmentReuse):
        ModelHolder.model = _AlignmentReuse(model, mx)
    return True
