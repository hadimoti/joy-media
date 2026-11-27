"""Linux local-speech supervisor with a subreaper and pidfd-bound termination.

The parent sends an unpredictable nonce over stdin. A receipt is emitted only
when waitpid reports no remaining descendants; missing receipts are unverified.
"""
import ctypes
import errno
import json
import os
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace


def bootstrap(argv):
    if not argv or os.read(sys.stdin.fileno(), 1) != b'G':
        return 126
    try:
        os.execvpe(argv[0], argv, os.environ)
    except OSError:
        return 125


def children():
    with open('/proc/self/task/%d/children' % os.getpid(), 'r', encoding='ascii') as data:
        return [int(value) for value in data.read().split()]


def validate_proc_view(path='/proc/self'):
    if os.readlink(path) != str(os.getpid()):
        raise RuntimeError('Procfs PID namespace differs')


def terminate_child(pid):
    # Only a waitable direct child can reserve this PID. Verify ownership in
    # our own PID namespace before opening any process handle. No other thread
    # calls waitpid, so its number cannot be reused before pidfd_open.
    observed = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
    if observed is not None and observed.si_pid != pid:
        raise RuntimeError('Unexpected child identity')
    try:
        fd = os.pidfd_open(pid, 0)
    except ProcessLookupError:
        return
    try:
        try:
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        except ProcessLookupError:
            pass
    finally:
        os.close(fd)


def main(argv):
    if sys.platform != 'linux' or not argv or not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        raise RuntimeError('Linux pidfd support and a runner are required')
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
    # An inherited SIG_IGN disposition would auto-reap children and permit PID
    # reuse before pidfd_open; force the ordinary waitable child semantics.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    validate_proc_view()
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
    libc.prctl.restype = ctypes.c_int
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), 'Cannot become child subreaper')
    cancel = threading.Event()
    def watch_stdin():
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            cancel.set()
    threading.Thread(target=watch_stdin, daemon=True).start()
    child = subprocess.Popen([sys.executable, '-I', '-S', '-B', __file__, '--bootstrap', *argv], stdin=subprocess.PIPE, close_fds=True)
    if not cancel.is_set():
        child.stdin.write(b'G')
        child.stdin.flush()
    child.stdin.close()
    root_status = None
    outcome = None
    deadline = None
    while True:
        if root_status is None:
            observed = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if observed is not None:
                root_status = observed
        if cancel.is_set() and outcome is None:
            outcome, deadline = 'cancelled', time.monotonic() + 4
        if root_status is not None and outcome is None:
            extra = [pid for pid in children() if pid != child.pid]
            if extra:
                outcome, deadline = 'orphaned', time.monotonic() + 4
            else:
                outcome = 'completed' if root_status.si_code == os.CLD_EXITED and root_status.si_status == 0 else 'failed'
        if outcome is not None:
            if outcome in ('cancelled', 'orphaned'):
                for pid in children():
                    terminate_child(pid)
            no_children = False
            while True:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    no_children = True
                    break
                if pid == 0:
                    break
                if pid == child.pid and root_status is None:
                    code = os.waitstatus_to_exitcode(status)
                    root_status = SimpleNamespace(si_code=os.CLD_EXITED if code >= 0 else os.CLD_KILLED,
                                                  si_status=code if code >= 0 else -code)
            if no_children:
                break
            # If another descendant appeared during normal completion, clean it
            # and classify it as orphaned instead of reporting success.
            if outcome in ('completed', 'failed'):
                outcome, deadline = 'orphaned', time.monotonic() + 4
            if deadline is not None and time.monotonic() >= deadline:
                raise RuntimeError('Descendants did not terminate')
        time.sleep(.025)
    # The root may have been killed during cancellation, in which case no exit
    # status was observed. Only completed/failed results depend on that status.
    code = 0 if outcome == 'completed' else (root_status.si_status if root_status is not None else 130)
    if outcome == 'failed' and code == 0:
        code = 1
    print('\nJOY_SPEECH_JOB_RESULT ' + json.dumps({'nonce': nonce, 'controllerPid': os.getpid(),
          'verifiedEmpty': True, 'outcome': outcome, 'workerExitCode': code}, separators=(',', ':')), flush=True)
    return 0


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['--bootstrap']:
            sys.exit(bootstrap(sys.argv[2:]))
        sys.exit(main(sys.argv[1:]))
    except Exception as error:
        print('Speech job controller failed: ' + type(error).__name__, file=sys.stderr, flush=True)
        sys.exit(125)
