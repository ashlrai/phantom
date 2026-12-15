#!/usr/bin/python3
# phantom.desktop-update-interlock.v1
"""Bound the entire host launcher, including preparation, for local lanes.

The child retains the existing launcher and its sandbox checks. No provider call,
credential access, worktree mutation or publishing happens in this supervisor.
"""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

WALL_CAP_S = 2400


def supervise(command, marker, cap=WALL_CAP_S):
    """Kill the launcher process group at its deadline, while its leader is running."""
    started = time.monotonic()
    child = subprocess.Popen(command, start_new_session=True)
    try:
        code = child.wait(timeout=cap)
    except subprocess.TimeoutExpired:
        # Give the engine guard a bounded opportunity to kill the nested group
        # before cutting off the launcher's own group. Keep the leader unreaped
        # so its process group ID stays reserved during both signals.
        try:
            os.killpg(child.pid, signal.SIGUSR1)
            time.sleep(0.25)
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            # Darwin reports EPERM when this group has only exited members.
            child.wait(timeout=1)
        child.wait()
        Path(marker).write_text(json.dumps({"reason": "timeout", "wall_s": round(time.monotonic() - started, 3),
                                           "wall_cap_s": cap}) + "\n")
        return 124
    return code


def main():
    stop = Path.home() / '.ashlr' / 'DESKTOP_UPDATE_STOP'
    try:
        stop.lstat()
    except FileNotFoundError:
        pass
    except OSError:
        print('HELD: desktop update interlock unreadable')
        return 3
    else:
        print('HELD: desktop update interlock')
        return 3
    job, repo, lane, tier = sys.argv[1:]
    if lane not in ('codex-local', 'omlx') or not job or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-' for c in job):
        raise SystemExit('invalid local job')
    root = Path.home() / '.ashlr-runs'
    marker = root / 'queue' / 'run' / (job + '.timeout')
    code = supervise(['/bin/bash', str(root / 'bin' / 'launch.sh'), job, repo, lane, tier], marker)
    if code == 124:
        (root / 'queue' / 'run' / (job + '.rc')).write_text('124\n')
        outcome = json.loads(marker.read_text())
        outcome.update(event='finish', job=job, repo=repo, lane=lane, exit_code=124,
                       ts=time.strftime('%Y-%m-%dT%H:%M:%S%z'))
        with (root / 'metrics' / 'jobs.jsonl').open('a') as stream:
            stream.write(json.dumps(outcome) + '\n')
    return code


if __name__ == '__main__':
    sys.exit(main())
