import importlib.metadata
import importlib
from contextlib import nullcontext
import json
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from array import array
from pathlib import Path
from unittest.mock import patch

import synthesize_chatterbox as runner


def touch(path: Path, content: bytes = b"x"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


class FakeEnglish:
    sr = 24_000

    def generate(self, text, audio_prompt_path=None):
        self.reference = audio_prompt_path
        return array("f", [0.0, 0.25, -0.25])


class FakePersian:
    sr = 24_000

    def synthesize(self, text, reference, exaggeration, seed, auto_ezafe):
        self.args = (text, reference, exaggeration, seed, auto_ezafe)
        return array("f", [0.0, 0.3, -0.3])


class ChatterboxRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.model = self.root / "model"
        self.model.mkdir()
        self.reference = self.root / "reference.wav"
        self.reference.write_bytes(b"reference")
        self.output = self.root / "out"
        self.request = {
            "protocol": "joy.speech.v1", "type": "speech.synthesize",
            "language": "en-US", "modelId": "chatterbox-en",
            "modelPath": str(self.model), "text": "Hello there.",
        }

    def tearDown(self):
        self.temp.cleanup()

    def _english_files(self, legacy=False):
        names = ("ve.pt", "s3gen.pt", "t3.safetensors", "tokenizer.json") if legacy else (
            "conds.pt", "s3gen.safetensors", "t3_cfg.safetensors", "tokenizer.json", "ve.safetensors"
        )
        for name in names:
            touch(self.model / name)

    def _persian_files(self, base):
        touch(self.model / "t3_fa_expressive.safetensors")
        touch(self.model / "persian_tts_engine.py")
        touch(self.model / "grapheme_mtl_merged_expanded_v1.json")
        touch(base / "ve.safetensors")
        touch(base / "s3gen.safetensors")

    def _patch_version(self):
        return patch.object(importlib.metadata, "version", return_value="0.1.7")

    def test_english_accepts_real_layout_and_generates_pcm16_wav(self):
        self._english_files()
        engine = FakeEnglish()
        with self._patch_version(), patch.object(runner, "_load_engine", return_value=engine):
            runner.synthesize(self.request, self.output)
        with wave.open(str(self.output / "voice.wav"), "rb") as wav:
            self.assertEqual((wav.getframerate(), wav.getsampwidth(), wav.getnframes()), (24_000, 2, 3))
        self.assertEqual(engine.reference, None)
        self.assertEqual(json.loads((self.output / "timings.json").read_text()), {
            "durationUs": 125, "timingSource": "unavailable", "words": []
        })

    def test_english_accepts_legacy_names_as_alternates(self):
        self._english_files(legacy=True)
        with self._patch_version(), patch.object(runner, "_load_engine", return_value=FakeEnglish()):
            runner.synthesize(self.request, self.output)
        self.assertTrue((self.output / "voice.wav").is_file())

    def test_persian_loads_from_explicit_base_and_uses_fixed_defaults(self):
        base = self.root / "explicit-base"
        self._persian_files(base)
        self.request.update(language="fa-IR", modelId="chatterbox-fa", nonCommercial=True,
                            referencePath=str(self.reference), basePath=str(base), text="سلام دنیا")
        engine = FakePersian()
        with self._patch_version(), patch.object(runner, "_persian_package_overlay", return_value=nullcontext(self.root)), \
                patch.object(runner, "_load_persian_engine", return_value=engine):
            runner.synthesize(self.request, self.output)
        self.assertEqual(engine.args, ("سلام دنیا", str(self.reference), 0.45, 7, False))
        self.assertEqual(json.loads((self.output / "timings.json").read_text())["timingSource"], "unavailable")

    def test_persian_finds_sibling_english_base(self):
        base = self.root / "chatterbox-en"
        self._persian_files(base)
        self.request.update(language="fa-IR", modelId="chatterbox-fa", nonCommercial=True,
                            referencePath=str(self.reference))
        with self._patch_version(), patch.object(runner, "_persian_package_overlay", return_value=nullcontext(self.root)), \
                patch.object(runner, "_load_persian_engine", return_value=FakePersian()):
            runner.synthesize(self.request, self.output)

    def test_persian_patch_is_confined_to_private_copy_and_cleaned(self):
        package = self.root / "installed" / "chatterbox"
        files = [package / "__init__.py", package / "mtl_tts.py",
                 package / "models" / "__init__.py", package / "models" / "t3" / "__init__.py",
                 package / "models" / "t3" / "inference" / "__init__.py",
                 package / "models" / "t3" / "inference" / "alignment_stream_analyzer.py"]
        for path in files:
            touch(path, b"# original\n")
        before = {p: p.read_bytes() for p in files}
        with patch.object(sys, "path", [str(package.parent), *sys.path]):
            with runner._persian_package_overlay(self.model, self.root) as copied:
                runner._assert_persian_patch_targets(copied)
                for name in ("chatterbox.mtl_tts", "chatterbox.models.t3.inference.alignment_stream_analyzer"):
                    module = importlib.import_module(name)
                    Path(module.__file__).write_text("# patched\n")
                self.assertEqual({p: p.read_bytes() for p in files}, before)
            self.assertFalse(copied.exists())
            self.assertFalse(any(name == "chatterbox" or name.startswith("chatterbox.") for name in sys.modules))
            with self.assertRaisesRegex(ValueError, "generation failed"):
                with runner._persian_package_overlay(self.model, self.root) as failed_copy:
                    raise ValueError("generation failed")
            self.assertFalse(failed_copy.exists())
        self.assertEqual({p: p.read_bytes() for p in files}, before)

    def test_foreign_and_preloaded_patch_targets_fail_closed(self):
        package = self.root / "installed" / "chatterbox"
        for relative in ("__init__.py", "mtl_tts.py", "models/__init__.py", "models/t3/__init__.py",
                         "models/t3/inference/__init__.py", "models/t3/inference/alignment_stream_analyzer.py"):
            touch(package / relative, b"# original\n")
        with patch.object(sys, "path", [str(package.parent), *sys.path]):
            with runner._persian_package_overlay(self.model, self.root) as copied:
                module = importlib.import_module("chatterbox.mtl_tts")
                module.__file__ = str(package / "mtl_tts.py")
                with self.assertRaisesRegex(RuntimeError, "outside the private overlay"):
                    runner._assert_persian_patch_targets(copied)
                with self.assertRaisesRegex(RuntimeError, "imported before Persian isolation"):
                    with runner._persian_package_overlay(self.model, self.root):
                        pass
            self.assertFalse(copied.exists())

    def test_persian_requires_reference_tokenizer_and_base_files_without_noncommercial_lock(self):
        self._persian_files(self.root / "chatterbox-english")
        self.request.update(language="fa-IR", modelId="chatterbox-fa")
        with self._patch_version(), self.assertRaisesRegex(ValueError, "reference"):
            runner.synthesize(self.request, self.output)
        self.request["referencePath"] = str(self.reference)
        (self.model / "grapheme_mtl_merged_expanded_v1.json").unlink()
        with self._patch_version(), self.assertRaisesRegex(FileNotFoundError, "tokenizer"):
            runner.synthesize(self.request, self.output)
        (self.model / "tokenizer.json").write_text("{}")
        (self.root / "chatterbox-english" / "ve.safetensors").unlink()
        with self._patch_version(), self.assertRaisesRegex(FileNotFoundError, "base"):
            runner.synthesize(self.request, self.output)

    def test_language_mismatch_is_refused_before_loading(self):
        self.request["language"] = "fa-IR"
        with patch.object(runner, "_load_engine") as load, self.assertRaisesRegex(ValueError, "en-US"):
            runner.synthesize(self.request, self.output)
        load.assert_not_called()

    def test_local_preset_voice_resolves_reference_and_rejects_traversal(self):
        base = self.root / "chatterbox-english"
        self._persian_files(base)
        preset_ref = self.root / "presets" / "chatterbox-fa" / "hadi-persian" / "reference_24k.wav"
        touch(preset_ref, b"preset-wav")
        self.request.update(language="fa-IR", modelId="chatterbox-fa", voiceId="hadi-persian", text="سلام")
        engine = FakePersian()
        with self._patch_version(), patch.object(runner, "_persian_package_overlay", return_value=nullcontext(self.root)), \
                patch.object(runner, "_load_persian_engine", return_value=engine):
            runner.synthesize(self.request, self.output)
        self.assertEqual(engine.args[1], str(preset_ref))
        self.assertIsNone(runner._resolve_preset_reference(self.model, "chatterbox-fa", "../escape"))
        self.assertIsNone(runner._resolve_preset_reference(self.model, "chatterbox-fa", "hadi-persian\n"))
        self.assertIsNone(runner._resolve_preset_reference(self.model, "../chatterbox-fa", "hadi-persian"))

    def test_local_preset_rejects_symlinks_junctions_and_root_escape(self):
        outside = self.root / "outside"
        outside_wav = outside / "reference_24k.wav"
        touch(outside_wav, b"outside-secret")
        presets_model_dir = self.root / "presets" / "chatterbox-fa"
        presets_model_dir.mkdir(parents=True, exist_ok=True)

        # Real filesystem link (NTFS junction on Windows without admin rights; symlink on POSIX)
        linked_dir = presets_model_dir / "linked-preset"
        if sys.platform == "win32":
            completed = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(linked_dir), str(outside)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
        else:
            os.symlink(outside, linked_dir, target_is_directory=True)
        self.assertIsNone(runner._resolve_preset_reference(self.model, "chatterbox-fa", "linked-preset"))

        # Candidate file symlink and resolve-outside-presets_root escape both fail closed
        valid_dir = presets_model_dir / "hadi-persian"
        valid_wav = valid_dir / "reference_24k.wav"
        touch(valid_wav, b"preset-wav")
        self.assertEqual(
            runner._resolve_preset_reference(self.model, "chatterbox-fa", "hadi-persian"),
            valid_wav,
        )

        real_is_symlink = Path.is_symlink

        def fake_is_symlink(path_obj: Path) -> bool:
            if path_obj == valid_wav:
                return True
            return real_is_symlink(path_obj)

        with patch.object(Path, "is_symlink", fake_is_symlink):
            self.assertIsNone(runner._resolve_preset_reference(self.model, "chatterbox-fa", "hadi-persian"))

        real_resolve = Path.resolve

        def fake_resolve(path_obj: Path, strict: bool = False) -> Path:
            if path_obj == valid_wav:
                return real_resolve(outside_wav, strict=strict)
            return real_resolve(path_obj, strict=strict)

        with patch.object(Path, "resolve", fake_resolve):
            self.assertIsNone(runner._resolve_preset_reference(self.model, "chatterbox-fa", "hadi-persian"))


if __name__ == "__main__":
    unittest.main()
