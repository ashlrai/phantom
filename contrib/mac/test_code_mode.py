"""Tests for contrib/mac/code_mode.py: the host replayer must agree with phm's.

Run: python3 -B contrib/mac/test_code_mode.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import code_mode  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(HERE, "tests", "fixtures", "codemode", "pr-drain.json")


def load():
    with open(FIXTURE) as fh: return json.load(fh)


def fake(outputs):
    calls = []
    def runner(argv, timeout):
        calls.append(argv)
        key = " ".join(argv[:3])
        code, out = outputs.get(key, (1, ""))
        return subprocess.CompletedProcess(argv, code, out, "")
    runner.calls = calls
    return runner


PROMPT = "Job X (pool codex-local). RQ-DRAIN-phantom-1010-R2 (P1, repo=phantom): Rebase PR #1010 onto master"


class CodeModeTest(unittest.TestCase):
    def test_closed_pr_settles_without_model(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "CLOSED"})), "gh pr list": (0, "[]")})
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", PROMPT, r)
        self.assertEqual(res["verdict"], "noop")
        self.assertEqual(res["reason"], "pr_1010_closed")
        self.assertEqual(r.calls[0][:4], ["gh", "pr", "view", "1010"])

    def test_merged_pr_stops_after_first_probe(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "MERGED"}))})
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", PROMPT, r)
        self.assertEqual((res["verdict"], res["reason"]), ("noop", "pr_1010_merged"))
        self.assertEqual(len(r.calls), 1)

    def test_carry_pr_merged(self):
        carry = [{"number": 1432, "state": "MERGED", "title": "bridge(RQ-DRAINPH1010Q7) carry"},
                 {"number": 9, "state": "MERGED", "title": "bridge(RQ-DRAINPH10100Q7) other"}]
        r = fake({"gh pr view": (0, json.dumps({"state": "OPEN"})), "gh pr list": (0, json.dumps(carry))})
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", PROMPT, r)
        self.assertEqual(res["reason"], "pr_1010_carried_by_1432")

    def test_open_pr_falls_back_with_facts(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "OPEN", "mergeStateStatus": "DIRTY"})), "gh pr list": (0, "[]")})
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", PROMPT, r)
        self.assertEqual((res["verdict"], res["reason"], res["drift"]), ("fallback", "no_rule_matched", False))
        self.assertEqual(res["facts"]["pr"]["mergeStateStatus"], "DIRTY")

    def test_probe_failure_is_drift(self):
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", PROMPT, fake({}))
        self.assertEqual((res["verdict"], res["drift"]), ("fallback", True))

    def test_missing_param_falls_back_without_probes(self):
        r = fake({})
        res = code_mode.run_script(load(), "RQ-DRAIN-phantom-1010-R2", "no pr here", r)
        self.assertEqual(res["reason"], "param_missing:pr")
        self.assertEqual(r.calls, [])

    def test_either_param_reads_job_then_prompt(self):
        s = load(); s["params"]["pr"] = {"from": "either", "re": "(?:^RQ-X|Rebase PR #)([0-9]+)", "required": True}
        r = fake({"gh pr view": (0, json.dumps({"state": "MERGED"}))})
        self.assertEqual(code_mode.run_script(s, "RQ-X1248Q7", "Rebase PR #7", r)["reason"], "pr_1248_merged")
        self.assertEqual(code_mode.run_script(s, "RQ-Y", "Rebase PR #7", r)["reason"], "pr_7_merged")

    def test_drainph_jobs_are_not_drain_family(self):
        self.assertIsNone(__import__("re").search(load()["match"], "RQ-DRAINPH1248Q7"))

    def test_write_commands_are_refused(self):
        self.assertFalse(code_mode.read_only(["gh", "pr", "merge", "1"]))
        self.assertFalse(code_mode.read_only(["git", "push"]))
        self.assertFalse(code_mode.read_only(["bash", "-c", "x"]))
        self.assertTrue(code_mode.read_only(["git", "-C", "/r", "log"]))

    def test_replay_records_ledger_and_demotes_after_drift(self):
        with tempfile.TemporaryDirectory() as runs:
            d = os.path.join(runs, "state", "codemode", "scripts"); os.makedirs(d)
            with open(os.path.join(d, "pr-drain.json"), "w") as fh: json.dump(load(), fh)
            for _ in range(3):
                res = code_mode.replay("RQ-DRAIN-phantom-1010-R2", PROMPT, runs, fake({}))
                self.assertTrue(res["drift"])
            self.assertIsNone(code_mode.replay("RQ-DRAIN-phantom-1010-R2", PROMPT, runs, fake({})))
            rows = code_mode.ledger_rows(runs)
            self.assertEqual(len(rows), 3)
            self.assertEqual(rows[0]["runner"], "dispatchd")
            self.assertEqual(rows[0]["baselineWallS"], 265)

    def test_kill_switch_and_unknown_family(self):
        with tempfile.TemporaryDirectory() as runs:
            d = os.path.join(runs, "state", "codemode", "scripts"); os.makedirs(d)
            with open(os.path.join(d, "pr-drain.json"), "w") as fh: json.dump(load(), fh)
            self.assertIsNone(code_mode.replay("RQ-OTHER-1", PROMPT, runs, fake({})))
            os.makedirs(os.path.join(runs, "queue")); open(os.path.join(runs, "queue", "CODEMODE_OFF"), "w").close()
            self.assertIsNone(code_mode.replay("RQ-DRAIN-phantom-1010-R2", PROMPT, runs, fake({})))


if __name__ == "__main__":
    unittest.main()
