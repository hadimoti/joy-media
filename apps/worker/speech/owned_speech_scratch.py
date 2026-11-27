"""Private scratch guard for local speech. EOF preserves; only explicit cleanup deletes."""
import ctypes
import json
import inspect
import os
import secrets
import shutil
import stat
import sys
from typing import NamedTuple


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



class WindowsScratchIdentity(NamedTuple):
    volume: int
    file_id: int
    directory: bool
    reparse: bool
    links: int
    readonly: bool = False


def windows_child_name(name):
    """Accept exactly one directory-entry name, never a path or stream."""
    if (not isinstance(name, str) or not name or name in ('.', '..')
            or any(character in name for character in ('\\', '/', ':', '\x00'))):
        raise RuntimeError('Invalid scratch entry name')
    return name


def plan_windows_cleanup(root, expected_root, read_info, list_entries, open_child,
                         close_handle, max_entries=4096, max_depth=32):
    """Pin and validate a bounded tree before permitting any deletion.

    The backend enumerates directory handles and opens one name relative to its
    held parent. No pathname lookup, traversal or removal is allowed here.
    Returned handles are in child-before-parent order, excluding the root.
    Refusal during planning preserves all entries. A later I/O failure during
    disposition can leave partial cleanup; it must never produce CLEAN.
    """
    opened = []
    ordered = []

    def validate(actual, expected):
        if (actual != expected or actual.reparse or actual.links != 1 or actual.readonly):
            raise RuntimeError('Scratch entry identity or type changed')

    def visit(handle, expected, depth):
        validate(read_info(handle), expected)
        if not expected.directory:
            return
        if depth > max_depth:
            raise RuntimeError('Scratch nesting exceeds cleanup bound')
        seen = set()
        for name, file_id, is_directory in list_entries(handle):
            windows_child_name(name)
            if name in seen or len(opened) >= max_entries:
                raise RuntimeError('Scratch entries exceed cleanup bound')
            seen.add(name)
            child = open_child(handle, name)
            opened.append(child)
            child_info = read_info(child)
            if (child_info.volume != expected.volume or child_info.file_id != file_id
                    or child_info.directory != is_directory):
                raise RuntimeError('Scratch entry differs from its parent record')
            visit(child, child_info, depth + 1)
            ordered.append((child, child_info))
        validate(read_info(handle), expected)

    try:
        if not expected_root.directory:
            raise RuntimeError('Scratch root is not a directory')
        visit(root, expected_root, 0)
        return ordered
    except BaseException:
        for handle in reversed(opened):
            close_handle(handle)
        raise


def windows_guard(parent, nonce):
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi = ctypes.WinDLL('advapi32', use_last_error=True)
    ntdll = ctypes.WinDLL('ntdll', use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.GetFinalPathNameByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    kernel.GetFinalPathNameByHandleW.restype = wintypes.DWORD
    kernel.SetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.SetFileInformationByHandle.restype = wintypes.BOOL
    kernel.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
    kernel.GetDriveTypeW.restype = wintypes.UINT
    kernel.GetVolumeInformationByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR,
        wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD),
        ctypes.POINTER(wintypes.DWORD), wintypes.LPWSTR, wintypes.DWORD]
    kernel.GetVolumeInformationByHandleW.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.DuplicateHandle.argtypes = [wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.DuplicateHandle.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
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

    class FileInfo(ctypes.Structure):
        _fields_ = [(name, wintypes.DWORD) for name in ('attributes','creation_low','creation_high','access_low','access_high','write_low','write_high','volume','size_high','size_low','links','index_high','index_low')]
    kernel.GetFileInformationByHandle.argtypes = [wintypes.HANDLE, ctypes.POINTER(FileInfo)]
    kernel.GetFileInformationByHandle.restype = wintypes.BOOL
    kernel.GetFileInformationByHandleEx.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.GetFileInformationByHandleEx.restype = wintypes.BOOL

    class UnicodeString(ctypes.Structure):
        _fields_ = [('length', ctypes.c_uint16), ('maximum_length', ctypes.c_uint16), ('buffer', ctypes.c_void_p)]
    class ObjectAttributes(ctypes.Structure):
        _fields_ = [('length', wintypes.ULONG), ('root', wintypes.HANDLE), ('name', ctypes.POINTER(UnicodeString)),
                    ('attributes', wintypes.ULONG), ('descriptor', ctypes.c_void_p), ('quality', ctypes.c_void_p)]
    class IoStatusValue(ctypes.Union):
        _fields_ = [('status', ctypes.c_int32), ('pointer', ctypes.c_void_p)]
    class IoStatusBlock(ctypes.Structure):
        _fields_ = [('value', IoStatusValue), ('information', ctypes.c_size_t)]
    class FileDispositionInfo(ctypes.Structure):
        # FILE_DISPOSITION_INFO contains BOOLEAN (one byte), not Win32 BOOL.
        _fields_ = [('delete_file', ctypes.c_ubyte)]
    class FileIdBothDirectoryInfo(ctypes.Structure):
        _fields_ = [('next_offset', ctypes.c_uint32), ('index', ctypes.c_uint32),
                    ('created', ctypes.c_int64), ('accessed', ctypes.c_int64), ('written', ctypes.c_int64),
                    ('changed', ctypes.c_int64), ('size', ctypes.c_int64), ('allocated', ctypes.c_int64),
                    ('attributes', ctypes.c_uint32), ('name_length', ctypes.c_uint32), ('ea_size', ctypes.c_uint32),
                    ('short_length', ctypes.c_byte), ('short_name', ctypes.c_uint16 * 12),
                    ('file_id', ctypes.c_int64), ('name', ctypes.c_uint16 * 1)]

    ntdll.NtCreateFile.argtypes = [ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD,
        ctypes.POINTER(ObjectAttributes), ctypes.POINTER(IoStatusBlock), ctypes.c_void_p,
        wintypes.ULONG, wintypes.ULONG, wintypes.ULONG, wintypes.ULONG, ctypes.c_void_p, wintypes.ULONG]
    ntdll.NtCreateFile.restype = ctypes.c_int32
    ntdll.RtlNtStatusToDosError.argtypes = [ctypes.c_int32]
    ntdll.RtlNtStatusToDosError.restype = wintypes.ULONG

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
    def info(handle):
        value = FileInfo()
        if not kernel.GetFileInformationByHandle(handle, ctypes.byref(value)):
            fail()
        return WindowsScratchIdentity(value.volume, (value.index_high << 32) | value.index_low,
                                      bool(value.attributes & 0x10), bool(value.attributes & 0x400),
                                      value.links, bool(value.attributes & 0x1))
    def require_directory(handle):
        value = info(handle)
        if not value.directory or value.reparse:
            raise RuntimeError('Scratch ancestry is not an ordinary directory')
        return value
    def verify_path(handle, expected_path):
        # Read the name of the held object; this never opens or traverses a path.
        output = ctypes.create_unicode_buffer(32768)
        length = kernel.GetFinalPathNameByHandleW(handle, output, len(output), 0)
        if not length or length >= len(output):
            fail()
        actual = output.value
        if actual.startswith('\\\\?\\'):
            actual = actual[4:]
        if os.path.normcase(actual) != os.path.normcase(os.path.abspath(expected_path)):
            raise RuntimeError('Held directory path differs')
    def hold_volume_root(path):
        # Only the fixed-volume root is opened by pathname. Descendants use
        # NtCreateFile.RootDirectory and one literal name. Retained handles omit
        # FILE_SHARE_DELETE, denying rename/replacement until they are closed.
        access = 0x80 | 0x20000 | 0x100000 | 0x1
        handle = kernel.CreateFileW(path, access, 0x1 | 0x2, None, 3, 0x02000000 | 0x00200000, None)
        if handle == ctypes.c_void_p(-1).value:
            fail()
        try:
            require_directory(handle)
            # The enumeration and identity APIs use 64-bit file IDs. Their
            # uniqueness is supported on NTFS, not on every fixed-drive FS.
            filesystem = ctypes.create_unicode_buffer(261)
            if not kernel.GetVolumeInformationByHandleW(
                    handle, None, 0, None, None, None, filesystem, len(filesystem)):
                fail()
            if filesystem.value.upper() != 'NTFS':
                raise RuntimeError('Scratch cleanup requires an NTFS volume')
            verify_path(handle, path)
            return handle
        except BaseException:
            close(handle)
            raise
    def open_relative(parent_handle, name, delete=False, create_descriptor=None, missing_ok=False):
        windows_child_name(name)
        encoded = name.encode('utf-16-le', errors='strict')
        if len(encoded) > 65532:
            raise RuntimeError('Scratch entry name exceeds Windows bound')
        buffer = ctypes.create_string_buffer(encoded + b'\x00\x00')
        unicode_name = UnicodeString(len(encoded), len(encoded) + 2, ctypes.cast(buffer, ctypes.c_void_p))
        creating = create_descriptor is not None
        # OBJECT_ATTRIBUTES documents OBJ_DONT_REPARSE for object creation;
        # NtCreateFile is the user-mode equivalent of its ZwCreateFile consumer.
        # Creation is FILE_CREATE only: collisions/reparses fail, with no retry
        # that drops protection or adopts an existing directory.
        attributes = ObjectAttributes(ctypes.sizeof(ObjectAttributes), parent_handle,
                                      ctypes.pointer(unicode_name), 0x1000 if creating else 0,
                                      create_descriptor, None)
        status_block = IoStatusBlock()
        handle = wintypes.HANDLE()
        access = 0x80 | 0x20000 | 0x100000 | 0x1 | (0x10000 if delete else 0)
        # Keep creation separate from existing-entry lookup: FILE_DIRECTORY_FILE
        # permits FILE_SYNCHRONOUS_IO_NONALERT, not FILE_OPEN_REPARSE_POINT.
        # Existing entries use the latter on one final component, without the
        # DIRECTORY_FILE option, and are inspected through the returned handle.
        options = (0x1 | 0x20) if creating else (0x00200000 | 0x20)
        status = ntdll.NtCreateFile(ctypes.byref(handle), access, ctypes.byref(attributes),
            ctypes.byref(status_block), None, 0, 0x1 | 0x2,
            2 if creating else 1, options, None, 0)
        if status != 0:
            close(handle)
            if missing_ok and (status & 0xffffffff) == 0xc0000034:
                return None
            raise ctypes.WinError(ntdll.RtlNtStatusToDosError(status))
        if not handle:
            raise RuntimeError('Windows returned no scratch handle')
        if creating and status_block.information != 2:
            close(handle)
            raise RuntimeError('Scratch creation did not create a new directory')
        return handle
    def entries(handle):
        # FILE_ID_BOTH_DIR_INFO is a bounded, offset-linked directory-handle
        # result. Validate lengths before decoding; never pass a returned path
        # to a filesystem function. File IDs bind opens to their parent record.
        buffer = ctypes.create_string_buffer(65536)
        restart = True
        count = 0
        header_size = ctypes.sizeof(FileIdBothDirectoryInfo)
        name_offset = FileIdBothDirectoryInfo.name.offset
        while True:
            if not kernel.GetFileInformationByHandleEx(handle, 11 if restart else 10, buffer, len(buffer)):
                if ctypes.get_last_error() == 18:  # ERROR_NO_MORE_FILES
                    return
                fail()
            restart = False
            offset = 0
            while True:
                if offset + header_size > len(buffer):
                    raise RuntimeError('Invalid scratch directory record')
                record = FileIdBothDirectoryInfo.from_buffer_copy(buffer, offset)
                end = offset + name_offset + record.name_length
                if record.name_length == 0 or record.name_length % 2 or end > len(buffer):
                    raise RuntimeError('Invalid scratch directory name length')
                if record.next_offset and (record.next_offset < name_offset + record.name_length
                                            or offset + record.next_offset + header_size > len(buffer)):
                    raise RuntimeError('Invalid scratch directory record offset')
                name = buffer.raw[offset + name_offset:end].decode('utf-16-le', errors='strict')
                count += 1
                if count > 4098:
                    raise RuntimeError('Scratch directory exceeds cleanup bound')
                if name not in ('.', '..'):
                    windows_child_name(name)
                    if record.attributes & 0x400:
                        raise RuntimeError('Scratch contains a reparse entry')
                    yield name, record.file_id & 0xffffffffffffffff, bool(record.attributes & 0x10)
                if not record.next_offset:
                    break
                offset += record.next_offset
    def mark_deleted(handle, expected):
        if (info(handle) != expected or expected.reparse or expected.links != 1
                or expected.readonly):
            raise RuntimeError('Scratch identity changed before disposition')
        disposition = FileDispositionInfo(1)
        if not kernel.SetFileInformationByHandle(handle, 4, ctypes.byref(disposition), ctypes.sizeof(disposition)):
            fail()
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
    if not os.path.isabs(parent) or os.path.normpath(parent) != parent:
        raise RuntimeError('Scratch parent is not an ordinary absolute path')
    drive = os.path.splitdrive(parent)[0]
    if len(drive) != 2 or drive[1] != ':' or kernel.GetDriveTypeW(drive + '\\') != 3:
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
    cleanup_handles = []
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
        ancestor_path = drive + '\\'
        handles.append(hold_volume_root(ancestor_path))
        volume = info(handles[0]).volume
        for part in parent[len(ancestor_path):].split('\\'):
            if not part:
                continue
            handles.append(open_relative(handles[-1], part))
            ancestor_path = os.path.join(ancestor_path, part)
            if require_directory(handles[-1]).volume != volume:
                raise RuntimeError('Scratch ancestry crossed a volume boundary')
            verify_path(handles[-1], ancestor_path)
        parent_handle = handles[-1]
        root_name = '.joy-speech-' + secrets.token_hex(16)
        root = os.path.join(parent, root_name)
        root_handle = open_relative(parent_handle, root_name, delete=True, create_descriptor=descriptor)
        root_identity = require_directory(root_handle)
        if root_identity.volume != volume or root_identity.links != 1 or root_identity.readonly:
            raise RuntimeError('Scratch root identity differs')
        verify_path(root_handle, root)
        private_acl(root_handle, expected)
        # The Worker retains these handles if the guard unexpectedly exits.
        for handle in [*handles, root_handle]:
            remote_handles.append(duplicate_to_parent(handle))
        ready_sent = True
        print('JOY_SPEECH_SCRATCH_READY ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid(), 'path': root}, separators=(',', ':')), flush=True)
        command = sys.stdin.buffer.readline(32)
        if command != b'cleanup\n':
            return 0
        cleanup_handles = plan_windows_cleanup(
            root_handle, root_identity, info, entries,
            lambda parent_handle, name: open_relative(parent_handle, name, delete=True), close)
        # Planning refuses known read-only/locked entries before any deletion.
        # Later I/O failures may still leave partial cleanup, with no CLEAN.
        for index, (handle, identity) in enumerate(cleanup_handles):
            mark_deleted(handle, identity)
            close(handle)
            cleanup_handles[index] = (None, identity)
        mark_deleted(root_handle, root_identity)
        # Only the root duplicate must close to complete deletion. Keep the
        # Worker's ancestor pins until the handle-relative absence check passes.
        close_remote(remote_handles.pop())
        close(root_handle)
        root_handle = None
        remaining = open_relative(parent_handle, root_name, missing_ok=True)
        if remaining is not None:
            close(remaining)
            raise RuntimeError('Scratch removal could not be verified')
        for remote in remote_handles:
            close_remote(remote)
        remote_handles.clear()
        print('JOY_SPEECH_SCRATCH_CLEAN ' + json.dumps({'nonce': nonce, 'guardPid': os.getpid()}, separators=(',', ':')), flush=True)
        return 0
    finally:
        # After READY, failures before verified removal preserve Worker-owned
        # ancestor pins until its exit. The root pin closes for final deletion.
        if not ready_sent:
            for remote in remote_handles:
                try:
                    close_remote(remote)
                except OSError:
                    pass
        for handle, unused_identity in reversed(cleanup_handles):
            close(handle)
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
