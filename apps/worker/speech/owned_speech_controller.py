"""Run a local speech process inside a Windows kill-on-close job.

The nonce arrives over stdin, is never placed in the runner environment or argv,
 and binds the final empty-job receipt to the caller. EOF is cancellation.
"""
import ctypes
import json
import os
import subprocess
import sys
import threading
import time
from ctypes import wintypes

class BasicLimit(ctypes.Structure):
    _fields_ = [('process_time', ctypes.c_longlong), ('job_time', ctypes.c_longlong),
                ('flags', wintypes.DWORD), ('min_working', ctypes.c_size_t),
                ('max_working', ctypes.c_size_t), ('active_limit', wintypes.DWORD),
                ('affinity', ctypes.c_size_t), ('priority', wintypes.DWORD),
                ('scheduling', wintypes.DWORD)]

class IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_ulonglong) for name in ('read_ops', 'write_ops', 'other_ops', 'read_bytes', 'write_bytes', 'other_bytes')]

class ExtendedLimit(ctypes.Structure):
    _fields_ = [('basic', BasicLimit), ('io', IoCounters), ('process_memory', ctypes.c_size_t),
                ('job_memory', ctypes.c_size_t), ('peak_process_memory', ctypes.c_size_t),
                ('peak_job_memory', ctypes.c_size_t)]

class Accounting(ctypes.Structure):
    _fields_ = [(name, ctypes.c_longlong) for name in ('user', 'kernel', 'period_user', 'period_kernel')] + [
        ('faults', wintypes.DWORD), ('total', wintypes.DWORD), ('active', wintypes.DWORD), ('terminated', wintypes.DWORD)]

def bootstrap(argv):
    if not argv or sys.stdin.buffer.read(1) != b'G':
        return 126
    try:
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, close_fds=True)
        return child.wait()
    except Exception:
        return 125

def main(argv):
    if os.name != 'nt' or not argv:
        raise RuntimeError('Windows and a runner are required')
    # Read exactly through the newline. Buffered readline could prefetch a
    # cancellation byte, making the separate watchdog miss it forever.
    nonce_bytes = bytearray()
    while len(nonce_bytes) <= 64:
        piece = os.read(sys.stdin.fileno(), 1)
        if not piece:
            raise RuntimeError('Controller handshake closed')
        if piece == b'\n':
            break
        nonce_bytes.extend(piece)
    nonce = nonce_bytes.decode('ascii')
    if len(nonce) != 64 or any(c not in '0123456789abcdef' for c in nonce):
        raise RuntimeError('Invalid controller nonce')
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.SetInformationJobObject.restype = wintypes.BOOL
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.AssignProcessToJobObject.restype = wintypes.BOOL
    kernel.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p]
    kernel.QueryInformationJobObject.restype = wintypes.BOOL
    kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel.TerminateJobObject.restype = wintypes.BOOL
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = ExtendedLimit()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
        raise ctypes.WinError(ctypes.get_last_error())
    cancel = threading.Event()
    def watch_stdin():
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            cancel.set()
    threading.Thread(target=watch_stdin, daemon=True).start()
    child_env = os.environ.copy()
    child_env['PYTHONUTF8'] = '1'
    child = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-X', 'utf8', '-X', 'pycache_prefix=NUL', __file__, '--bootstrap', *argv], stdin=subprocess.PIPE, close_fds=True, env=child_env)
    if not kernel.AssignProcessToJobObject(job, int(child._handle)):
        error = ctypes.get_last_error()
        child.stdin.close()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.terminate()
            child.wait(timeout=2)
        raise ctypes.WinError(error)
    outcome = 'completed'
    if not cancel.is_set():
        child.stdin.write(b'G')
        child.stdin.flush()
    child.stdin.close()
    exited_at = None
    terminated = False
    while True:
        if cancel.is_set() and not terminated:
            if not kernel.TerminateJobObject(job, 130):
                raise ctypes.WinError(ctypes.get_last_error())
            outcome, terminated = 'cancelled', True
        info = Accounting()
        if not kernel.QueryInformationJobObject(job, 1, ctypes.byref(info), ctypes.sizeof(info), None):
            raise ctypes.WinError(ctypes.get_last_error())
        if info.active == 0:
            break
        if child.poll() is not None and not terminated:
            if exited_at is None:
                exited_at = time.monotonic()
            if time.monotonic() - exited_at >= .25:
                if not kernel.TerminateJobObject(job, 124):
                    raise ctypes.WinError(ctypes.get_last_error())
                outcome, terminated = 'orphaned', True
        time.sleep(.025)
    code = child.wait()
    if outcome == 'completed' and code != 0:
        outcome = 'failed'
    receipt = {'nonce': nonce, 'controllerPid': os.getpid(), 'verifiedEmpty': True,
               'outcome': outcome, 'workerExitCode': code}
    print('\nJOY_SPEECH_JOB_RESULT ' + json.dumps(receipt, separators=(',', ':')), flush=True)
    return 0

if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['--bootstrap']:
            sys.exit(bootstrap(sys.argv[2:]))
        sys.exit(main(sys.argv[1:]))
    except Exception as error:
        print('Speech job controller failed: ' + type(error).__name__, file=sys.stderr, flush=True)
        sys.exit(125)
