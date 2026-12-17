"""devin-session-roster.py: activity times, live-only probing and process-group reaping."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "host-integration" / "devin-session-roster.py"
_spec = importlib.util.spec_from_file_location("devin_session_roster", SCRIPT)
roster = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(roster)


def _gone(pid: int, within: float = 3.0) -> bool:
    deadline = time.monotonic() + within
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


class ActivityTimeTest(unittest.TestCase):
    def test_seconds_and_milliseconds_epochs(self):
        self.assertEqual(roster.activity_iso(1_765_000_000), "2025-12-06T05:46:40Z")
        # Milliseconds used to be passed to fromtimestamp as seconds and raise.
        self.assertEqual(roster.activity_iso(1_765_000_000_000), "2025-12-06T05:46:40Z")

    def test_never_invents_a_time(self):
        for value in (None, 0, 5, 999_999_999, True, "1765000000", float("nan"), float("inf"), 10**30):
            self.assertIsNone(roster.activity_iso(value), value)

    def test_session_row_keeps_a_millisecond_activity(self):
        row = roster.session_row(job="fake-job", official={"id": "s1", "last_activity_at": 1_765_000_000_000},
                                 live=None, launch={}, org=None, source_default="local")
        self.assertEqual(row["lastActivity"], "2025-12-06T05:46:40Z")
        row = roster.session_row(job="fake-job", official={"id": "s1", "last_activity_at": 7},
                                 live=None, launch={}, org=None, source_default="local")
        self.assertIsNone(row["lastActivity"])


class LiveJobsTest(unittest.TestCase):
    def test_cloud_flag_detection(self):
        ps = "\n".join([
            "u 101 0 0 launch.sh JOB-A phantom devin fast",
            "u 102 0 0 launch.sh JOB-B phantom devin fast",
            "u 103 0 0 launch.sh JOB-C phantom devin fast",
            "u 201 0 0 devin --cloud --model m1 --prompt-file /r/JOB-A.prompt",
            "u 202 0 0 devin --model m2 --prompt-file /r/JOB-B.prompt",
            "u 203 0 0 devin --cloud=true --prompt-file /r/JOB-C.prompt",
        ])
        jobs = roster.live_devin_jobs(ps)
        self.assertEqual({job: row["cloud_flag"] for job, row in jobs.items()},
                         {"JOB-A": True, "JOB-B": False, "JOB-C": True})
        self.assertEqual(jobs["JOB-A"]["model"], "m1")
        self.assertEqual(jobs["JOB-A"]["launch_pid"], 101)

    def test_collect_probes_only_live_jobs(self):
        with tempfile.TemporaryDirectory() as tmp:
            runs = Path(tmp) / "runs"
            runs.mkdir()
            for job in ("LIVE-1", "OLD-1", "OLD-2", "OLD-3"):
                wt = Path(tmp) / "wt" / job
                wt.mkdir(parents=True)
                (runs / f"{job}.base").write_text(f"{wt}\n")
                if job != "LIVE-1":
                    (runs / f"{job}.devin-session.json").write_text(json.dumps({"id": f"sid-{job}", "source": "local"}))
            probed = []

            def exec_fn(argv, cwd):
                probed.append(Path(cwd).name)
                return subprocess.CompletedProcess(argv, 0, json.dumps([{"id": "sid-live"}]), "")

            data = roster.collect(runs, ps_text="u 1 0 0 launch.sh LIVE-1 phantom devin fast", exec_fn=exec_fn)
        self.assertEqual(probed, ["LIVE-1"])
        by_job = {row["jobId"]: row for row in data["sessions"]}
        self.assertEqual(sorted(by_job), ["LIVE-1", "OLD-1", "OLD-2", "OLD-3"])
        self.assertEqual(by_job["LIVE-1"]["id"], "sid-live")
        self.assertEqual(by_job["LIVE-1"]["status"], "running")
        self.assertEqual(by_job["OLD-2"]["id"], "sid-OLD-2")
        self.assertEqual(by_job["OLD-2"]["status"], "exited")


class RunListTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.saved_timeout = roster.LIST_TIMEOUT
        roster.LIST_TIMEOUT = 1

    def tearDown(self):
        roster.LIST_TIMEOUT = self.saved_timeout
        self.tmp.cleanup()

    def _fake_devin(self, body: str) -> list:
        script = self.dir / "fake-devin.py"
        script.write_text(textwrap.dedent(f"""\
            import subprocess, sys
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            open({str(self.dir / 'child.pid')!r}, "w").write(str(child.pid))
            {body}
            """))
        return [sys.executable, str(script)]

    def _child_pid(self) -> int:
        return int((self.dir / "child.pid").read_text())

    def test_timeout_reaps_the_whole_process_group(self):
        argv = self._fake_devin("import time; time.sleep(60)")
        with self.assertRaises(subprocess.TimeoutExpired):
            roster._run_list(argv, self.dir)
        self.assertTrue(_gone(self._child_pid()), "a server started by devin list outlived the timeout")
        self.assertEqual(roster.devin_list_json(self.dir, exec_fn=lambda a, c: roster._run_list(argv, c)), [])

    def test_exited_list_returns_output_and_reaps_a_pipe_holding_child(self):
        argv = self._fake_devin('sys.stdout.write(\'[{"id": "s1"}]\'); sys.stdout.flush()')
        proc = roster._run_list(argv, self.dir)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(json.loads(proc.stdout), [{"id": "s1"}])
        self.assertTrue(_gone(self._child_pid()), "a child left behind by devin list was not reaped")


if __name__ == "__main__":
    unittest.main()
