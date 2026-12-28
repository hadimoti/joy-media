"""Real Linux process-boundary tests; no models, network, or user projects."""
import json
import importlib.util
import os
import signal
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

CONTROLLER = Path(__file__).with_name('owned_speech_linux.py')
NONCE = 'b' * 64


def launch(script, ignore_sigchld=False):
    child = subprocess.Popen([sys.executable, '-I', '-S', '-B', str(CONTROLLER), sys.executable, '-c', script],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             preexec_fn=(lambda: signal.signal(signal.SIGCHLD, signal.SIG_IGN)) if ignore_sigchld else None)
    child.stdin.write((NONCE + '\n').encode())
    child.stdin.flush()
    return child


def receipt(child):
    # Keep stdin open until the controller completes; EOF itself means cancel.
    code = child.wait(timeout=8)
    stdout = child.stdout.read().decode()
    stderr = child.stderr.read().decode()
    assert code == 0, stderr
    lines = [line for line in stdout.splitlines() if line.startswith('JOY_SPEECH_JOB_RESULT ')]
    assert len(lines) == 1, stdout
    result = json.loads(lines[0].split(' ', 1)[1])
    assert result['nonce'] == NONCE and result['controllerPid'] == child.pid and result['verifiedEmpty'] is True
    child.stdin.close()
    child.stdout.close()
    child.stderr.close()
    return result


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux only')
class OwnedSpeechTests(unittest.TestCase):
    def setUp(self):
        self._children = []

    def tearDown(self):
        for child in self._children:
            if child.poll() is None:
                try:
                    child.kill()
                except OSError:
                    pass
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            for pipe in (child.stdin, child.stdout, child.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass

    def _launch(self, script, ignore_sigchld=False):
        child = launch(script, ignore_sigchld=ignore_sigchld)
        self._children.append(child)
        return child

    def test_refuses_unrelated_pid_and_wrong_proc_view(self):
        spec = importlib.util.spec_from_file_location('owned_speech_linux', CONTROLLER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with self.assertRaises(ChildProcessError):
            module.terminate_child(os.getpid())
        with tempfile.TemporaryDirectory(prefix='joy-speech-proc-view-') as root:
            invalid = Path(root) / 'self'
            invalid.symlink_to('999999999')
            with self.assertRaises(RuntimeError):
                module.validate_proc_view(str(invalid))

    def test_normal_completion(self):
        child = self._launch('pass')
        self.assertEqual(receipt(child)['outcome'], 'completed')

    def test_resets_inherited_auto_reap_disposition(self):
        child = self._launch('pass', ignore_sigchld=True)
        self.assertEqual(receipt(child)['outcome'], 'completed')

    def test_cancel_reaps_descendant_that_left_the_process_group(self):
        with tempfile.TemporaryDirectory(prefix='joy-speech-owned-linux-') as root:
            started = str(Path(root) / 'started')
            late = str(Path(root) / 'late')
            grandchild = 'import pathlib,time;pathlib.Path(%r).write_text("ready");time.sleep(2);pathlib.Path(%r).write_text("alive")' % (started, late)
            program = 'import subprocess,sys,time; subprocess.Popen([sys.executable,"-c",%r],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);time.sleep(30)' % grandchild
            child = self._launch(program)
            deadline = time.monotonic() + 5
            while not Path(started).exists() and time.monotonic() < deadline:
                time.sleep(.025)
            self.assertTrue(Path(started).exists())
            child.stdin.write(b'cancel\n')
            child.stdin.flush()
            self.assertEqual(receipt(child)['outcome'], 'cancelled')
            time.sleep(2.1)
            self.assertFalse(Path(late).exists())

    def test_orphan_is_reaped_before_receipt(self):
        with tempfile.TemporaryDirectory(prefix='joy-speech-owned-linux-') as root:
            started = str(Path(root) / 'started')
            grandchild = 'import pathlib,time;pathlib.Path(%r).write_text("ready");time.sleep(30)' % started
            program = 'import pathlib,subprocess,sys,time; subprocess.Popen([sys.executable,"-c",%r],start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);\nwhile not pathlib.Path(%r).exists(): time.sleep(.025)' % (grandchild, started)
            child = self._launch(program)
            self.assertEqual(receipt(child)['outcome'], 'orphaned')


if __name__ == '__main__':
    unittest.main()
