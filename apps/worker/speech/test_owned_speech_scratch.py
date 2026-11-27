"""Benign scratch-boundary checks. Windows fixtures are retained for inspection."""
import ctypes
import json
import os
import pathlib
import queue
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

from owned_speech_scratch import WindowsScratchIdentity, plan_windows_cleanup, windows_child_name

GUARD = pathlib.Path(__file__).with_name('owned_speech_scratch.py')
NONCE = 'c' * 64


def receipt_line(process, prefix):
    result = queue.Queue()
    def read():
        result.put(process.stdout.readline())
    threading.Thread(target=read, daemon=True).start()
    text = result.get(timeout=10).decode().strip()
    if not text.startswith(prefix):
        raise AssertionError('Expected guard receipt: ' + prefix)
    value = json.loads(text[len(prefix):])
    if value['nonce'] != NONCE or value['guardPid'] != process.pid:
        raise AssertionError('Guard receipt identity differs')
    return value


def close_process(process):
    if process.poll() is None:
        process.stdin.close()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()  # Only this test's directly created child.
            process.wait(timeout=3)
    for stream in (process.stdin, process.stdout, process.stderr):
        stream.close()


class ScratchTests(unittest.TestCase):
    def begin(self):
        # Retain each small synthetic fixture. In particular, test teardown
        # never recursively removes a dynamic Windows path.
        parent = pathlib.Path(tempfile.mkdtemp(prefix='joy-scratch-check-'))
        sentinel = parent / 'foreign.txt'
        sentinel.write_text('outside-scratch-sentinel', encoding='utf8')
        process = subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', str(GUARD), str(parent)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(close_process, process)
        process.stdin.write((NONCE + '\n').encode())
        process.stdin.flush()
        ready = receipt_line(process, 'JOY_SPEECH_SCRATCH_READY ')
        root = pathlib.Path(ready['path'])
        self.assertEqual(root.parent, parent)
        self.assertRegex(root.name, r'^\.joy-speech-[a-f0-9]{32}$')
        if os.name == 'posix':
            self.assertEqual(root.stat().st_mode & 0o777, 0o700)
        return process, parent, root, sentinel

    def clean(self, process, root, sentinel):
        process.stdin.write(b'cleanup\n')
        process.stdin.flush()
        receipt_line(process, 'JOY_SPEECH_SCRATCH_CLEAN ')
        self.assertEqual(process.wait(timeout=10), 0)
        self.assertFalse(root.exists())
        self.assertEqual(sentinel.read_text(encoding='utf8'), 'outside-scratch-sentinel')

    def test_empty_owned_directory_cleans(self):
        process, _, root, sentinel = self.begin()
        self.clean(process, root, sentinel)

    def test_nested_owned_files_clean_and_sibling_survives(self):
        process, _, root, sentinel = self.begin()
        (root / 'nested').mkdir()
        (root / 'nested' / 'deeper').mkdir()
        (root / 'nested' / 'deeper' / 'private.txt').write_text('synthetic', encoding='utf8')
        (root / 'private.txt').write_text('synthetic-root', encoding='utf8')
        if os.name == 'posix':
            (root / 'redirect').symlink_to(sentinel)
        self.clean(process, root, sentinel)

    def test_eof_preserves_private_work(self):
        process, _, root, sentinel = self.begin()
        (root / 'private.txt').write_text('preserve', encoding='utf8')
        process.stdin.close()
        self.assertEqual(process.wait(timeout=10), 0)
        self.assertEqual((root / 'private.txt').read_text(encoding='utf8'), 'preserve')
        self.assertEqual(sentinel.read_text(encoding='utf8'), 'outside-scratch-sentinel')
        self.assertNotIn(b'JOY_SPEECH_SCRATCH_CLEAN', process.stdout.read())
        if os.name == 'nt':
            # The guard has exited: these refusals require its duplicates held
            # by this parent process, not the guard's now-closed local handles.
            with self.assertRaises(OSError):
                root.rename(root.with_name(root.name + '-moved'))
            with self.assertRaises(OSError):
                root.parent.rename(root.parent.with_name(root.parent.name + '-moved'))

    @unittest.skipUnless(os.name == 'nt', 'Windows sharing check')
    def test_held_root_cannot_be_renamed(self):
        process, _, root, sentinel = self.begin()
        with self.assertRaises(OSError):
            root.rename(root.with_name(root.name + '-moved'))
        self.clean(process, root, sentinel)

    @unittest.skipUnless(os.name == 'nt', 'Windows sharing check')
    def test_locked_child_fails_before_deleting_any_file(self):
        from ctypes import wintypes
        process, _, root, sentinel = self.begin()
        free_file = root / 'first.txt'
        locked_file = root / 'locked.txt'
        free_file.write_text('preserve-first', encoding='utf8')
        locked_file.write_text('preserve-locked', encoding='utf8')
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
            ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle.restype = wintypes.BOOL
        handle = kernel.CreateFileW(str(locked_file), 0x80000000, 0x1, None, 3, 0, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            process.stdin.write(b'cleanup\n')
            process.stdin.flush()
            self.assertEqual(process.wait(timeout=10), 125)
            self.assertNotIn(b'JOY_SPEECH_SCRATCH_CLEAN', process.stdout.read())
            self.assertEqual(free_file.read_text(encoding='utf8'), 'preserve-first')
            self.assertEqual(locked_file.read_text(encoding='utf8'), 'preserve-locked')
            self.assertEqual(sentinel.read_text(encoding='utf8'), 'outside-scratch-sentinel')
        finally:
            kernel.CloseHandle(handle)

    @unittest.skipUnless(os.name == 'nt', 'Windows read-only preservation check')
    def test_readonly_child_fails_before_deleting_any_file(self):
        process, _, root, sentinel = self.begin()
        free_file = root / 'first.txt'
        readonly_file = root / 'readonly.txt'
        free_file.write_text('preserve-first', encoding='utf8')
        readonly_file.write_text('preserve-readonly', encoding='utf8')
        readonly_file.chmod(stat.S_IREAD)
        try:
            process.stdin.write(b'cleanup\n')
            process.stdin.flush()
            self.assertEqual(process.wait(timeout=10), 125)
            self.assertNotIn(b'JOY_SPEECH_SCRATCH_CLEAN', process.stdout.read())
            self.assertEqual(free_file.read_text(encoding='utf8'), 'preserve-first')
            self.assertEqual(readonly_file.read_text(encoding='utf8'), 'preserve-readonly')
            self.assertEqual(sentinel.read_text(encoding='utf8'), 'outside-scratch-sentinel')
        finally:
            readonly_file.chmod(stat.S_IREAD | stat.S_IWRITE)

    @unittest.skipUnless(os.name == 'nt', 'Windows pending-delete check')
    def test_pending_root_deletion_emits_no_clean_and_keeps_ancestor_pins(self):
        from ctypes import wintypes
        process, parent, root, sentinel = self.begin()
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
            ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle.restype = wintypes.BOOL
        class FileStandardInfo(ctypes.Structure):
            _fields_ = [('allocation_size', ctypes.c_int64), ('end_of_file', ctypes.c_int64),
                        ('links', wintypes.DWORD), ('delete_pending', ctypes.c_ubyte),
                        ('directory', ctypes.c_ubyte)]
        kernel.GetFileInformationByHandleEx.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                       ctypes.c_void_p, wintypes.DWORD]
        kernel.GetFileInformationByHandleEx.restype = wintypes.BOOL
        # A compatible reader permits disposition but delays actual removal.
        handle = kernel.CreateFileW(str(root), 0x80, 0x1 | 0x2 | 0x4,
                                    None, 3, 0x02000000 | 0x00200000, None)
        if handle == ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            process.stdin.write(b'cleanup\n')
            process.stdin.flush()
            self.assertEqual(process.wait(timeout=10), 125)
            self.assertNotIn(b'JOY_SPEECH_SCRATCH_CLEAN', process.stdout.read())
            self.assertEqual(sentinel.read_text(encoding='utf8'), 'outside-scratch-sentinel')
            state = FileStandardInfo()
            if not kernel.GetFileInformationByHandleEx(
                    handle, 1, ctypes.byref(state), ctypes.sizeof(state)):
                raise ctypes.WinError(ctypes.get_last_error())
            self.assertTrue(state.delete_pending)
            self.assertTrue(state.directory)
            if not kernel.CloseHandle(handle):
                raise ctypes.WinError(ctypes.get_last_error())
            handle = None
            # The extra root handle has closed; only the Worker's duplicate can
            # now account for the retained parent-directory rename pin.
            with self.assertRaises(OSError):
                parent.rename(parent.with_name(parent.name + '-moved'))
        finally:
            if handle:
                kernel.CloseHandle(handle)

    @unittest.skipUnless(os.name == 'nt', 'Windows atomic creation check')
    def test_existing_directory_collision_is_preserved_without_ready(self):
        parent = pathlib.Path(tempfile.mkdtemp(prefix='joy-scratch-collision-check-'))
        root = parent / ('.joy-speech-' + 'a' * 32)
        root.mkdir()
        sentinel = root / 'existing.txt'
        sentinel.write_text('preserve-existing', encoding='utf8')
        setup = ('import runpy,secrets,sys; '
                 "secrets.token_hex=lambda size:'a'*32; "
                 'sys.argv=sys.argv[1:]; '
                 "runpy.run_path(sys.argv[0],run_name='__main__')")
        process = subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', '-c', setup, str(GUARD), str(parent)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(close_process, process)
        output, _ = process.communicate((NONCE + '\n').encode(), timeout=10)
        self.assertEqual(process.returncode, 125)
        self.assertNotIn(b'JOY_SPEECH_SCRATCH_READY', output)
        self.assertNotIn(b'JOY_SPEECH_SCRATCH_CLEAN', output)
        self.assertEqual(sentinel.read_text(encoding='utf8'), 'preserve-existing')

    @unittest.skipUnless(os.name == 'posix', 'POSIX mode check')
    def test_rejects_untrusted_parent_before_ready(self):
        parent = pathlib.Path(tempfile.mkdtemp(prefix='joy-scratch-mode-check-'))
        os.chmod(parent, 0o777)
        try:
            process = subprocess.Popen(
                [sys.executable, '-I', '-S', '-B', str(GUARD), str(parent)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.addCleanup(close_process, process)
            output, _ = process.communicate((NONCE + '\n').encode(), timeout=10)
            self.assertEqual(process.returncode, 125)
            self.assertNotIn(b'READY', output)
        finally:
            os.chmod(parent, 0o700)


class HandlePlanTests(unittest.TestCase):
    """Refusal/ordering policy checks, not evidence of Windows race behavior."""
    def backend(self):
        identities = {
            'root': WindowsScratchIdentity(1, 100, True, False, 1),
            'dir': WindowsScratchIdentity(1, 101, True, False, 1),
            'file': WindowsScratchIdentity(1, 102, False, False, 1),
        }
        records = {'root': [('nested', 101, True)], 'dir': [('private.txt', 102, False)]}
        targets = {('root', 'nested'): 'dir', ('dir', 'private.txt'): 'file'}
        closed = []
        def run(**kwargs):
            return plan_windows_cleanup('root', identities['root'], identities.__getitem__,
                lambda handle: iter(records.get(handle, [])),
                lambda handle, name: targets[(handle, name)], closed.append, **kwargs)
        return identities, records, targets, closed, run

    def test_plan_pins_children_and_orders_descendants_first(self):
        identities, _, _, closed, run = self.backend()
        self.assertEqual(run(), [('file', identities['file']), ('dir', identities['dir'])])
        self.assertEqual(closed, [])

    def test_changed_identity_closes_handles_and_refuses_plan(self):
        identities, _, _, closed, run = self.backend()
        identities['file'] = identities['file']._replace(file_id=999)
        with self.assertRaisesRegex(RuntimeError, 'parent record'):
            run()
        self.assertEqual(closed, ['file', 'dir'])

    def test_reparse_multiple_links_or_readonly_refuses_plan(self):
        for update in ({'reparse': True}, {'links': 2}, {'readonly': True}):
            with self.subTest(update=update):
                identities, _, _, closed, run = self.backend()
                identities['file'] = identities['file']._replace(**update)
                with self.assertRaises(RuntimeError):
                    run()
                self.assertEqual(closed, ['file', 'dir'])

    def test_locked_entry_refuses_and_closes_previous_handles(self):
        identities, records, _, closed, _ = self.backend()
        def open_child(handle, name):
            if handle == 'dir':
                raise PermissionError('synthetic sharing failure')
            return 'dir'
        with self.assertRaises(PermissionError):
            plan_windows_cleanup('root', identities['root'], identities.__getitem__,
                lambda handle: iter(records.get(handle, [])), open_child, closed.append)
        self.assertEqual(closed, ['dir'])

    def test_entry_and_nesting_bounds_refuse_plan(self):
        for limits in ({'max_entries': 1}, {'max_depth': 0}):
            with self.subTest(limits=limits):
                _, _, _, closed, run = self.backend()
                with self.assertRaises(RuntimeError):
                    run(**limits)
                self.assertEqual(closed, ['dir'])

    def test_only_literal_single_names_are_accepted(self):
        for name in ('', '.', '..', '../outside', 'nested\\outside', 'file:stream', 'bad\x00name'):
            with self.subTest(name=name):
                with self.assertRaises(RuntimeError):
                    windows_child_name(name)
        self.assertEqual(windows_child_name('private.txt'), 'private.txt')


if __name__ == '__main__':
    unittest.main()
