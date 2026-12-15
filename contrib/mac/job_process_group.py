"""Run a fleet engine and its inherited stdio MCP servers in a dedicated group."""
import ctypes
import errno
import os
import signal
import subprocess
import sys
import time

CANCEL_GRACE = 10
EXIT_GRACE = 0.25


def wait_for_exit(pid):
    """Observe exit without releasing the PID that anchors the group."""
    if hasattr(os, 'waitid'):
        os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
        return
    # Apple's system Python 3.9 lacks the wrapper for Darwin's waitid.
    waitid = ctypes.CDLL(None, use_errno=True).waitid
    waitid.argtypes = (ctypes.c_int, ctypes.c_uint, ctypes.c_void_p, ctypes.c_int)
    waitid.restype = ctypes.c_int
    info = ctypes.create_string_buffer(256)
    while waitid(os.P_PID, pid, info, os.WEXITED | os.WNOWAIT) == -1:
        error = ctypes.get_errno()
        if error != errno.EINTR:
            raise OSError(error, os.strerror(error))


def run(command):
    child = None
    interrupted = None
    exited = False

    def send(sig):
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # Darwin can return EPERM for a group containing only zombies.
            # While the leader is alive, an unexpected denial remains an error.
            if not exited:
                raise

    def cancel(sig, _frame):
        nonlocal interrupted
        if interrupted is None or (sig == signal.SIGUSR1 and interrupted != sig):
            interrupted = sig
            if child is not None:
                stop()

    def stop():
        if interrupted == signal.SIGUSR1:
            send(signal.SIGKILL)
        else:
            send(signal.SIGTERM)
            signal.setitimer(signal.ITIMER_REAL, CANCEL_GRACE)

    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    signal.signal(signal.SIGUSR1, cancel)  # local wall-time supervisor's hard stop
    signal.signal(signal.SIGALRM, lambda _sig, _frame: send(signal.SIGKILL))
    try:
        child = subprocess.Popen(command, start_new_session=True)
    except OSError:
        print('HELD: could not start job process group', file=sys.stderr)
        return 126
    try:
        if interrupted is not None:
            stop()
        wait_for_exit(child.pid)
        exited = True
        signal.setitimer(signal.ITIMER_REAL, 0)
        if interrupted != signal.SIGUSR1:
            send(signal.SIGTERM)
            time.sleep(EXIT_GRACE)
    finally:
        # The unreaped leader still reserves its PID, even if every member has
        # exited. A new job or app cannot acquire this process group ID.
        signal.setitimer(signal.ITIMER_REAL, 0)
        send(signal.SIGKILL)
        code = child.wait()
    if interrupted is not None:
        return 128 + interrupted
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    sys.exit(run(sys.argv[1:]))
