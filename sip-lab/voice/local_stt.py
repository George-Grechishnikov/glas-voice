"""One offline Whisper instance per call. stdin is length-prefixed PCM, never a path."""
import contextlib
import json
import os
from pathlib import Path
import runpy
import sys

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
platform = Path(__file__).resolve().parents[2] / "platform"
with contextlib.redirect_stdout(sys.stderr):
    # Reuse the post-call rejection rules for unsupported words and uncertain numbers.
    checks = runpy.run_path(str(platform / "scripts/recover.py"))
    import mlx.core as mx
    from mlx_whisper.audio import log_mel_spectrogram, N_FRAMES, N_SAMPLES, pad_or_trim
    from mlx_whisper.decoding import DecodingOptions
    from mlx_whisper.load_models import load_model
    from mlx_whisper.timing import add_word_timestamps, dtw
    from mlx_whisper.tokenizer import get_tokenizer
    import numpy as np
    from scipy.signal import resample_poly

rate = 8000


class Alignment:
    """Whisper normally encodes the same mel twice for word timing. Reuse this turn only."""
    def __init__(self, model, features):
        self.alignment_heads = model.alignment_heads
        self.decoder = model.decoder
        self.features = features

    def forward_with_cross_qk(self, mel, tokens):
        logits, _, attention = self.decoder(tokens, self.features[None, :])
        return logits, attention


def recognize(data, model, tokenizer):
    if len(data) < 2 * rate * .3:
        return ""
    pcm = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.
    active = checks["speech_frames"](pcm)
    if active.sum() < 10 or active.mean() < .15:
        return ""
    samples = resample_poly(pcm, 2, 1).astype(np.float32)
    mel = log_mel_spectrogram(samples, n_mels=model.dims.n_mels, padding=N_SAMPLES)
    frames = mel.shape[-2] - N_FRAMES
    mel = pad_or_trim(mel[:frames], N_FRAMES, axis=-2).astype(mx.float16)
    result = model.decode(mel, DecodingOptions(language="ru", temperature=0.))
    if not result.text or len(result.tokens) >= model.dims.n_text_ctx // 2:
        return ""
    duration = len(pcm) / rate
    seg = dict(text=result.text, tokens=result.tokens, seek=0, start=0, end=duration,
               no_speech_prob=result.no_speech_prob, avg_logprob=result.avg_logprob,
               compression_ratio=result.compression_ratio)
    add_word_timestamps(segments=[seg], model=Alignment(model, result.audio_features),
                        tokenizer=tokenizer, mel=mel, num_frames=frames, last_speech_timestamp=0.)
    return checks["proposal"]([seg], duration, active) or ""


def main():
    directory = (platform / ".runtime/whisper-turbo").resolve(strict=True)
    if not all((directory / f).is_file() for f in ("config.json", "weights.safetensors")):
        raise RuntimeError("local_model_missing")
    with contextlib.redirect_stdout(sys.stderr):
        model = load_model(str(directory), dtype=mx.float16)
        tokenizer = get_tokenizer(model.is_multilingual, num_languages=model.num_languages,
                                  language="ru", task="transcribe")
        # Compile the encoder and word-alignment kernels without decoding any speech.
        mx.eval(model.embed_audio(mx.zeros((1, N_FRAMES, model.dims.n_mels), dtype=mx.float16)))
        dtw(np.zeros((2, 2), dtype=np.float32))
    print(json.dumps({"ready": True}), flush=True)
    stream = sys.stdin.buffer
    while header := stream.read(4):
        size = int.from_bytes(header, "little")
        if len(header) != 4 or size % 2 or not 0 < size <= rate * 2 * 30:
            return
        data = stream.read(size)
        if len(data) != size:
            return
        try:
            with contextlib.redirect_stdout(sys.stderr):
                result = recognize(data, model, tokenizer)
        except Exception:
            result = ""
        print(json.dumps({"text": result}, ensure_ascii=False), flush=True)
        del data, result


if __name__ == "__main__":
    main()
