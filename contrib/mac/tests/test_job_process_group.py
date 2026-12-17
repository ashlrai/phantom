import hashlib
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import unittest

MAC = Path(__file__).resolve().parents[1]
HELPER = MAC / 'job_process_group.py'
ENGINE = '''
import os, subprocess, sys
worker = subprocess.Popen([sys.executable, "-c", """
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
print(os.getpid(), os.getpgrp(), flush=True)
time.sleep(30)
"""])
input()
raise SystemExit(23)
'''


class JobProcessGroupTests(unittest.TestCase):
    def test_launcher_pins_the_helper_it_runs(self):
        launch = (MAC / 'host-integration/launch.candidate.sh').read_text()
        self.assertIn(hashlib.sha256(HELPER.read_bytes()).hexdigest(), launch)
        self.assertIn('JG=(/usr/bin/python3 -I -B "$JG_FILE")', launch)
        for engine in ('codex exec', 'devin --permission-mode', 'claude -p'):
            launches = [line for line in launch.splitlines() if 'sandbox-exec' in line and engine in line]
            self.assertTrue(launches, engine)
            for line in launches:
                self.assertIn('"${JG[@]}"', line)

    def test_success_and_cancellation_drain_stubborn_mcp_and_preserve_exit(self):
        for stop in (None, signal.SIGTERM, signal.SIGUSR1):
            expected = 23 if stop is None else 128 + stop
            with self.subTest(stop=stop), tempfile.TemporaryDirectory() as tmp:
                with subprocess.Popen(
                    ['/usr/bin/python3', '-I', '-B', str(HELPER), sys.executable, '-c', ENGINE],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    text=True, env={**os.environ, 'HOME': tmp},
                ) as supervisor:
                    try:
                        self.assertTrue(select.select([supervisor.stdout], [], [], 5)[0], 'worker never started')
                        line = supervisor.stdout.readline()
                        worker, group = map(int, line.split())
                        self.assertNotEqual(group, os.getpgrp())
                        self.assertNotEqual(worker, group)
                        if stop is not None:
                            supervisor.send_signal(stop)
                        # The worker retains stdout and ignores TERM. EOF within
                        # this bound verifies that group escalation reached it.
                        _, errors = supervisor.communicate(input='finish\n' if stop is None else None, timeout=5)
                        self.assertEqual(supervisor.returncode, expected, errors)
                    finally:
                        if supervisor.poll() is None:
                            supervisor.send_signal(signal.SIGUSR1)
                            supervisor.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
