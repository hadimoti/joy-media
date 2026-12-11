# JOY Local Speech runners

These runners use local Python environments and bring-your-own model folders.
Jobs do not install packages, download models, or call cloud services. Configure
absolute paths and restart the Worker after changing them.

The Windows desktop package includes only these JOY-authored entrypoint scripts:
`transcribe.py`, `synthesize_kokoro.py`, and `synthesize_chatterbox.py`, under
`speech/` beside `worker/`. It does not include Python, Python packages, ffmpeg,
or speech model weights. Install and configure those locally before the related
capability becomes available. `JOY_MEDIA_SPEECH_RUNNER_DIR` and the older
`JOY_MEDIA_SPEECH_SCRIPT_DIR` can point to a custom runner folder; the optional
Chatterbox script override remains supported.

## Python environments

Set `JOY_MEDIA_SPEECH_STT_PYTHON` and `JOY_MEDIA_SPEECH_TTS_PYTHON` to absolute
paths of the Python executables for the respective runners. TTS Python needs
`chatterbox-tts >= 0.1.7`, `safetensors`, `soundfile`, `numpy`, and a CUDA-enabled
`torch`. STT Python needs its existing faster-whisper and torch dependencies.
The Worker probes imports without loading model weights.

Other settings are `JOY_MEDIA_SPEECH_RUNNER_DIR` (defaults to this folder),
`JOY_MEDIA_SPEECH_FFMPEG`, `JOY_MEDIA_SPEECH_STT_MODEL_PATH`,
`JOY_MEDIA_SPEECH_KOKORO_MODEL_PATH`, `JOY_MEDIA_SPEECH_CHATTERBOX_EN_MODEL_PATH`,
`JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH`, and optionally
`JOY_MEDIA_SPEECH_SUPERVISOR_PYTHON`. This optional absolute local Python path
owns the protected scratch and child-process guards; it does not replace the
STT/TTS Python that runs model code. When unset, the existing STT/TTS interpreter
continues to own those guards. The older
`JOY_MEDIA_SPEECH_SCRIPT_DIR` remains a runner-directory alias. The optional
`JOY_MEDIA_SPEECH_CHATTERBOX_SCRIPT` overrides the Chatterbox runner for both
models.

The existing `transcribe.py` runner uses
`JOY_MEDIA_SPEECH_STT_MODEL_PATH` for `faster-whisper-large-v3-turbo`. The
`synthesize_kokoro.py` runner uses `JOY_MEDIA_SPEECH_KOKORO_MODEL_PATH` for
`kokoro-82m`; its local folder needs the Kokoro config, model weights, and voice
file.

## Chatterbox model folders

English `modelPath` points directly to the local English engine folder:

```text
chatterbox-english/
  conds.pt
  s3gen.safetensors
  t3_cfg.safetensors
  tokenizer.json
  ve.safetensors
```

Legacy local names are accepted where there is an equivalent: `ve.pt`,
`s3gen.pt`, and `t3.safetensors`, `t3.pt`, or `t3_mtl.safetensors`. No other
generic checkpoint naming is assumed. English loads with
`ChatterboxTTS.from_local(folder, device)` and accepts optional staged reference
audio.

Persian is optional and uses the author's local engine and tokenizer:

```text
chatterbox-persian/
  t3_fa_expressive.safetensors
  persian_tts_engine.py
  grapheme_mtl_merged_expanded_v1.json   # or tokenizer.json
  # English base files may also be here:
  ve.safetensors
  s3gen.safetensors
```

If the English base files are elsewhere, put them in a sibling directory named
`chatterbox-en` or `chatterbox-english`, or pass an explicit `basePath` in the
private request JSON. The runner searches `basePath` first, then sibling folders.
The Persian model is assembled locally from `VoiceEncoder`, `S3Gen`, the
multilingual `T3` checkpoint, and `MTLTokenizer`; no hub loader is used.

For offline Persian synthesis, prepopulate the Chatterbox environment's
`spacy_pkuseg` tokenizer cache before starting the Worker. Set `PKUSEG_HOME` to
the local directory containing `spacy_ontonotes.zip` and the extracted
`spacy_ontonotes/` directory with `features.msgpack` and `weights.npz`. Match
the archive SHA-256 pinned by the installed `spacy_pkuseg` version. With an
empty cache, that dependency can attempt a download and offline synthesis
will fail.

The Persian request requires a staged reference WAV and `nonCommercial: true`.
The Worker sets that flag only after personal non-commercial consent. Synthesis
uses exaggeration `0.45`, seed `7`, and `auto_ezafe` off. Output is mono PCM16
WAV at 24 kHz. `timings.json` reports `timingSource: "unavailable"` and empty
words; the Worker performs alignment afterward when local STT is available.

## Request, output, and privacy

The Worker invokes the runner without a shell:

```text
python synthesize_chatterbox.py --request <private request.json> --output-dir <private output dir>
```

The job-private `joy.speech.v1` request contains local paths only. Persian may
include `basePath`; it is not needed if the English base is beside the model.
The runner writes `voice.wav` and `timings.json`, then emits bounded JSON
progress lines. Logs never include request text or paths.

## Persian checkpoint provenance and product use

Historical attribution for Chatterbox Persian Expressive is Ramin Mahmoodi. The
status retains `historicalLicense: CC-BY-NC-4.0` and
`knownUsageRestriction: non-commercial-only` as historical and product-policy
metadata. Its byte-bound `checkpointLicense: MIT` is separate and applies only
to the exact checkpoint identified below.

The upstream MIT notice at revision
`db2ce3243b6e93af0b3e44bda1287cb530731a24` applies to the exact
`t3_fa_expressive.safetensors` checkpoint only when it is 2,143,989,752 bytes
and has SHA-256
`6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847`.
The explicit `speech status` command streams the selected checkpoint and reports
`MIT` only after both its digest and file identity remain unchanged through the
read. Missing, unconfigured, mismatched, changed, or unreadable files do not
receive that label. This check does not license or verify companion files,
tokenizers, English base weights, Python packages, or other model components;
their terms still need separate review. Retain the upstream MIT notice when
redistributing the matching checkpoint.

JOY Media's Persian speech feature remains consent-gated and personal
non-commercial under the existing product policy. The upstream checkpoint
license does not change those product-use gates. English Chatterbox, Kokoro,
and Whisper have separate licenses that must be reviewed independently.
