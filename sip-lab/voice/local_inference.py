"""Low-latency OmniVoice using only the installed VoiceStudio snapshot and runtime."""
import json
import numpy as np


class Cancelled(Exception):
    pass


def mlx_synth(snapshot, profile, prompt, estimator, text_tokenizer, check):
    import mlx.core as mx
    import mlx.nn as nn
    from mlx_audio.tts.models.omnivoice.omnivoice import Model, OmniVoiceConfig
    from mlx_audio.codec.models.higgs_audio.higgs_audio import HiggsAudioTokenizer

    # Repack the linear projections once. No quantization or changes to
    # seeds, reference conditioning, frame counts, or diffusion settings.
    def pack(*layers):
        return mx.concatenate([layer.weight for layer in layers], axis=0)

    def fuse(block):
        a, m = block.self_attn, block.mlp
        qkv = pack(a.q_proj, a.k_proj, a.v_proj)
        gate_up = pack(m.gate_proj, m.up_proj)
        q_width = a.n_heads * a.head_dim
        kv_width = a.n_kv_heads * a.head_dim
        out, down = a.o_proj, m.down_proj
        pre, post = block.input_layernorm, block.post_attention_layernorm
        qn, kn, rope, scale = a.q_norm, a.k_norm, a.rope, a.scale
        heads, kv_heads, dim = a.n_heads, a.n_kv_heads, a.head_dim
        mx.eval(qkv, gate_up)

        def layer(x, target):
            b, n, _ = x.shape
            q, k, v = mx.split(pre(x) @ qkv.T, [q_width, q_width + kv_width], axis=-1)
            q = qn(q.reshape(b, n, heads, dim).transpose(0, 2, 1, 3))
            k = kn(k.reshape(b, n, kv_heads, dim).transpose(0, 2, 1, 3))
            v = v.reshape(b, n, kv_heads, dim).transpose(0, 2, 1, 3)

            # The two branches share matrix multiplications, never positions or
            # attention. Start RoPE at zero independently on each side.
            def attend(section):
                return mx.fast.scaled_dot_product_attention(
                    rope(q[:, :, section]), rope(k[:, :, section]), v[:, :, section], scale=scale)

            h = mx.concatenate([attend(slice(None, -target)), attend(slice(-target, None))], axis=2)
            x = x + out(h.transpose(0, 2, 1, 3).reshape(b, n, -1))
            gate, up = mx.split(post(x) @ gate_up.T, 2, axis=-1)
            return x + down(nn.silu(gate) * up)
        return layer

    # The installed iterative_unmask calls the model twice per step. The
    # unconditional input equals the tail of the conditional input. Return
    # both projections from one graph, kept only until the second call.
    # This worker serves one request at a time. Reset on every exit.
    class LocalModel(Model):
        def __call__(self, input_ids, audio_mask, attention_mask=None):
            nonlocal other
            check()
            if not target:
                return super().__call__(input_ids, audio_mask, attention_mask)
            length = input_ids.shape[1]
            if attention_mask is not None or input_ids.shape[0] != 1:
                raise ValueError("Unexpected OmniVoice batch")
            if length == target and other is not None:
                result, other = other, None
                return result
            if length <= target or other is not None:
                raise ValueError("Unexpected OmniVoice pass order")
            h = self._prepare_embed_inputs(input_ids, audio_mask)
            h = mx.concatenate([h, h[:, -target:]], axis=1)
            for layer in layers:
                h = layer(h, target)
            h = self.backbone.norm(h[:, -2*target:, :])
            logits = (h @ head.T).reshape(1, 2*target, -1, self.config.audio_vocab_size)
            main, other = mx.split(logits, 2, axis=1)
            # generate() slices away the prefix. Skip its prediction heads.
            return mx.pad(main, [(0, 0), (length - target, 0), (0, 0), (0, 0)])

    other, target = None, 0
    config = OmniVoiceConfig.from_dict(json.loads((snapshot / "config.json").read_text()))
    model = LocalModel(config)
    weights = model.sanitize(dict(mx.load(str(snapshot / "model.safetensors"))))
    model.load_weights(list(weights.items()))
    del weights
    model.set_dtype(mx.float16)
    model.eval()
    mx.eval(model.parameters())
    # Keep the original forward available for static clips and as a
    # fallback if the installed MLX implementation changes.
    layers, head = [], None
    if profile["guidance"] > 0:
        try:
            layers = [fuse(block) for block in model.backbone.layers]
            head = pack(*model.audio_heads)
            mx.eval(head)
        except (AttributeError, RuntimeError, TypeError, ValueError):
            layers, head = [], None
    codec = HiggsAudioTokenizer.from_pretrained(str(snapshot))
    codec.eval()

    # Retain the selected voice prompt and its original pacing. Only shorten
    # conditioning when the local profile has a matching, aligned transcript.
    ref = mx.array(prompt.ref_audio_tokens.T.cpu().numpy().copy(), dtype=mx.int32)
    full_frames, full_text = ref.shape[0], prompt.ref_text
    fast = profile.get("fast", {})
    frames = round(fast.get("seconds", 0) * 25)
    ref_text = fast.get("transcript", "")
    if 75 <= frames < full_frames and ref_text and full_text.startswith(ref_text):
        ref = ref[:frames]
    else:
        ref_text = full_text
    mx.eval(ref)
    mx.set_cache_limit(512 * 1024 * 1024)

    def run(text, steps, n):
        check()
        mx.random.seed(profile["seed"])
        result = next(model.generate(
            text=text, language="ru", duration_s=(n - .01) / 25,
            ref_tokens=ref, ref_text=ref_text, tokenizer=codec, text_tokenizer=text_tokenizer,
            num_steps=steps, guidance_scale=profile["guidance"],
        ))
        check()
        return np.array(result.audio, dtype=np.float32).reshape(-1)
    def synthesize(text, steps):
        nonlocal target, other, layers, head
        # The same duration estimate is used for both execution paths.
        n = max(10, int(estimator.estimate_duration(text, full_text, full_frames)))
        if not layers or steps != 8:
            return run(text, steps, n)
        target = n
        try:
            audio = run(text, steps, n)
            if other is not None or not np.isfinite(audio).all() or np.abs(audio).max() <= .03:
                raise ValueError("Incomplete paired forward")
            return audio
        except (AttributeError, RuntimeError, TypeError, ValueError):
            layers, head = [], None
        finally:
            target, other = 0, None
        # Re-seed before retrying with the unmodified model.
        return run(text, steps, n)
    return synthesize
