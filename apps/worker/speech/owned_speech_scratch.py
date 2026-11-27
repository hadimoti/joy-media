"""Private scratch guard for local speech. EOF preserves; only explicit cleanup deletes."""
import ctypes
import json
import inspect
import os
from pathlib import Path
import secrets
import shutil
import stat
import sys


def nonce_from_stdin():
    data = bytearray()
    while len(data) <= 64:
        part = os.read(sys.stdin.fileno(), 1)
        if not part:
            raise RuntimeError('Missing nonce')
        if part == b'\n':
            break
        data.extend(part)
    value = data.decode('ascii')
    if len(value) != 64 or any(c not in '0123456789abcdef' for c in value):
        raise RuntimeError('Invalid nonce')
    return value


def posix_parent(path):
    if not os.path.isabs(path) or os.path.realpath(path) != os.path.normpath(path):
        raise RuntimeError('Scratch parent is not an ordinary absolute path')
    uid = os.geteuid()
    current = os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parts = [part for part in path.split('/') if part]
        for part in parts:
            parent = os.fstat(current)
            if parent.st_uid not in (0, uid) or ((parent.st_mode & 0o022) and not (parent.st_mode & stat.S_ISVTX)):
                raise RuntimeError('Scratch ancestry permits untrusted replacement')
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
            child = os.fstat(next_fd)
            if child.st_uid not in (0, uid):
                os.close(next_fd)
                raise RuntimeError('Untrusted scratch owner')
            os.close(current)
            current = next_fd
        parent = os.fstat(current)
        if parent.st_uid not in (0, uid) or ((parent.st_mode & 0o022) and not (parent.st_mode & stat.S_ISVTX)):
            raise RuntimeError('Scratch parent permits untrusted replacement')
        return current
    except BaseException:
        os.close(current)
        raise


def posix_guard(parent, nonce):
    if 'dir_fd' not in inspect.signature(shutil.rmtree).parameters or not getattr(shutil.rmtree, 'avoids_symlink_attacks', False):
        raise RuntimeError('Safe descriptor-relative cleanup is unavailable')
    parent_fd = posix_parent(parent)
    name = '.joy-speech-' + secrets.token_hex(16)
    root_fd = None
    try:
        os.mkdir(name, 0o700, dir_fd=parent_fd)
        root_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
        info = os.fstat(root_fd)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise RuntimeError('Scratch ownership or mode differs')
        path = os.path.join(parent, name)
        print('JOY_SPEECH_SCRATCH_READY ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid(), 'path': path}, separators=(',', ':')), flush=True)
        command = sys.stdin.buffer.readline(32)
        if command != b'cleanup\n':
            return 0
        current = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
            raise RuntimeError('Scratch identity changed')
        shutil.rmtree(name, dir_fd=parent_fd)
        print('JOY_SPEECH_SCRATCH_CLEAN ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid()}, separators=(',', ':')), flush=True)
        return 0
    finally:
        if root_fd is not None:
            os.close(root_fd)
        os.close(parent_fd)



def windows_guard(parent, nonce):
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CreateDirectoryW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p]
    kernel.CreateDirectoryW.restype = wintypes.BOOL
    kernel.GetFinalPathNameByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    kernel.GetFinalPathNameByHandleW.restype = wintypes.DWORD
    kernel.SetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.SetFileInformationByHandle.restype = wintypes.BOOL
    kernel.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
    kernel.GetDriveTypeW.restype = wintypes.UINT
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.DuplicateHandle.argtypes = [wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.DuplicateHandle.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.OpenProcessToken.restype = wintypes.BOOL
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    advapi.GetTokenInformation.restype = wintypes.BOOL
    advapi.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
    advapi.ConvertSidToStringSidW.restype = wintypes.BOOL
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
    advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
    advapi.GetSecurityInfo.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    advapi.GetSecurityInfo.restype = wintypes.DWORD
    advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR), ctypes.c_void_p]
    advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW.restype = wintypes.BOOL

    class SecurityAttributes(ctypes.Structure):
        _fields_ = [('length', wintypes.DWORD), ('descriptor', ctypes.c_void_p), ('inherit', wintypes.BOOL)]
    class FileInfo(ctypes.Structure):
        _fields_ = [(name, wintypes.DWORD) for name in ('attributes','creation_low','creation_high','access_low','access_high','write_low','write_high','volume','size_high','size_low','links','index_high','index_low')]
    kernel.GetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.POINTER(FileInfo)]
    kernel.GetFileInformationByHandle.restype = wintypes.BOOL

    def fail():
        raise ctypes.WinError(ctypes.get_last_error())
    def close(handle):
        if handle:
            kernel.CloseHandle(handle)
    def sid_text():
        token = wintypes.HANDLE()
        if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x0008, ctypes.byref(token)):
            fail()
        try:
            needed = wintypes.DWORD()
            advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(needed))
            if needed.value == 0:
                fail()
            data = ctypes.create_string_buffer(needed.value)
            if not advapi.GetTokenInformation(token, 1, data, needed, ctypes.byref(needed)):
                fail()
            sid = ctypes.cast(data, ctypes.POINTER(ctypes.c_void_p))[0]
            value = wintypes.LPWSTR()
            if not advapi.ConvertSidToStringSidW(sid, ctypes.byref(value)):
                fail()
            try:
                return value.value
            finally:
                kernel.LocalFree(value)
        finally:
            close(token)
    def hold(path, delete=False):
        # Omit FILE_SHARE_DELETE: neither this directory nor its ancestors can
        # be renamed or replaced while the handle is retained.
        access = 0x80 | 0x20000 | (0x10000 if delete else 0)
        handle = kernel.CreateFileW(path, access, 0x1 | 0x2, None, 3, 0x02000000 | 0x00200000, None)
        if handle == ctypes.c_void_p(-1).value:
            fail()
        try:
            info = FileInfo()
            if not kernel.GetFileInformationByHandle(handle, ctypes.byref(info)):
                fail()
            if not (info.attributes & 0x10) or (info.attributes & 0x400):
                raise RuntimeError('Scratch path is not an ordinary directory')
            output = ctypes.create_unicode_buffer(32768)
            length = kernel.GetFinalPathNameByHandleW(handle, output, len(output), 0)
            if not length or length >= len(output):
                fail()
            actual = output.value
            if actual.startswith('\\\\?\\'):
                actual = actual[4:]
            if os.path.normcase(actual) != os.path.normcase(os.path.abspath(path)):
                raise RuntimeError('Held directory path differs')
            return handle
        except BaseException:
            close(handle)
            raise
    def private_acl(handle, expected):
        descriptor = ctypes.c_void_p()
        status = advapi.GetSecurityInfo(handle, 1, 0x1 | 0x4, None, None, None, None, ctypes.byref(descriptor))
        if status:
            raise OSError(status, 'Cannot read scratch security descriptor')
        try:
            value = wintypes.LPWSTR()
            if not advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, 1, 0x1 | 0x4, ctypes.byref(value), None):
                fail()
            try:
                if value.value != expected:
                    raise RuntimeError('Scratch ACL or owner differs')
            finally:
                kernel.LocalFree(value)
        finally:
            kernel.LocalFree(descriptor)
    def remove_children(root):
        for entry in os.scandir(root):
            info = entry.stat(follow_symlinks=False)
            if getattr(info, 'st_file_attributes', 0) & 0x400:
                if info.st_file_attributes & 0x10:
                    os.rmdir(entry.path)
                else:
                    os.unlink(entry.path)
            elif stat.S_ISDIR(info.st_mode):
                remove_children(entry.path)
                os.rmdir(entry.path)
            else:
                os.unlink(entry.path)

    parent = os.path.abspath(parent)
    drive = os.path.splitdrive(parent)[0]
    if not drive or kernel.GetDriveTypeW(drive + '\\') != 3:
        raise RuntimeError('Scratch parent must be on a fixed drive')
    sid = sid_text()
    expected = 'O:' + sid + 'D:P(A;OICI;FA;;;' + sid + ')(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
    descriptor = ctypes.c_void_p()
    if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(expected, 1, ctypes.byref(descriptor), None):
        fail()
    handles = []
    remote_handles = []
    parent_process = kernel.OpenProcess(0x40, False, os.getppid())
    if not parent_process:
        kernel.LocalFree(descriptor)
        fail()
    root_handle = None
    ready_sent = False
    def duplicate_to_parent(handle):
        remote = wintypes.HANDLE()
        if not kernel.DuplicateHandle(kernel.GetCurrentProcess(), handle, parent_process, ctypes.byref(remote), 0, False, 2):
            fail()
        return remote
    def close_remote(remote):
        duplicate = wintypes.HANDLE()
        if not kernel.DuplicateHandle(parent_process, remote, kernel.GetCurrentProcess(), ctypes.byref(duplicate), 0, False, 3):
            fail()
        close(duplicate)
    try:
        ancestors = list(Path(parent).parents)[::-1] + [Path(parent)]
        for ancestor in ancestors:
            handles.append(hold(str(ancestor)))
        root = os.path.join(parent, '.joy-speech-' + secrets.token_hex(16))
        attrs = SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)
        if not kernel.CreateDirectoryW(root, ctypes.byref(attrs)):
            fail()
        root_handle = hold(root, True)
        private_acl(root_handle, expected)
        # The Worker retains these handles if the guard unexpectedly exits.
        for handle in [*handles, root_handle]:
            remote_handles.append(duplicate_to_parent(handle))
        ready_sent = True
        print('JOY_SPEECH_SCRATCH_READY ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid(), 'path': root}, separators=(',', ':')), flush=True)
        command = sys.stdin.buffer.readline(32)
        if command != b'cleanup\n':
            return 0
        remove_children(root)
        delete = wintypes.BOOL(True)
        if not kernel.SetFileInformationByHandle(root_handle, 4, ctypes.byref(delete), ctypes.sizeof(delete)):
            fail()
        for remote in remote_handles:
            close_remote(remote)
        remote_handles.clear()
        close(root_handle)
        root_handle = None
        if os.path.lexists(root):
            raise RuntimeError('Scratch removal could not be verified')
        print('JOY_SPEECH_SCRATCH_CLEAN ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid()}, separators=(',', ':')), flush=True)
        return 0
    finally:
        # Once READY is sent, a failure preserves the Worker-owned duplicate
        # handles until process exit, preventing a guard crash from opening a race.
        if not ready_sent:
            for remote in remote_handles:
                try:
                    close_remote(remote)
                except OSError:
                    pass
        close(root_handle)
        for handle in reversed(handles):
            close(handle)
        close(parent_process)
        kernel.LocalFree(descriptor)

def main():
    if len(sys.argv) != 2:
        raise RuntimeError('Scratch parent required')
    nonce = nonce_from_stdin()
    if os.name == 'posix':
        return posix_guard(sys.argv[1], nonce)
    if os.name == 'nt':
        return windows_guard(sys.argv[1], nonce)
    raise RuntimeError('Unsupported scratch platform')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print('Speech scratch guard failed: ' + type(error).__name__, file=sys.stderr, flush=True)
        sys.exit(125)
