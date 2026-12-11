"""Decoder regression tests: all process and filesystem operations are mocked."""

import io
import struct
import unittest
import wave
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, mock_open, patch

from apps.worker.speech import transcribe as runner


def wav_bytes(samples=b"", extra_chunk=False):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(runner.SAMPLE_RATE)
        output.writeframes(samples)
    data = buffer.getvalue()
    if extra_chunk:
        chunk = b"JUNK" + struct.pack("<I", 8) + b"12345678"
        data = data[:4] + struct.pack("<I", len(data) - 8 + len(chunk)) + data[8:12] + chunk + data[12:]
    return data


class DecodeWindowMemoryTests(unittest.TestCase):
    def decode(self):
        return runner.decode_window_wav("ffmpeg", Path("source"), 0, 31, Path("chunk.wav"))

    def test_nonzero_exit_rejects_partial_output_and_uses_xerror(self):
        with patch.object(runner.subprocess, "run", return_value=SimpleNamespace(returncode=1, stderr=b"private")) as run, \
             patch.object(runner.wave, "open") as wav_open:
            with self.assertRaisesRegex(RuntimeError, "exit 1"):
                self.decode()
        self.assertIn("-xerror", run.call_args.args[0])
        wav_open.assert_not_called()

    def test_empty_wav_with_extra_header_is_eof(self):
        data = wav_bytes(extra_chunk=True)
        self.assertGreater(len(data), 44)
        real_open = wave.open
        with patch.object(runner.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
             patch.object(runner.wave, "open", side_effect=lambda *_: real_open(io.BytesIO(data), "rb")):
            self.assertFalse(self.decode())

    def test_valid_partial_window_and_truncated_output(self):
        data = wav_bytes(b"\x01\x00\x02\x00")
        real_open = wave.open
        with patch.object(runner.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
             patch.object(runner.wave, "open", side_effect=lambda *_: real_open(io.BytesIO(data), "rb")):
            self.assertTrue(self.decode())
        with patch.object(runner.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
             patch.object(runner.wave, "open", side_effect=lambda *_: real_open(io.BytesIO(data[:-2]), "rb")):
            with self.assertRaisesRegex(ValueError, "Truncated"):
                self.decode()

    def test_missing_or_malformed_output_is_failure(self):
        with patch.object(runner.subprocess, "run", return_value=SimpleNamespace(returncode=0)):
            for error in (FileNotFoundError(), wave.Error("bad wav"), EOFError()):
                with self.subTest(error=type(error).__name__), patch.object(runner.wave, "open", side_effect=error):
                    with self.assertRaisesRegex(RuntimeError, "Invalid FFmpeg audio output"):
                        self.decode()


class TranscribeDecodeMemoryTests(unittest.TestCase):
    def run_job(self, decode_effect):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(Path, "mkdir"))
        stack.enter_context(patch.object(Path, "is_file", return_value=False))
        stack.enter_context(patch.object(Path, "unlink"))
        replace = stack.enter_context(patch.object(Path, "replace"))
        stack.enter_context(patch.object(runner.tempfile, "mkdtemp", return_value="virtual-temp"))
        stack.enter_context(patch.object(runner.shutil, "rmtree"))
        stack.enter_context(patch.object(runner, "validate_request", return_value=("en", "model", Path("model"), Path("source"), "ffmpeg", None)))
        stack.enter_context(patch.object(runner, "probe_duration_s", return_value=None))
        decode = stack.enter_context(patch.object(runner, "decode_window_wav", side_effect=decode_effect))
        model = MagicMock()
        model.transcribe.return_value = ([{"words": [{"word": "hello", "start": 0, "end": 1}]}], None)
        stack.enter_context(patch.object(runner, "WhisperModel", return_value=model))
        progress = stack.enter_context(patch.object(runner, "emit_progress"))
        output = stack.enter_context(patch("builtins.open", mock_open()))
        return decode, model, progress, output, replace

    def test_decoder_failure_after_a_window_does_not_publish(self):
        decode, model, progress, output, replace = self.run_job([True, RuntimeError("decode failed")])
        with self.assertRaisesRegex(RuntimeError, "decode failed"):
            runner.transcribe({}, Path("virtual-output"))
        self.assertEqual(decode.call_count, 2)
        model.transcribe.assert_called_once()
        output.assert_not_called()
        replace.assert_not_called()
        self.assertNotIn(unittest.mock.call(100.0), progress.call_args_list)

    def test_valid_final_partial_window_then_eof_is_published(self):
        decode, model, progress, output, replace = self.run_job([True, True, False])
        runner.transcribe({}, Path("virtual-output"))
        self.assertEqual([call.kwargs["start_s"] for call in decode.call_args_list], [0, 30, 60])
        self.assertEqual(model.transcribe.call_count, 2)
        output.assert_called_once()
        replace.assert_called_once()
        progress.assert_any_call(100.0)

    def test_cancellation_propagates_without_publication(self):
        _, _, progress, output, replace = self.run_job([KeyboardInterrupt()])
        with self.assertRaises(KeyboardInterrupt):
            runner.transcribe({}, Path("virtual-output"))
        output.assert_not_called()
        replace.assert_not_called()
        self.assertNotIn(unittest.mock.call(100.0), progress.call_args_list)


if __name__ == "__main__":
    unittest.main()
