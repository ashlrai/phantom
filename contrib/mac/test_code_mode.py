"""Tests for contrib/mac/code_mode.py: the host replayer must agree with phm's.

Run: python3 -B contrib/mac/test_code_mode.py
"""
import json
import os
import shutil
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
JOB = "RQ-DRAIN-phantom-1010-R2"


def make_runs(prompt=PROMPT, script=True):
    runs = tempfile.mkdtemp()
    os.makedirs(os.path.join(runs, "queue", "prompts")); os.makedirs(os.path.join(runs, "bin"))
    if prompt is not None:
        with open(os.path.join(runs, "queue", "prompts", JOB + ".md"), "w") as fh: fh.write(prompt)
    if script:
        d = os.path.join(runs, "state", "codemode", "scripts"); os.makedirs(d)
        with open(os.path.join(d, "pr-drain.json"), "w") as fh: json.dump(load(), fh)
    return runs


class CodeModeTest(unittest.TestCase):
    def test_closed_pr_settles_without_model(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "CLOSED"})), "gh pr list": (0, "[]")})
        res = code_mode.run_script(load(), JOB, PROMPT, r)
        self.assertEqual(res["verdict"], "noop")
        self.assertEqual(res["reason"], "pr_1010_closed")
        self.assertEqual(r.calls[0][:4], ["gh", "pr", "view", "1010"])

    def test_merged_pr_stops_after_first_probe(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "MERGED"}))})
        res = code_mode.run_script(load(), JOB, PROMPT, r)
        self.assertEqual((res["verdict"], res["reason"]), ("noop", "pr_1010_merged"))
        self.assertEqual(len(r.calls), 1)

    def test_carry_pr_merged(self):
        carry = [{"number": 1432, "state": "MERGED", "title": "bridge(RQ-DRAINPH1010Q7) carry"},
                 {"number": 9, "state": "MERGED", "title": "bridge(RQ-DRAINPH10100Q7) other"}]
        r = fake({"gh pr view": (0, json.dumps({"state": "OPEN"})), "gh pr list": (0, json.dumps(carry))})
        res = code_mode.run_script(load(), JOB, PROMPT, r)
        self.assertEqual(res["reason"], "pr_1010_carried_by_1432")

    def test_open_pr_falls_back_with_facts(self):
        r = fake({"gh pr view": (0, json.dumps({"state": "OPEN", "mergeStateStatus": "DIRTY"})), "gh pr list": (0, "[]")})
        res = code_mode.run_script(load(), JOB, PROMPT, r)
        self.assertEqual((res["verdict"], res["reason"], res["drift"]), ("fallback", "no_rule_matched", False))
        self.assertEqual(res["facts"]["pr"]["mergeStateStatus"], "DIRTY")

    def test_probe_failure_is_drift(self):
        res = code_mode.run_script(load(), JOB, PROMPT, fake({}))
        self.assertEqual((res["verdict"], res["drift"]), ("fallback", True))

    def test_probe_timeout_is_load_not_drift(self):
        def slow(argv, timeout): raise subprocess.TimeoutExpired(argv, timeout)
        res = code_mode.run_script(load(), JOB, PROMPT, slow)
        self.assertEqual((res["verdict"], res["reason"], res["drift"]), ("fallback", "step_timeout:pr", False))

    def test_missing_param_falls_back_without_probes(self):
        r = fake({})
        res = code_mode.run_script(load(), JOB, "no pr here", r)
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
        self.assertFalse(code_mode.read_only(["/usr/bin/git", "log"]))
        self.assertTrue(code_mode.read_only(["git", "-C", "/r", "log"]))
        self.assertTrue(code_mode.read_only(["gh", "pr", "view", "1", "-R", "ashlrai/phantom", "--json", "state"]))

    def test_git_refuses_each_dangerous_flag_prefix(self):
        for flag in ("-c", "-ccore.pager=x", "--output", "--output=/tmp/x", "-o", "-ofile", "--ext-diff", "--textconv", "--filters",
                     "--exec", "--exec=sh", "--upload-pack", "--upload-pack=x", "--git-dir", "--git-dir=/x", "--work-tree",
                     "--work-tree=/x", "--namespace", "--namespace=n", "--config", "--config=a.b=c"):
            with self.subTest(flag=flag):
                self.assertFalse(code_mode.read_only(["git", "log", flag]), flag)
                self.assertFalse(code_mode.read_only(["git", "-C", "/r", "log", "x", flag]), flag)
        self.assertTrue(code_mode.read_only(["git", "-C", "/r", "log", "--oneline", "-n", "5"]))

    def test_gh_refuses_web(self):
        for flag in ("-w", "--web", "--web=1", "-sw"):
            with self.subTest(flag=flag):
                self.assertFalse(code_mode.read_only(["gh", "pr", "view", "1", flag]), flag)

    def test_gh_repo_must_be_exactly_owner_repo(self):
        ok = lambda *r: code_mode.read_only(["gh", "pr", "view", "1", *r])
        self.assertTrue(ok("-R", "ashlrai/phantom"))
        self.assertTrue(ok("--repo", "ashlrai/phantom"))
        self.assertTrue(ok("--repo=ashlrai/phantom"))
        for bad in ("phantom", "a/b/c", "github.com/a/b", "https://github.com/a/b", "a/b://x", "", "a /b", "/b", "a/"):
            with self.subTest(bad=bad):
                self.assertFalse(ok("-R", bad), bad)
                self.assertFalse(ok("--repo", bad), bad)
        self.assertFalse(ok("--repo=github.com/a/b"))
        self.assertFalse(ok("-Rgithub.com/a/b"))
        self.assertFalse(ok("-R"))

    def test_nul_and_newlines_refused_in_any_element(self):
        for bad in ("a\x00b", "a\nb", "a\rb"):
            with self.subTest(bad=repr(bad)):
                self.assertFalse(code_mode.read_only(["gh", "pr", "view", bad]))
                self.assertFalse(code_mode.read_only(["git", "log", bad]))
                self.assertFalse(code_mode.read_only(["git", "-C", bad, "log"]))

    def test_reason_is_one_clean_short_line(self):
        self.assertEqual(code_mode.clean("a\tb\r\nc\x00d\x1be"), "abcde")
        self.assertEqual(len(code_mode.clean("x" * 500)), 200)
        s = load(); s["rules"][0]["reason"] = "pr_{pr}\tmerged\nINJECT\r" + "z" * 400
        res = code_mode.run_script(s, JOB, PROMPT, fake({"gh pr view": (0, json.dumps({"state": "MERGED"}))}))
        self.assertEqual(res["verdict"], "noop")
        self.assertNotRegex(res["reason"], r"[\t\r\n]")
        self.assertLessEqual(len(res["reason"]), 200)
        line = json.loads(code_mode.encode(res))
        self.assertNotRegex(line["reason"], r"[\t\r\n]")

    def test_replay_records_ledger_and_demotes_after_drift(self):
        runs = make_runs()
        for _ in range(3):
            res = code_mode.replay(JOB, PROMPT, runs, fake({}))
            self.assertTrue(res["drift"])
        self.assertIsNone(code_mode.replay(JOB, PROMPT, runs, fake({})))
        rows = code_mode.ledger_rows(runs)
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["runner"], "dispatchd")
        self.assertEqual(rows[0]["baselineWallS"], 265)

    def test_kill_switch_and_unknown_family(self):
        runs = make_runs()
        self.assertIsNone(code_mode.replay("RQ-OTHER-1", PROMPT, runs, fake({})))
        open(os.path.join(runs, "queue", "CODEMODE_OFF"), "w").close()
        self.assertIsNone(code_mode.replay(JOB, PROMPT, runs, fake({})))

    # ---- subprocess entry point

    def run_main(self, argv, runs, runner=None):
        out = []
        rc = code_mode.main(["code_mode.py"] + argv, runs=runs, runner=runner, out=out.append)
        return rc, "".join(out)

    def test_main_settles_from_the_queue_prompt(self):
        runs = make_runs()
        r = fake({"gh pr view": (0, json.dumps({"state": "CLOSED"})), "gh pr list": (0, "[]")})
        rc, out = self.run_main(["replay", JOB], runs, r)
        self.assertEqual(rc, 0)
        d = json.loads(out)
        self.assertEqual((d["verdict"], d["family"], d["reason"]), ("noop", "pr-drain", "pr_1010_closed"))
        self.assertLess(len(out), 65536)
        self.assertEqual(len(code_mode.ledger_rows(runs)), 1)

    def test_main_usage_and_job_id_validation(self):
        runs = make_runs()
        for argv in ([], ["replay"], ["replay", "../../etc/passwd"], ["replay", "a b"], ["replay", "-x"], ["replay", "a\nb"],
                     ["replay", JOB, "extra"], ["status", JOB], ["replay", ""], ["replay", "x" * 200]):
            with self.subTest(argv=argv):
                rc, out = self.run_main(argv, runs, fake({}))
                self.assertEqual(rc, 2); self.assertEqual(out, "")

    def test_main_missing_prompt_or_script_means_none(self):
        for runs in (make_runs(prompt=None), make_runs(script=False)):
            rc, out = self.run_main(["replay", JOB], runs, fake({}))
            self.assertEqual((rc, json.loads(out)["verdict"]), (0, "none"))

    def test_prompt_symlink_oversize_and_non_file_are_refused(self):
        runs = make_runs()
        p = os.path.join(runs, "queue", "prompts", JOB + ".md")
        self.assertEqual(code_mode.read_prompt(runs, JOB), PROMPT)
        self.assertIsNone(code_mode.read_prompt(runs, JOB, cap=10))
        os.remove(p); real = os.path.join(runs, "real.md")
        with open(real, "w") as fh: fh.write(PROMPT)
        os.symlink(real, p)
        self.assertIsNone(code_mode.read_prompt(runs, JOB))
        os.remove(p); os.mkdir(p)
        self.assertIsNone(code_mode.read_prompt(runs, JOB))
        shutil.rmtree(os.path.join(runs, "queue", "prompts"))
        os.makedirs(os.path.join(runs, "elsewhere")); shutil.copy(real, os.path.join(runs, "elsewhere", JOB + ".md"))
        os.symlink(os.path.join(runs, "elsewhere"), os.path.join(runs, "queue", "prompts"))
        self.assertIsNone(code_mode.read_prompt(runs, JOB))

    def test_output_is_capped_below_64k(self):
        big = {"schema": "phantom.codemode-replay/v1", "job": JOB, "family": "pr-drain", "version": 1, "verdict": "noop",
               "reason": "r" * 100000, "drift": False, "wallMs": 1}
        self.assertLess(len(code_mode.encode(big).encode()), 65536)
        self.assertEqual(json.loads(code_mode.encode(None))["verdict"], "none")

    def test_exec_runner_uses_absolute_paths_and_fixed_env(self):
        seen = {}
        class P:
            pid = 1; returncode = 0
            def communicate(self, timeout=None): return ("[]", None)
        def popen(cmd, **kw): seen["cmd"] = cmd; seen["env"] = kw["env"]; return P()
        orig = code_mode.subprocess.Popen; code_mode.subprocess.Popen = popen
        try:
            run = code_mode.exec_runner(10 ** 12)
            run(["gh", "pr", "list", "-R", "a/b"], 5)
            self.assertEqual(seen["cmd"][0], "/opt/homebrew/bin/gh")
            run(["git", "-C", "/r", "log"], 5)
            self.assertEqual(seen["cmd"][:3], ["/usr/bin/git", "-C", "/r"])
            self.assertEqual(set(seen["env"]), {"HOME", "PATH", "GIT_TERMINAL_PROMPT", "GH_PROMPT_DISABLED"})
            self.assertEqual(seen["env"]["PATH"], "/usr/bin:/bin:/opt/homebrew/bin")
            for bad in (["curl", "x"], ["gh", "pr", "merge", "1"], ["git", "push"], ["/usr/bin/git", "log"]):
                with self.assertRaises(ValueError): run(bad, 5)
            with self.assertRaises(subprocess.TimeoutExpired): code_mode.exec_runner(0)(["gh", "pr", "list"], 5)
        finally:
            code_mode.subprocess.Popen = orig

    def test_command_line_entry_point(self):
        runs = make_runs(prompt="Job X. RQ-DRAIN-phantom-1010-R2 has no rebase target.")   # param_missing: no probe runs
        shutil.copy(os.path.join(HERE, "code_mode.py"), os.path.join(runs, "bin", "code_mode.py"))
        p = subprocess.run([sys.executable, "-I", os.path.join(runs, "bin", "code_mode.py"), "replay", JOB],
                           capture_output=True, text=True, timeout=30, env={"HOME": runs, "PATH": "/usr/bin:/bin"})
        self.assertEqual(p.returncode, 0, p.stderr)
        d = json.loads(p.stdout)
        self.assertEqual((d["verdict"], d["reason"], d["drift"]), ("fallback", "param_missing:pr", False))
        bad = subprocess.run([sys.executable, "-I", os.path.join(runs, "bin", "code_mode.py"), "replay", "../x"],
                             capture_output=True, text=True, timeout=30)
        self.assertEqual((bad.returncode, bad.stdout), (2, ""))


if __name__ == "__main__":
    unittest.main()
