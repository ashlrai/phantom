"""Unit tests for contrib/mac/pool_balance.py and the balance gate wired into contrib/mac/router.py (POOL-GATE-1)."""
import json
from datetime import datetime, timezone
from pathlib import Path
import importlib.util
import shutil
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import pool_balance as pb
import router

NOW = 1_800_000_000.0


def iso(delta=0):
    return datetime.fromtimestamp(NOW + delta, timezone.utc).isoformat()


def row(pool, remaining, *, age=60, reset=3600, hard=None, **extra):
    r = dict(pool=pool, remaining=remaining, unit="USD", reset_at=None if reset is None else iso(reset),
             hard_limit_confirmed=hard, read_at=iso(-age))
    r.update(extra)
    return r


def doc(*rows, age=30):
    return dict(schema=pb.SCHEMA, generated_at=iso(-age), pools=list(rows))


class Gate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "state" / "pools-balance.json"
        self.path.parent.mkdir()
        (self.root / "queue").mkdir()

    def write(self, d):
        self.path.write_text(d if isinstance(d, str) else json.dumps(d))

    def blocked(self):
        return pb.blocked_lanes(str(self.path), now=NOW)

    def good_promo(self):
        return [row("anthropic-org-promo", 120.0, hard=True), row("openai-org-promo", 80.0, hard=True)]

    def test_promo_with_balance_and_hard_limit_is_eligible(self):
        self.write(doc(*self.good_promo()))
        self.assertEqual(self.blocked(), {})

    def test_promo_without_confirmed_hard_limit_is_ineligible(self):
        for hard in (None, False, "true", 1):
            with self.subTest(hard=hard):
                self.write(doc(row("anthropic-org-promo", 120.0, hard=hard), row("openai-org-promo", 80.0, hard=True)))
                self.assertEqual(self.blocked(), {"claude-api": ("promo hard limit not confirmed", True)})

    def test_promo_without_a_balance_is_ineligible(self):
        for rem in (None, "120", True, float("nan")):
            with self.subTest(rem=rem):
                self.write(doc(row("anthropic-org-promo", rem, hard=True), row("openai-org-promo", 80.0, hard=True)))
                self.assertIn("claude-api", self.blocked())

    def test_exhausted_promo_stays_blocked_even_after_its_reset_time_until_re_read(self):
        self.write(doc(row("anthropic-org-promo", 0, hard=True, reset=-10), row("openai-org-promo", 80.0, hard=True)))
        self.assertEqual(self.blocked(), {"claude-api": ("promo balance exhausted", True)})

    def test_promo_row_missing_or_stale_is_ineligible(self):
        self.write(doc(row("openai-org-promo", 80.0, hard=True)))
        self.assertEqual(self.blocked(), {"claude-api": ("no promo row", True)})
        self.write(doc(row("anthropic-org-promo", 120.0, hard=True, age=pb.MAX_AGE_S + 1), row("openai-org-promo", 80.0, hard=True)))
        self.assertEqual(self.blocked(), {"claude-api": ("promo reading missing or stale", True)})

    def test_kind_promo_and_lane_field_extend_the_builtin_map(self):
        self.write(doc(*self.good_promo(), row("extra-credit", 5.0, kind="promo", lane="extra-lane", hard=False)))
        self.assertEqual(self.blocked(), {"extra-lane": ("promo hard limit not confirmed", True)})

    def test_exhausted_pool_is_skipped_until_reset(self):
        self.write(doc(*self.good_promo(), row("claude", 0, reset=3600)))
        self.assertEqual(self.blocked(), {"claude": ("exhausted until reset", False)})
        self.write(doc(*self.good_promo(), row("claude", 0, reset=3600, age=1)))
        self.assertIn("claude", pb.blocked_lanes(str(self.path), now=NOW))
        self.assertNotIn("claude", pb.blocked_lanes(str(self.path), now=NOW + 3601, max_age=10_000))

    def test_exhausted_pool_with_unknown_reset_is_skipped_while_reading_is_fresh(self):
        self.write(doc(*self.good_promo(), row("codex-personal", 0, reset=None)))
        self.assertEqual(self.blocked(), {"codex-personal": ("exhausted until reset", False)})

    def test_non_promo_needs_no_hard_limit_and_null_balance_never_blocks(self):
        self.write(doc(*self.good_promo(), row("claude", 40.0), row("codex-personal", None), row("devin", 3, hard=False)))
        self.assertEqual(self.blocked(), {})

    def test_stale_row_for_a_non_promo_pool_falls_back_to_current_routing(self):
        self.write(doc(*self.good_promo(), row("claude", 0, age=pb.MAX_AGE_S + 1)))
        self.assertEqual(self.blocked(), {})

    def test_missing_stale_or_unparseable_file_blocks_only_promo_lanes(self):
        want = {"claude-api", "codex-api"}
        self.assertEqual(set(self.blocked()), want)                       # missing
        for text in ("{not json", "[]", json.dumps(dict(schema="other", pools=[])), "\x00" * 10):
            with self.subTest(text=text[:12]):
                self.write(text)
                self.assertEqual(set(self.blocked()), want)
        self.write(doc(*self.good_promo(), row("claude", 0), age=pb.MAX_AGE_S + 1))   # whole file stale
        got = self.blocked()
        self.assertEqual(set(got), want)
        self.assertNotIn("claude", got)
        self.write(dict(schema=pb.SCHEMA, pools=self.good_promo()))        # generated_at absent counts as stale
        self.assertEqual(set(self.blocked()), want)
        self.write(" " * (pb.MAX_BYTES + 1))
        self.assertEqual(set(self.blocked()), want)

    def test_pools_may_be_an_object_keyed_by_pool_name(self):
        d = doc()
        d["pools"] = {"anthropic-org-promo": row("x", 9.0, hard=True), "openai-org-promo": row("x", 9.0, hard=True), "claude": row("x", 0)}
        self.write(d)
        self.assertEqual(set(self.blocked()), {"claude"})

    def test_duplicate_rows_for_one_lane_take_the_stricter(self):
        self.write(doc(*self.good_promo(), row("anthropic-org-promo", 5.0, hard=False)))
        self.assertIn("claude-api", self.blocked())


class RouterWiring(unittest.TestCase):
    def setUp(self):
        global NOW   # router.load reads the wall clock, so these fixtures are built around it
        saved, NOW = NOW, time.time()
        self.addCleanup(globals().__setitem__, "NOW", saved)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        (root / "state").mkdir()
        (root / "queue").mkdir()
        (root / "queue" / "resources.json").write_text(json.dumps({"claude": {"used_frac": 0.2}, "claude-api": {"used_frac": 0.1}}))
        self.q, self.state = str(root / "queue"), root / "state" / "pools-balance.json"
        self.avail = {"claude": (4, 8), "claude-api": (4, 8), "codex-personal": (4, 12)}

    def pick(self, res, pinned=(), lane0="claude-api", tier="fast"):
        return router.pick("RQ-T-1", tier, lane0, ["RQ-T-1"], self.avail, res, set(pinned), now=NOW)

    def test_promo_lane_gets_no_work_without_a_confirmed_hard_limit(self):
        for d in (None, doc(row("anthropic-org-promo", 120.0, hard=False), row("openai-org-promo", 80.0, hard=True))):
            with self.subTest(file=bool(d)):
                if d: self.state.write_text(json.dumps(d))
                res, _ = router.load(self.q)
                self.assertEqual(res["claude-api"]["used_frac"], 1.0)
                self.assertNotEqual(self.pick(res), "claude-api")
                self.assertIsNone(self.pick(res, pinned=["RQ-T-1"]))   # a pin does not spend unconfirmed promo credit

    def test_promo_lane_works_when_the_reader_confirms_balance_and_limit(self):
        self.state.write_text(json.dumps(doc(row("anthropic-org-promo", 120.0, hard=True), row("openai-org-promo", 80.0, hard=True))))
        res, _ = router.load(self.q)
        self.assertEqual(res["claude-api"], {"used_frac": 0.1})
        self.assertEqual(self.pick(res, pinned=["RQ-T-1"]), "claude-api")

    def test_exhausted_pool_is_skipped_by_pick_until_reset(self):
        self.state.write_text(json.dumps(doc(row("anthropic-org-promo", 1.0, hard=True), row("openai-org-promo", 1.0, hard=True),
                                              row("claude", 0, reset=3600))))
        res, _ = router.load(self.q)
        self.assertEqual(res["claude"]["pool_gate"], "exhausted until reset")
        self.assertEqual(self.pick(res, lane0="claude", tier="work"), "codex-personal")

    def test_stale_file_keeps_current_routing_for_non_promo_lanes(self):
        self.state.write_text(json.dumps(doc(row("claude", 0), age=pb.MAX_AGE_S + 5)))
        res, _ = router.load(self.q)
        self.assertEqual(res["claude"], {"used_frac": 0.2})
        self.assertIn(self.pick(res, lane0="claude", tier="work"), ("claude", "codex-personal"))

    def test_router_without_pool_balance_still_blocks_promo_lanes(self):
        lone = Path(self.tmp.name) / "bin"
        lone.mkdir()
        shutil.copy(Path(router.__file__), lone / "router.py")
        spec = importlib.util.spec_from_file_location("router_alone", lone / "router.py")
        alone = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(alone)
        self.state.write_text(json.dumps(doc(row("anthropic-org-promo", 120.0, hard=True), row("openai-org-promo", 80.0, hard=True))))
        res, _ = alone.load(self.q)
        self.assertEqual((res["claude-api"]["used_frac"], res["codex-api"]["pool_gate"]), (1.0, "pool_balance unavailable"))
        self.assertEqual(res["claude"], {"used_frac": 0.2})


if __name__ == "__main__":
    unittest.main()
