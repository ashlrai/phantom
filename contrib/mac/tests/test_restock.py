"""Fixture tests for contrib/mac/restock.py (RQ-QUEUEGEN-BOLD-30 / SPEC-AMEND Security #5 /
RQ-DEVINROUTEDEFAULTQ7).

Every case builds a synthetic ~/.ashlr-runs/queue in a temp HOME and invokes
restock.py as a subprocess; nothing touches the real ~/.ashlr-runs or the live
router queue. Covers: the >=30% bet=bold READY floor and preference, non-fleet
signed repo exclusion, hold-list PR exclusion, HOLD-SECURITY parking with the
[Security pin required] tag, and the DEVIN-LEVERAGE-20261026 defaults: open-pool
tier=frontier and long-horizon lines route to pool=devin, the devin target
defaults to 10, and its restock need is clamped at the ceiling 16.
"""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'restock.py'
AUTHORITY_BIN = SCRIPT.parent / 'tests/fixtures/restock-authority'
LANES = ['codex-personal', 'devin', 'codex-local', 'claude-api']


def build(md, repos=('phantom',), running=0, queued=0, slots=None, lanes_status=None):
    tmp = tempfile.TemporaryDirectory()
    home = Path(tmp.name)
    q = home / '.ashlr-runs' / 'queue'
    (q / 'prompts').mkdir(parents=True)
    (q / 'run').mkdir()
    (home / '.ashlr-runs' / 'metrics').mkdir()
    (home / '.ashlr-runs' / 'metrics' / 'jobs.jsonl').write_text('')
    for r in repos:
        (home / 'Projects' / 'ashlrai' / r).mkdir(parents=True)
    (q / 'router-queue.md').write_text(md)
    (q / 'status.json').write_text(json.dumps(
        {'lanes': lanes_status if lanes_status is not None else {'devin': {'running': running, 'queued': queued}}}))
    if slots is None:
        slots = {l: {'held': True} for l in LANES}
        slots['claude-api'] = {'target': 0}
        slots['devin'] = {'target': 6}
    (q / 'slots.json').write_text(json.dumps(slots))
    (q / 'claimed.tsv').write_text('')
    (q / 'ready.tsv').write_text('')
    (q / 'admission.json').write_text(json.dumps({'cap': 1000}))
    return tmp


def restock(home, *args):
    env = {'HOME': str(home), 'PATH': str(AUTHORITY_BIN) + ':' + os.environ.get('PATH', '/usr/bin:/bin')}
    return subprocess.run([sys.executable, '-B', str(SCRIPT), *args],
                          env=env, capture_output=True, text=True, timeout=60)


def summary(out):
    m = re.search(r'bold ready=(\d+)/(\d+)\(([\d.]+)\) picked=(\d+)/(\d+)\(([\d.]+)\)', out)
    assert m, f'no bold summary in output: {out}'
    return {'ready_bold': int(m.group(1)), 'ready_n': int(m.group(2)),
            'ready_frac': float(m.group(3)), 'pick_bold': int(m.group(4)),
            'pick_n': int(m.group(5)), 'pick_frac': float(m.group(6))}


def skips(out):
    m = re.search(r'skips (\{.*\})', out)
    return json.loads(m.group(1)) if m else {}


def dry_ids(out):
    return re.findall(r'^DRY (?!HOLD-SECURITY\t)(\S+)', out, re.M)


def dry_lanes(out):
    """DRY pick lines 'DRY <job>\t<repo>\t<lane>\t<tier>' -> {job: (lane, tier)}."""
    return {m.group(1): (m.group(2), m.group(3))
            for m in re.finditer(r'^DRY (\S+)\t\S+\t(\S+)\t(\S+)$', out, re.M)}


def need_of(out):
    m = re.search(r'^need (\{.*?\})', out, re.M)
    return json.loads(m.group(1)) if m else {}


def sec_ids(out):
    return re.findall(r'HOLD-SECURITY\t(\S+)', out)


def line(job, text='routine fix', **attrs):
    p = attrs.pop('P', None)
    toks = ([f'P{p}'] if p is not None else []) + [f'{k}={v}' for k, v in attrs.items()]
    return f'- READY {job} ({", ".join(toks)}): {text}'


class FamilyPauseTests(unittest.TestCase):
    def test_real_yield_suppresses_siblings_keeps_healthy_and_resumes_after_merge(self):
        jobs = ['CONSOLELAND800', 'CONSOLELAND800B', 'FLEETCORELAND800']
        tmp = build('\n'.join(line('RQ-PHX-' + j, repo='phantom', tier='work') for j in jobs))
        self.addCleanup(tmp.cleanup)
        home, root = Path(tmp.name), SCRIPT.parents[2]
        tools = home / 'bin'
        tools.mkdir()
        cli = [shutil.which('node'), str(root / 'node_modules/tsx/dist/cli.mjs'), str(root / 'src/cli/index.ts')]
        (tools / 'phm').write_text('#!/bin/sh\nexec ' + shlex.join(cli) + ' "$@"\n')
        (tools / 'phm').chmod(0o700)
        now, history = datetime.now(timezone.utc), []
        def event(job, hours, **fields):
            return json.dumps(dict(job='RQ-PHX-' + job, ts=(now - timedelta(hours=hours)).isoformat(), **fields))
        for i, job in enumerate(['CONSOLELAND794', 'CONSOLELAND794B', 'CONSOLELAND795', 'CONSOLELAND795B']):
            history.extend([event(job, 10-i, event='launch'),
                            event(job, 9.5-i, event='finish', empty=True, summary='source PR already merged')])
        history.extend([event('FLEETCORELAND795', 5, event='launch'),
                        event('FLEETCORELAND795', 4, event='finish', empty=False),
                        event('FLEETCORELAND795', 3, event='outcome', state='MERGED')])
        metrics = home / '.ashlr-runs/metrics/jobs.jsonl'
        metrics.write_text('\n'.join(history))
        with patch.dict(os.environ, {'PATH': str(tools) + ':' + os.environ['PATH']}):
            result = restock(home, '--dry-run')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(dry_ids(result.stdout), ['RQ-PHX-FLEETCORELAND800'])
            self.assertEqual(result.stderr.count('skip CONSOLELAND: 4 of last 4 empty'), 1)
            q, parked_rows = home / '.ashlr-runs/queue', []
            for kind, job in zip(['DEP', 'MERGERATE'], jobs[:2]):
                prompt = q / 'prompts' / f'RQ-PHX-{job}.md'
                prompt.write_text('DEPENDENCY GATE: RQ-PHX-DEP\nKeep the merge checks.\n')
                parked_rows.append(f'PARKED-{kind}.devin\tRQ-PHX-{job}\tdevin\twork\tphantom\t{prompt}\n')
            ready_before = ''.join(parked_rows)
            (q / 'ready.tsv').write_text(ready_before)
            metrics.write_text('\n'.join(history + [event('DEP', 1, event='outcome', state='MERGED')]))
            (home / '.ashlr-runs/phantom-open-prs').write_text(f'{now.timestamp()} 0\n')
            parked = restock(home, '--per-lane', '0', '--json')
            self.assertEqual(parked.returncode, 0, parked.stderr)
            self.assertEqual(json.loads(parked.stdout)['unpark'], [])
            self.assertEqual((q / 'ready.tsv').read_text(), ready_before)
            (q / 'ready.tsv').write_text('')
            history.extend([event('CONSOLELAND799B', 2, event='launch'),
                            event('CONSOLELAND799B', 1, event='outcome', state='MERGED')])
            metrics.write_text('\n'.join(history))
            resumed = restock(home, '--dry-run')
            self.assertEqual(resumed.returncode, 0, resumed.stderr)
            self.assertEqual(set(dry_ids(resumed.stdout)), {'RQ-PHX-' + j for j in jobs})
            self.assertNotIn('skip CONSOLELAND:', resumed.stderr)
            metrics.write_text('\n'.join(history[:-2]))
            (tools / 'phm').write_text('#!/bin/sh\nexit 1\n')
            unavailable = restock(home, '--dry-run')
            self.assertEqual(unavailable.returncode, 0, unavailable.stderr)
            self.assertEqual(set(dry_ids(unavailable.stdout)), {'RQ-PHX-' + j for j in jobs})


class MuseLightTests(unittest.TestCase):
    def test_light_slice_is_opt_in_independent_of_lane_gate_and_dry_run_safe(self):
        tmp = build('')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs' / 'queue'
        (q / 'admission.json').write_text(json.dumps({'cap': 0}))
        tools = home / 'bin'
        tools.mkdir()
        phm = tools / 'phm'
        phm.write_text('#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/node-light-called"\n')
        phm.chmod(0o700)
        receipt = home / 'node-light-called'
        with patch.dict(os.environ, {'PATH': str(tools) + ':' + os.environ['PATH']}):
            self.assertEqual(restock(home).returncode, 0)
            self.assertFalse(receipt.exists())
            (q / 'muse-light.enabled').touch()
            self.assertEqual(restock(home, '--dry-run').returncode, 0)
            self.assertFalse(receipt.exists())
            self.assertEqual(restock(home).returncode, 0)
            self.assertEqual(receipt.read_text().strip(), 'node light restock --apply --json')
            self.assertEqual((q / 'ready.tsv').read_text(), '')


class BoldFloorTests(unittest.TestCase):
    def test_under_floor_reports_bold_share_but_preserves_higher_priority_work(self):
        # 2 of 8 READY lines are bet=bold (25% < 30% floor): preference lifts the
        # bold preference only breaks ties; it cannot move P3 ahead of P1.
        rows = ['# fixture queue', '']
        rows += [line(f'RQ-T1-SAFE-{k}', P=1, pool='devin', tier='mid', repo='phantom',
                      text=f'routine safe fix {k}') for k in range(1, 7)]
        rows += [line(f'RQ-T1-BOLD-{k}', P=3, pool='devin', tier='mid', repo='phantom',
                      bet='bold', text=f'risky bold bet {k}') for k in (1, 2)]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        s = summary(r.stdout)
        self.assertEqual((s['ready_bold'], s['ready_n']), (2, 8))
        self.assertAlmostEqual(s['ready_frac'], 0.25)
        self.assertIn('prefer=bold', r.stdout)
        self.assertEqual(s['pick_frac'], 0.0, r.stdout)
        picks = dry_ids(r.stdout)
        self.assertEqual(picks, [f'RQ-T1-SAFE-{k}' for k in range(1, 5)])

    def test_impact_precedes_file_order_within_priority(self):
        rows = [line('RQ-LOW-IMPACT', P=0, pool='devin', tier='mid', repo='phantom', impact=1),
                line('RQ-HIGH-IMPACT', P=0, pool='devin', tier='mid', repo='phantom', impact=90)]
        tmp = build('\n'.join(rows) + '\n'); self.addCleanup(tmp.cleanup)
        result = restock(Path(tmp.name), '--dry-run', '--per-lane', '1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(dry_ids(result.stdout), ['RQ-HIGH-IMPACT'])

    def test_at_floor_no_preference(self):
        # 4 of 9 READY lines bold (~44% >= 30%): normal priority order, no prefer flag.
        rows = [line(f'RQ-T2-BOLD-{k}', P=3, pool='devin', tier='mid', repo='phantom',
                     bet='bold', text=f'bold bet {k}') for k in range(1, 5)]
        rows += [line(f'RQ-T2-SAFE-{k}', P=1, pool='devin', tier='mid', repo='phantom',
                      text=f'routine fix {k}') for k in range(1, 6)]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '5')
        self.assertEqual(r.returncode, 0, r.stderr)
        s = summary(r.stdout)
        self.assertEqual((s['ready_bold'], s['ready_n']), (4, 9))
        self.assertNotIn('prefer=bold', r.stdout)
        self.assertGreaterEqual(s['ready_frac'], 0.30)

    def test_under_floor_no_bold_candidates(self):
        rows = [line(f'RQ-T3-SAFE-{k}', P=1, pool='devin', tier='mid', repo='phantom',
                     text=f'routine fix {k}') for k in range(1, 4)]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '2')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('prefer=bold', r.stdout)
        self.assertEqual(summary(r.stdout)['pick_frac'], 0.0)


class ExclusionTests(unittest.TestCase):
    def test_current_signed_scope_admits_new_checkouts_and_parks_out_of_scope_work(self):
        rows = [
            line('RQ-DOCS-FRESHNESS-morphkit-42', repo='AshlrAI/MorphKit'),
            line('RQ-SITE-FRESHNESS-binshield-42', repo='binshield'),
            line('RQ-FOREIGN', repo='other/morphkit'),
            line('RQ-REVOKED', repo='phantom'),
            line('RQ-NOCHECKOUT', repo='ashlr-md'),
        ]
        with build('\n'.join(rows) + '\n', repos=('phantom', 'morphkit', 'binshield')) as tmp:
            home = Path(tmp)
            fixture = home / '.fixture-restock-authority.json'
            policy = {"repos": [
                {"nameWithOwner": "AshlrAI/MorphKit", "stage": "merge"},
                {"nameWithOwner": "ashlrai/binshield", "stage": "propose"},
                {"nameWithOwner": "ashlrai/ashlr-md", "stage": "propose"},
                {"nameWithOwner": "other/phantom", "stage": "merge"},
            ]}
            status = {"v": 1, "kill": False, "effectiveSwitch": "propose", "policy": policy}
            fixture.write_text(json.dumps(status))
            result = restock(home, '--dry-run')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertCountEqual(dry_ids(result.stdout),
                                  ['RQ-DOCS-FRESHNESS-morphkit-42', 'RQ-SITE-FRESHNESS-binshield-42'])
            self.assertEqual(skips(result.stdout).get('non-fleet-repo'), 2)
            self.assertEqual(skips(result.stdout).get('no-repo'), 1)
            for invalid in ('{', json.dumps(dict(status, policy=None)), json.dumps(dict(status, kill=True))):
                fixture.write_text(invalid)
                result = restock(home, '--dry-run')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(dry_ids(result.stdout), [])
                self.assertIn('RESTOCK_SCOPE_UNAVAILABLE', result.stderr)

    def test_non_fleet_repos_never_selected(self):
        # Local checkouts outside the active signed scope stay ineligible.
        rows = [
            line('RQ-NF-MEAS', P=1, pool='devin', tier='mid', repo='measurably', text='measurably fix'),
            line('RQ-NF-LAND', P=1, pool='devin', tier='mid', repo='ashlr-landing', text='landing fix'),
            line('RQ-NF-GHOST', P=1, pool='devin', tier='mid', repo='ghost-repo', text='missing dir'),
            line('RQ-NF-NONE', P=1, pool='devin', tier='mid', text='no repo attr'),
            line('RQ-NF-FLEET', P=2, pool='devin', tier='mid', repo='phantom', text='fleet fix'),
        ]
        tmp = build('\n'.join(rows) + '\n', repos=('phantom', 'measurably', 'ashlr-landing'))
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        sk = skips(r.stdout)
        self.assertEqual(sk.get('non-fleet-repo'), 3, r.stdout)
        self.assertEqual(sk.get('no-repo'), 1, r.stdout)
        self.assertEqual(dry_ids(r.stdout), ['RQ-NF-FLEET'])

    def test_hold_list_pr_never_selected(self):
        rows = [
            '- HOLD RQ-OLD (pool=devin, tier=mid, repo=phantom): PR=https://github.com/ashlrai/phantom/pull/124 reason=owner hold',
            line('RQ-HELD-PR', P=1, pool='devin', tier='work', repo='phantom',
                 text='LAND PR=https://github.com/ashlrai/phantom/pull/124'),
            line('RQ-FREE-PR', P=2, pool='devin', tier='work', repo='phantom',
                 text='LAND PR=https://github.com/ashlrai/phantom/pull/125'),
        ]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(skips(r.stdout).get('hold-list-pr'), 1, r.stdout)
        self.assertEqual(dry_ids(r.stdout), ['RQ-FREE-PR'])

    def test_hold_with_repo_first_does_not_block_same_pr_number_in_another_repo(self):
        rows = [
            '- HOLD RQ-OLD (repo=ashlrai/phantom): PR=124 reason=owner hold',
            line('RQ-HELD-PR', pool='devin', tier='work', repo='phantom', text='LAND PR=124'),
            line('RQ-FREE-PR', pool='devin', tier='work', repo='binshield', text='LAND PR=124'),
        ]
        tmp = build('\n'.join(rows) + '\n', repos=('phantom', 'binshield'))
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / '.fixture-restock-authority.json').write_text(json.dumps({
            'v': 1, 'kill': False, 'effectiveSwitch': 'propose',
            'policy': {'repos': [{'nameWithOwner': f'ashlrai/{repo}', 'stage': 'propose'}
                                 for repo in ('phantom', 'binshield')]},
        }))
        r = restock(home, '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(skips(r.stdout).get('hold-list-pr'), 1, r.stdout)
        self.assertEqual(dry_ids(r.stdout), ['RQ-FREE-PR'])

    def test_security_pinned_line_never_selected(self):
        rows = [
            line('RQ-SEC-DISP', P=1, pool='devin', tier='mid', repo='phantom',
                 bet='bold', text='update dispatchd pacing'),   # bold: must not be promoted
            line('RQ-OK-1', P=3, pool='devin', tier='mid', repo='phantom', text='routine fix'),
        ]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('RQ-SEC-DISP', sec_ids(r.stdout))
        self.assertNotIn('RQ-SEC-DISP', dry_ids(r.stdout))
        self.assertEqual(dry_ids(r.stdout), ['RQ-OK-1'])
        self.assertEqual(summary(r.stdout)['pick_frac'], 0.0)   # bold parked, not promoted


class SecurityTagTests(unittest.TestCase):
    def test_all_pinned_surfaces_tagged(self):
        surfaces = [
            ('RQ-SEC-GH', 'update .github/workflows CI yaml'),
            ('RQ-SEC-PUB', 'patch publish.sh flags'),
            ('RQ-SEC-DISP', 'retune dispatchd loop'),
            ('RQ-SEC-GSAFE', 'harden git-safe env checks'),
            ('RQ-SEC-SCRUB', 'scrub runlogs harder'),
            ('RQ-SEC-REAP', 'reap stale worktrees sooner'),
        ]
        rows = [line(j, P=1, pool='devin', tier='mid', repo='phantom', text=t) for j, t in surfaces]
        rows.append(line('RQ-PLAIN', P=3, pool='devin', tier='mid', repo='phantom', text='plain fix'))
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '8')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sorted(sec_ids(r.stdout)), sorted(j for j, _ in surfaces))
        self.assertEqual(skips(r.stdout).get('hold-security'), len(surfaces))
        self.assertEqual(dry_ids(r.stdout), ['RQ-PLAIN'])

    def test_negated_github_mention_stays_eligible(self):
        rows = [
            line('RQ-NEG', P=1, pool='devin', tier='mid', repo='phantom',
                 text='never touch .github; fix the docs typo only'),
            line('RQ-POS', P=1, pool='devin', tier='mid', repo='phantom',
                 text='edit .github/workflows/build.yml directly'),
        ]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(sec_ids(r.stdout), ['RQ-POS'])
        self.assertEqual(dry_ids(r.stdout), ['RQ-NEG'])


class RewriteTests(unittest.TestCase):
    def test_apply_run_claims_parks_and_preserves(self):
        rows = [
            '# header comment',
            '',
            line('RQ-SEC-1', P=1, pool='devin', tier='mid', repo='phantom',
                 text='touch dispatchd internals'),
            line('RQ-PICK-1', P=2, pool='devin', tier='mid', repo='phantom', bet='bold',
                 text='bold pick'),
            'Freeform operator note survives.',
        ]
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        r = restock(home, '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        md = (home / '.ashlr-runs' / 'queue' / 'router-queue.md').read_text()
        self.assertIn('- HOLD-SECURITY ', md)
        sec_row = [l for l in md.splitlines() if 'RQ-SEC-1' in l][0]
        self.assertTrue(sec_row.startswith('- HOLD-SECURITY '), sec_row)
        self.assertTrue(sec_row.rstrip().endswith('[Security pin required]'), sec_row)
        pick_row = [l for l in md.splitlines() if 'RQ-PICK-1' in l][0]
        self.assertTrue(pick_row.startswith('- CLAIMED '), pick_row)
        self.assertIn('# header comment', md)
        self.assertIn('Freeform operator note survives.', md)
        ready = (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text()
        claimed = (home / '.ashlr-runs' / 'queue' / 'claimed.tsv').read_text()
        self.assertIn('RQ-PICK-1', ready)
        self.assertIn('RQ-PICK-1', claimed)
        self.assertNotIn('RQ-SEC-1', ready)
        self.assertTrue((home / '.ashlr-runs' / 'queue' / 'prompts' / 'RQ-PICK-1.md').exists())

    def test_dry_run_writes_nothing(self):
        rows = [line('RQ-SEC-1', P=1, pool='devin', tier='mid', repo='phantom',
                     text='touch dispatchd internals'),
                line('RQ-PICK-1', P=2, pool='devin', tier='mid', repo='phantom', text='fix')]
        md = '\n'.join(rows) + '\n'
        tmp = build(md)
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '4')
        self.assertEqual(r.returncode, 0, r.stderr)
        home = Path(tmp.name)
        self.assertEqual((home / '.ashlr-runs' / 'queue' / 'router-queue.md').read_text(), md)
        self.assertEqual((home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text(), '')
        self.assertEqual((home / '.ashlr-runs' / 'queue' / 'claimed.tsv').read_text(), '')


class DevinDefaultTests(unittest.TestCase):
    """RQ-DEVINROUTEDEFAULTQ7 / DEVIN-LEVERAGE-20261026: a line that leaves its
    pool open (pool=any or no pool= attr) and is tier=frontier or carries a
    long-horizon marker routes to devin by default. devin's restock need reads
    the slots target (default 10) clamped at the ceiling 16.
    """

    def open_slots(self, **over):
        # codex lanes sit above devin's need so a default pick is never
        # confused with the neediest-GENERAL fallback.
        s = {'codex-personal': {'target': 10},
             'devin': {'target': 4}, 'claude-api': {'target': 0}, 'codex-local': {'held': True}}
        s.update(over)
        return s

    def pick(self, rows, *args, slots=None):
        tmp = build('\n'.join(rows) + '\n', slots=slots if slots is not None else self.open_slots())
        self.addCleanup(tmp.cleanup)
        r = restock(Path(tmp.name), '--dry-run', *args)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_frontier_open_pool_defaults_to_devin(self):
        out = self.pick([
            line('RQ-D-F1', P=1, pool='any', tier='frontier', repo='phantom', text='frontier probe'),
            line('RQ-D-W1', P=1, pool='any', tier='work', repo='phantom', text='routine fix'),
        ])
        lanes = dry_lanes(out)
        self.assertEqual(lanes['RQ-D-F1'], ('devin', 'frontier'))
        self.assertEqual(lanes['RQ-D-W1'], ('codex-personal', 'work'))   # work still goes neediest GENERAL
        self.assertEqual(need_of(out)['devin'], 12)               # fixture: devin is not the neediest

    def test_frontier_without_pool_attr_defaults_to_devin(self):
        out = self.pick([
            line('RQ-D-F2', P=1, tier='frontier', repo='phantom', text='frontier probe'),
        ])
        self.assertEqual(dry_lanes(out)['RQ-D-F2'], ('devin', 'frontier'))

    def test_long_horizon_markers_default_to_devin(self):
        out = self.pick([
            line('RQ-D-LH1', P=1, pool='any', tier='work', repo='phantom', horizon='long', text='long sweep'),
            '- READY RQ-D-LH2 (P1, pool=any, tier=work, repo=phantom, long-horizon): long sweep',
            line('RQ-D-SH', P=1, pool='any', tier='work', repo='phantom', horizon='short', text='short fix'),
        ])
        lanes = dry_lanes(out)
        self.assertEqual(lanes['RQ-D-LH1'], ('devin', 'work'))
        self.assertEqual(lanes['RQ-D-LH2'], ('devin', 'work'))
        self.assertEqual(lanes['RQ-D-SH'], ('codex-personal', 'work'))   # not long-horizon: no default

    def test_explicit_pool_beats_the_default(self):
        out = self.pick([
            line('RQ-D-X1', P=1, pool='codex-personal', tier='frontier', repo='phantom', text='frontier probe'),
        ])
        self.assertEqual(dry_lanes(out)['RQ-D-X1'], ('codex-personal', 'frontier'))

    def test_held_devin_falls_back_to_neediest_general(self):
        out = self.pick([
            line('RQ-D-H1', P=1, pool='any', tier='frontier', repo='phantom', text='frontier probe'),
        ], slots=self.open_slots(devin={'target': 4, 'held': True}))
        self.assertEqual(dry_lanes(out)['RQ-D-H1'], ('codex-personal', 'frontier'))

    def test_devin_need_exhausted_falls_back(self):
        # per-lane 1 fills devin with the first frontier line; the next open-pool
        # frontier line overflows to the neediest GENERAL lane.
        out = self.pick([
            line('RQ-D-O1', P=1, pool='any', tier='frontier', repo='phantom', text='frontier one'),
            line('RQ-D-O2', P=2, pool='any', tier='frontier', repo='phantom', text='frontier two'),
            line('RQ-D-O3', P=3, pool='any', tier='work', repo='phantom', text='work three'),
        ], '--per-lane', '1')
        lanes = dry_lanes(out)
        self.assertEqual(lanes['RQ-D-O1'], ('devin', 'frontier'))
        self.assertEqual(lanes['RQ-D-O2'], ('codex-personal', 'frontier'))
        self.assertNotIn('RQ-D-O3', lanes)   # both eligible lanes have reached their producer limit

    def test_devin_need_clamped_at_ceiling_16(self):
        # slots target 30 would ask for 3*30=90 slots; the leverage ceiling 16
        # clamps restock need to 3*16=48 so devin is never overbooked.
        out = self.pick([
            line('RQ-D-C1', P=1, pool='devin', tier='work', repo='phantom', text='routine fix'),
        ], slots=self.open_slots(devin={'target': 30}))
        self.assertEqual(need_of(out)['devin'], 48)

    def test_missing_devin_slot_uses_target_10(self):
        # No devin row in slots.json: the leverage default target 10 asks for 30.
        slots = self.open_slots()
        del slots['devin']
        out = self.pick([
            line('RQ-D-T1', P=1, pool='devin', tier='work', repo='phantom', text='routine fix'),
        ], slots=slots)
        self.assertEqual(need_of(out)['devin'], 30)


class AutoUnparkTests(unittest.TestCase):
    """RQ-QUEUE-AUTOUNPARK-1: PARKED-DEP rows unpark when DEPENDENCY GATE ids are MERGED."""

    def seed_parked(self, home, job, deps, lane='devin', pin_text=False, merged=()):
        q = home / '.ashlr-runs' / 'queue'
        pf = q / 'prompts' / f'{job}.md'
        body = (f'DEPENDENCY GATE: {", ".join(deps)}\n\n{job}: wait for deps\n')
        if pin_text:
            body += 'no merge without Security pin\n'
        pf.write_text(body)
        row = '\t'.join([f'PARKED-DEP.{lane}', job, lane, 'work', 'phantom', str(pf)])
        (q / 'ready.tsv').write_text(row + '\n')
        (home / '.ashlr-runs' / 'metrics' / 'jobs.jsonl').write_text(''.join(
            json.dumps({'event': 'outcome', 'state': 'MERGED', 'job': d}) + '\n' for d in merged))
        return pf

    def test_unparks_when_every_gate_id_is_merged(self):
        tmp = build(line('RQ-OK', P=3, pool='devin', repo='phantom', text='filler') + '\n',
                    slots={**{l: {'held': True} for l in LANES}, 'devin': {'target': 0}, 'claude-api': {'target': 0}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        # Hold every lane so restock does not claim the filler; only the unpark path runs.
        pf = self.seed_parked(home, 'RQ-WAIT', ['RQ-DEP-A', 'RQ-DEP-B'],
                              merged=('RQ-DEP-A', 'RQ-DEP-B'))
        before = pf.read_text()
        r = restock(home, '--per-lane', '0', '--json')
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out['unpark'], [{'job': 'RQ-WAIT', 'deps': ['RQ-DEP-A', 'RQ-DEP-B']}])
        ready = (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text()
        self.assertIn('RQ-WAIT\tphantom\tdevin\twork\t', ready)
        self.assertNotIn('PARKED-DEP.', ready)
        self.assertEqual(pf.read_text(), before)  # prompt (incl. pin prose) untouched
        ev = (home / '.ashlr-runs' / 'dispatch-events.log').read_text()
        self.assertIn('UNPARK RQ-WAIT deps=RQ-DEP-A,RQ-DEP-B', ev)

    def test_keeps_parked_when_a_gate_id_is_unmerged(self):
        tmp = build('# empty\n', slots={**{l: {'held': True} for l in LANES}, 'claude-api': {'target': 0}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        row = self.seed_parked(home, 'RQ-WAIT', ['RQ-DEP-A', 'RQ-DEP-B'], merged=('RQ-DEP-A',))
        ready_before = (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text()
        r = restock(home, '--per-lane', '0', '--json')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)['unpark'], [])
        self.assertEqual((home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text(), ready_before)
        self.assertTrue(row.exists())

    def test_preserves_no_merge_without_security_pin(self):
        tmp = build('# empty\n', slots={**{l: {'held': True} for l in LANES}, 'claude-api': {'target': 0}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        pf = self.seed_parked(home, 'RQ-PIN', ['RQ-DEP-A'], merged=('RQ-DEP-A',), pin_text=True)
        restock(home, '--per-lane', '0')
        self.assertIn('no merge without Security pin', pf.read_text())
        self.assertNotIn('PARKED-DEP.', (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text())

    def test_dry_run_does_not_unpark(self):
        tmp = build('# empty\n', slots={**{l: {'held': True} for l in LANES}, 'claude-api': {'target': 0}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.seed_parked(home, 'RQ-WAIT', ['RQ-DEP-A'], merged=('RQ-DEP-A',))
        before = (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text()
        r = restock(home, '--dry-run', '--per-lane', '0', '--json')
        self.assertEqual(json.loads(r.stdout)['unpark'][0]['job'], 'RQ-WAIT')
        self.assertEqual((home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text(), before)

    def test_after_unlanded_parks_with_dependency_gate(self):
        rows = [line('RQ-NEED', P=1, pool='devin', tier='work', repo='phantom',
                     text='after RQ-UPSTREAM: do the follow-up')]
        # Put after= in attrs the way router lines do.
        rows = ['- READY RQ-NEED (P1, pool=devin, tier=work, repo=phantom, after RQ-UPSTREAM): do the follow-up']
        tmp = build('\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        r = restock(home, '--per-lane', '4', '--json')
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out['parked_dep'], [{'job': 'RQ-NEED', 'deps': ['RQ-UPSTREAM']}])
        ready = (home / '.ashlr-runs' / 'queue' / 'ready.tsv').read_text()
        self.assertIn('PARKED-DEP.devin\tRQ-NEED\t', ready)
        prompt = (home / '.ashlr-runs' / 'queue' / 'prompts' / 'RQ-NEED.md').read_text()
        self.assertIn('DEPENDENCY GATE: RQ-UPSTREAM', prompt)
        rule = ('If the full goal cannot be verified, ship the smallest correct, useful part with honest output '
                '(for example, age: unknown) and list the gap in BRIDGE_NOTES.md for the PR body. '
                'Use EMPTY only when already done or truly impossible.')
        self.assertIn(rule, prompt)
        self.assertIn(rule, (SCRIPT.parent / 'host-integration' / 'launch.candidate.sh').read_text())
        manifest = json.loads((SCRIPT.parents[2] / 'fleet' / 'manifest.json').read_text())
        self.assertIn({'src': 'contrib/mac/host-integration/launch.candidate.sh', 'name': 'launch.sh',
                       'root': 'runs-bin', 'class': 'pinned',
                       'note': 'host-managed launcher candidate; Security pin required before adoption'}, manifest['files'])
        md = (home / '.ashlr-runs' / 'queue' / 'router-queue.md').read_text()
        self.assertIn('CLAIMED', md)
        self.assertIn('RQ-NEED', md)


class ReplenishmentDiagnosticsTests(unittest.TestCase):
    def test_local_and_personal_parked_rows_do_not_fill_lanes_or_loop(self):
        rows = [line('RQ-LOCAL-NEW', text='Offline: fix src/example.ts', pool='codex-local', repo='phantom', **{'size<': 60}),
                line('RQ-PERSONAL-NEW', pool='codex-personal', repo='phantom')]
        slots = {l: {'held': True} for l in LANES}
        slots.update({'codex-local': {'target': 1}, 'codex-personal': {'target': 1}})
        tmp = build('\n'.join(rows) + '\n', slots=slots,
                    lanes_status={l: {'queued': 20} for l in LANES})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        empty = q / 'prompts/empty.md'
        empty.write_text('')
        waiting = q / 'prompts/wait.md'
        waiting.write_text('DEPENDENCY GATE: RQ-UPSTREAM\n')
        row = f'PARKED-DEP.codex-local\tRQ-WAIT\tcodex-local\twork\tphantom\t{waiting}'
        (q / 'ready.tsv').write_text('\n'.join([row, row,
            f'PARKED-DEP.codex-personal\tRQ-EMPTY\tcodex-personal\twork\tphantom\t{empty}',
            'PARKED-DEP.codex-local\tbroken', 'bad\tphantom\tcodex-personal']) + '\n')
        result = restock(home, '--per-lane', '1', '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        out = json.loads(result.stdout)
        self.assertEqual(out['queued'], 2)
        self.assertEqual(out['parked_diagnostics'], {'invalid': 1, 'empty_gate': 1, 'waiting': 1, 'duplicate': 1})
        self.assertEqual(out['queue_diagnostics']['invalid'], 1)
        ready = (q / 'ready.tsv').read_text()
        self.assertIn('RQ-LOCAL-NEW\tphantom\tcodex-local\t', ready)
        self.assertIn('RQ-PERSONAL-NEW\tphantom\tcodex-personal\t', ready)
        again = json.loads(restock(home, '--per-lane', '1', '--json').stdout)
        self.assertEqual(again['queued'], 0)
        self.assertEqual((q / 'ready.tsv').read_text(), ready)

    def test_local_requires_bounded_size_and_file_scope(self):
        rows = [line('RQ-LOCAL-' + suffix, text='Offline: fix src/example.ts', pool='codex-local', repo='phantom', **attrs)
                for suffix, attrs in [('SMALL', {'size<': 59}), ('EDGE', {'size<': 80}),
                                      ('LARGE', {'size<': 81}), ('MISSING', {}), ('BAD', {'size<': 'oops'})]]
        slots = {lane: {'held': True} for lane in LANES}
        slots['codex-local'] = {'target': 10}
        tmp = build('\n'.join(rows) + '\n', slots=slots)
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        result = restock(home, '--per-lane', '10', '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        ready = (home / '.ashlr-runs/queue/ready.tsv').read_text()
        for suffix in ('SMALL', 'EDGE'):
            self.assertIn('RQ-LOCAL-' + suffix, ready)
        for suffix in ('LARGE', 'MISSING', 'BAD'):
            self.assertNotIn('RQ-LOCAL-' + suffix, ready)

    def test_local_fit_routes_eight_queue_lines(self):
        cases = [
            ('ONE', 80, 'Offline: fix src/a.ts', 'codex-local'),
            ('TWO', 40, 'Offline: fix src/a.ts and test/a.test.ts', 'codex-local'),
            ('LARGE', 81, 'Offline: fix src/a.ts', 'codex-personal'),
            ('NONE', 20, 'Offline: fix the parser', 'codex-personal'),
            ('THREE', 20, 'Offline: fix src/a.ts src/b.ts src/c.ts', 'codex-personal'),
            ('NETWORK', 20, 'Offline: fetch network data in src/a.ts', 'codex-personal'),
            ('BROWSER', 20, 'Offline: use browser to test src/a.ts', 'codex-personal'),
            ('MISSING', None, 'Offline: fix src/a.ts', 'codex-personal'),
        ]
        slots = {lane: {'held': True} for lane in LANES}
        slots.update({'codex-local': {'target': 10}, 'codex-personal': {'target': 10}})
        for name, size, task, expected in cases:
            with self.subTest(name=name):
                attrs = {'size<': size} if size is not None else {}
                tmp = build(line('RQ-FIT-' + name, text=task, pool='codex-local', repo='phantom', **attrs) + '\n', slots=slots)
                try:
                    result = restock(Path(tmp.name), '--dry-run', '--per-lane', '10')
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(dry_lanes(result.stdout)['RQ-FIT-' + name][0], expected)
                finally:
                    tmp.cleanup()

    def test_duplicate_parked_rows_unpark_once(self):
        tmp = build('')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        pf = q / 'prompts/wait.md'
        pf.write_text('DEPENDENCY GATE: RQ-DEP\n')
        row = f'PARKED-DEP.devin\tRQ-WAIT\tdevin\twork\tphantom\t{pf}'
        (q / 'ready.tsv').write_text(row + '\n' + row + '\n')
        (home / '.ashlr-runs/metrics/jobs.jsonl').write_text(json.dumps(
            {'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-DEP'}) + '\n')
        result = json.loads(restock(home, '--per-lane', '1', '--json').stdout)
        self.assertEqual(len(result['unpark']), 1)
        self.assertEqual((q / 'ready.tsv').read_text().count('RQ-WAIT\tphantom'), 1)
        again = json.loads(restock(home, '--per-lane', '1', '--json').stdout)
        self.assertEqual(again['unpark'], [])


class NoopCutTests(unittest.TestCase):
    """RQ-PSEL-4-NOOPCUT: PR/file dedupe and the 2-NOOPs-in-24h park."""

    def test_incident_and_filler_terminal_prechecks_record_noop_without_launch(self):
        from datetime import datetime, timezone, timedelta
        from test_dispatchd import build as dispatch_home, held_lanes, devin_slot, launch_stubs, tick
        task = 'Add one test case in test/example.test.ts'
        old, filler, real_filler = 'RQ-OLDA123456Q8', 'RQ-COPYA123456Q8', 'RQ-REALA123456Q8'
        noops = ['INC-d-codex-personal-fixed', 'INC-d-codex-personal-closed', filler, old, 'INC-d-codex-personal-landed']
        real = ['INC-d-codex-personal-real', 'INC-d-codex-personal-stale', 'INC-d-codex-personal-unknown', real_filler]
        rows = [line(job, pool='devin', repo='phantom', pr=n, text='Repair target PR')
                for job, n in zip(noops[:2] + real[:3], range(7, 12))]
        rows += [line(job, pool='devin', repo='phantom', text=task + (' for invalid input' if job == real_filler else ''))
                 for job in (old, filler, real_filler)]
        rows.append(line(noops[-1], pool='devin', repo='phantom'))
        tmp = dispatch_home(slots={**held_lanes(), 'devin': devin_slot()}, queue_md='\n'.join(rows) + '\n')
        self.addCleanup(tmp.cleanup); home = Path(tmp.name).resolve()
        env = launch_stubs(home)
        runs = home / '.ashlr-runs'; q = runs / 'queue'; metrics = runs / 'metrics/jobs.jsonl'
        (q / 'admission.json').write_text(json.dumps({'cap': 1000}))
        now = datetime.now(timezone.utc) - timedelta(seconds=1)
        records = [dict(event='outcome', state=state, job=f'RQ-PR-{n}', repo='phantom',
                        url=f'https://github.com/ashlrai/phantom/pull/{n}', ts=(now - timedelta(seconds=age)).isoformat())
                   for n, state, age in [(7, 'MERGED', 600), (8, 'CLOSED', 0), (9, 'OPEN', 0), (10, 'CLOSED', 600)]]
        records.append(dict(event='outcome', state='MERGED', job=old, repo='phantom', ts=now.isoformat()))
        records.append(dict(event='outcome', state='MERGED', job=noops[-1], repo='phantom', ts=now.isoformat()))
        metrics.write_text(''.join(json.dumps(row) + '\n' for row in records))
        snapshot = lambda: {str(p): p.read_bytes() for p in runs.rglob('*') if p.is_file()}
        before = snapshot()
        dry = restock(home, '--dry-run', '--json')
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertEqual(set(json.loads(dry.stdout)['done_noop']), set(noops))
        self.assertEqual(snapshot(), before)
        result = restock(home, '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(set(json.loads(result.stdout)['done_noop']), set(noops))
        self.assertEqual({row.split('\t')[0] for row in (q / 'ready.tsv').read_text().splitlines()}, set(real))
        outcomes = [json.loads(row) for row in metrics.read_text().splitlines()][len(records):]
        self.assertEqual({row['job'] for row in outcomes}, set(noops))
        self.assertTrue(all(row['event'] == 'outcome' and row['state'] == 'DONE-NOOP' and row['launched'] is False for row in outcomes))
        for job in noops:
            self.assertIn(f'- DONE-NOOP {job} ', (q / 'router-queue.md').read_text())
            self.assertFalse((q / f'prompts/{job}.md').exists())
        with (q / 'router-queue.md').open('a') as stream:
            stream.write(line('RQ-COPY2A123456Q8', pool='devin', repo='phantom', text=task) + '\n')
        again = restock(home, '--json')
        self.assertEqual(json.loads(again.stdout)['done_noop'], ['RQ-COPY2A123456Q8'])
        launched = tick(home, env)
        self.assertEqual(launched.returncode, 0, launched.stderr)
        launches = {row['job'] for row in map(json.loads, metrics.read_text().splitlines()) if row.get('event') == 'launch'}
        self.assertTrue(launches and launches <= set(real), (launched.stdout, (runs / 'dispatch-events.log').read_text()))

    def make(self, rows, precheck_code=None):
        tmp = build('\n'.join(rows) + '\n', slots={
            **{l: {'held': True} for l in LANES}, 'devin': {'target': 6}, 'claude-api': {'target': 0}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        if precheck_code is not None:
            b = home / '.ashlr-runs' / 'bin'
            b.mkdir(parents=True)
            (b / 'precheck.sh').write_text(
                f'id=${{1%% *}}\necho "SKIP $id code={precheck_code} reason=id_merged_pr_7"\nexit {precheck_code}\n')
        return home

    def set_md(self, home, rows):
        (home / '.ashlr-runs' / 'queue' / 'router-queue.md').write_text('\n'.join(rows) + '\n')

    def state(self, home):
        return json.loads((home / '.ashlr-runs' / 'queue' / 'noop-streak.json').read_text())

    def test_same_pr_collapses_but_distinct_prs_on_same_file_are_kept(self):
        home = self.make([
            line('RQ-A', P=1, pool='devin', repo='phantom', text='FIXUP phantom#7 file=src/a.ts fix'),
            line('RQ-B', P=1, pool='devin', repo='phantom', text='REBASE phantom#7 file=src/b.ts fix'),
            line('RQ-C', P=1, pool='devin', repo='phantom', text='FIXUP phantom#8 file=src/a.ts fix'),
            line('RQ-D', P=1, pool='devin', repo='phantom', text='FIXUP phantom#9 file=src/d.ts fix'),
        ])
        r = restock(home, '--dry-run')
        self.assertEqual(sorted(dry_ids(r.stdout)), ['RQ-A', 'RQ-C', 'RQ-D'], r.stdout)
        self.assertEqual(skips(r.stdout).get('dup-pr'), 1)

    def test_rebase_siblings_may_share_a_target_file(self):
        # RQ-SWE3-REBASEORDER-1: RQ-REBASE jobs naming the same file= are cluster
        # siblings meant for one batch; both claim. Current restock also permits
        # distinct non-rebase PRs to share a file.
        home = self.make([
            line('RQ-REBASE-phantom-41-aaaaaaa', P=1, pool='devin', repo='phantom',
                 text='REBASE phantom#41 file=src/a.ts conflicts="src/a.ts" fix'),
            line('RQ-REBASE-phantom-42-bbbbbbb', P=1, pool='devin', repo='phantom',
                 text='REBASE phantom#42 file=src/a.ts conflicts="src/a.ts" fix'),
            line('RQ-REBASE-phantom-43-ccccccc', P=1, pool='devin', repo='phantom',
                 text='REBASE phantom#43 file=src/b.ts conflicts="src/b.ts" fix'),
            line('RQ-X-9', P=1, pool='devin', repo='phantom',
                 text='FIXUP phantom#99 file=src/a.ts fix'),
        ])
        r = restock(home, '--dry-run')
        self.assertEqual(sorted(dry_ids(r.stdout)),
                         ['RQ-REBASE-phantom-41-aaaaaaa', 'RQ-REBASE-phantom-42-bbbbbbb',
                          'RQ-REBASE-phantom-43-ccccccc', 'RQ-X-9'], r.stdout)
        self.assertIsNone(skips(r.stdout).get('dup-file'))

    def test_two_noops_park_the_line_for_24h(self):
        row = line('RQ-N', P=1, pool='devin', repo='phantom', text='stale work')
        home = self.make([row], precheck_code=10)
        for n in (1, 2):
            self.set_md(home, [row])
            r = restock(home, '--per-lane', '4')
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(self.state(home)['RQ-N']['n'], n)
        self.set_md(home, [row])   # third appearance: parked before any precheck runs
        r = restock(home, '--per-lane', '4', '--json')
        out = json.loads(r.stdout)
        self.assertEqual(out['done_noop'], [])
        self.assertEqual(out['skips'], {'noop-streak': 1})
        self.assertEqual(self.state(home)['RQ-N']['n'], 2)
        # the window expires: aged state no longer parks the line
        st = self.state(home)
        st['RQ-N']['at'] -= 24 * 3600 + 5
        (home / '.ashlr-runs' / 'queue' / 'noop-streak.json').write_text(json.dumps(st))
        r = restock(home, '--per-lane', '4', '--json')
        self.assertEqual(json.loads(r.stdout)['done_noop'], ['RQ-N'])

    def test_single_noop_does_not_park_and_a_real_run_clears(self):
        row = line('RQ-N', P=1, pool='devin', repo='phantom', text='stale work')
        home = self.make([row], precheck_code=10)
        (home / '.ashlr-runs/metrics/jobs.jsonl').unlink()
        (home / '.ashlr-runs/metrics').rmdir()
        restock(home, '--per-lane', '4')
        self.assertEqual(self.state(home)['RQ-N']['n'], 1)
        (home / '.ashlr-runs' / 'bin' / 'precheck.sh').write_text('exit 0\n')   # real work now
        self.set_md(home, [row])
        r = restock(home, '--per-lane', '4', '--json')
        self.assertEqual(json.loads(r.stdout)['queued'], 1, r.stdout)
        self.assertNotIn('RQ-N', self.state(home))

    def test_dry_run_leaves_streak_state_alone(self):
        home = self.make([line('RQ-N', P=1, pool='devin', repo='phantom')], precheck_code=10)
        restock(home, '--dry-run', '--per-lane', '4')
        self.assertFalse((home / '.ashlr-runs' / 'queue' / 'noop-streak.json').exists())

    def test_corrupt_state_fails_open(self):
        home = self.make([line('RQ-N', P=1, pool='devin', repo='phantom')])
        (home / '.ashlr-runs' / 'queue' / 'noop-streak.json').write_text('{not json')
        r = restock(home, '--dry-run', '--per-lane', '4')
        self.assertEqual(dry_ids(r.stdout), ['RQ-N'], r.stdout + r.stderr)


class PrecheckAuthoringTests(unittest.TestCase):
    make = NoopCutTests.make
    set_md = NoopCutTests.set_md
    state = NoopCutTests.state
    def test_repeated_skips_fall_and_each_actionable_job_is_generated(self):
        stale = line('RQ-SATISFIED', P=0, pool='devin', repo='phantom', text='file=src/a.ts old task')
        blocked = line('RQ-UNCERTAIN', P=1, pool='devin', repo='phantom', text='file=src/a.ts fix existing code')
        home = self.make([stale, blocked])
        q = home / '.ashlr-runs/queue'
        binary = home / '.ashlr-runs/bin'
        binary.mkdir()
        check = binary / 'precheck.sh'
        check.write_text('echo "$1" >> "$HOME/checks"\ncase "$1" in RQ-UNCERTAIN*) exit 13;; esac\n')
        (home / '.ashlr-runs/metrics/jobs.jsonl').write_text(
            json.dumps({'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-SATISFIED', 'repo': 'ashlrai/phantom'}) + '\n')
        for n in range(3):
            job = f'RQ-ACTION-{n}'
            self.set_md(home, [stale, blocked, line(job, P=2, pool='devin', repo='phantom',
                                                  text='file=src/a.ts repair behavior')])
            result = restock(home, '--per-lane', '1', '--json')
            self.assertEqual(result.returncode, 0, result.stderr)
            out = json.loads(result.stdout)
            self.assertEqual(out['queued'], 1, out)
            self.assertEqual(out['done_noop'], ['RQ-SATISFIED'])
            self.assertEqual(out['skips'], {'already-merged': 1, 'precheck-parked': 1})
            self.assertIn(f'{job}\tphantom\tdevin\t', (q / 'ready.tsv').read_text())
            self.assertTrue((q / f'prompts/{job}.md').exists())
            self.assertIn(blocked, (q / 'router-queue.md').read_text())
            (q / 'ready.tsv').write_text('')  # dispatcher consumed this job
        checks = (home / 'checks').read_text()
        self.assertEqual(checks.count('RQ-UNCERTAIN'), 1)  # One precheck across three fresh processes
        self.assertNotIn('RQ-SATISFIED', checks)
        self.assertEqual(checks.count('RQ-ACTION-'), 3)
        # Due retries retain work, then recover when the precondition clears.
        state_path = q / 'restock-precheck-parked.json'
        state = json.loads(state_path.read_text())
        state['RQ-UNCERTAIN']['retry_at'] = 0
        state_path.write_text(json.dumps(state))
        restock(home, '--per-lane', '1', '--json')
        self.assertEqual(json.loads(state_path.read_text())['RQ-UNCERTAIN']['count'], 2)
        check.write_text('exit 0\n')
        self.set_md(home, [blocked.replace('fix existing code', 'fix revised behavior')])
        result = restock(home, '--per-lane', '1', '--json')
        self.assertEqual(json.loads(result.stdout)['queued'], 1, result.stdout)
        self.assertNotIn('RQ-UNCERTAIN', json.loads(state_path.read_text()))

    def test_only_exact_merged_evidence_suppresses_work(self):
        jobs = ['RQ-MATCH', 'RQ-MATCH-FOLLOWUP', 'RQ-OTHER', 'RQ-OPEN', 'RQ-UNKNOWN']
        home = self.make([line(j, pool='devin', repo='phantom') for j in jobs])
        records = [None, [], {'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-MATCH'},
                   {'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-OTHER', 'repo': 'locus'},
                   {'event': 'outcome', 'state': 'PR_OPEN', 'job': 'RQ-OPEN'},
                   {'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-UNKNOWN', 'repo': ''}]
        (home / '.ashlr-runs/metrics/jobs.jsonl').write_text(
            '{malformed\n' + '\n'.join(json.dumps(r) for r in records))
        result = restock(home, '--dry-run', '--json')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['queued'], 4)
        self.assertEqual(json.loads(result.stdout)['skips'], {'already-merged': 1})
        self.assertFalse((home / '.ashlr-runs/queue/restock-precheck-parked.json').exists())

    def test_changed_task_resets_noop_suppression(self):
        row = line('RQ-N', pool='devin', repo='phantom', text='original task')
        home = self.make([row], precheck_code=10)
        for _ in range(2):
            self.set_md(home, [row])
            restock(home, '--per-lane', '1')
        (home / '.ashlr-runs/bin/precheck.sh').write_text('exit 0\n')
        self.set_md(home, [row.replace('original task', 'fix existing implementation')])
        result = restock(home, '--per-lane', '1', '--json')
        self.assertEqual(json.loads(result.stdout)['queued'], 1, result.stdout)
        self.assertNotIn('RQ-N', self.state(home))

    def test_precheck_budget_defers_then_reaches_actionable_tail(self):
        rows = [line(f'RQ-WAIT-{n}', pool='devin', repo='phantom') for n in range(21)]
        rows.append(line('RQ-ACTION', pool='devin', repo='phantom'))
        home = self.make(rows, precheck_code=13)
        (home / '.ashlr-runs/bin/precheck.sh').write_text(
            'echo "$1" >> "$HOME/checks"\ncase "$1" in RQ-WAIT-*) exit 13;; esac\n')
        q = home / '.ashlr-runs/queue'
        for expected in (0, 1):
            result = restock(home, '--per-lane', '1', '--json')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)['queued'], expected)
            self.assertEqual((q / 'router-queue.md').read_text().count('- READY RQ-WAIT-'), 21)
        self.assertEqual(len((home / 'checks').read_text().splitlines()), 22)
        self.assertIn('RQ-ACTION\tphantom\tdevin\t', (q / 'ready.tsv').read_text())


if __name__ == '__main__':
    unittest.main()

class MergeRateRecoveryTests(unittest.TestCase):
    def test_oldest_observed_job_wins_after_queue_reordering(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for job in ('RQ-OLDER', 'RQ-NEWER'):
            pf = q / 'prompts' / f'{job}.md'
            pf.write_text('Keep the merge checks.\n')
            rows.append(f'PARKED-MERGERATE.devin\t{job}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(reversed(rows)) + '\n')
        (q / 'mergerate-observed.json').write_text(json.dumps(
            {'first': {'RQ-OLDER': time.time() - 100, 'RQ-NEWER': time.time() - 10}}))
        (home / '.ashlr-runs/phantom-open-prs').write_text(f'{time.time()} 149\n')
        result = restock(home, '--per-lane', '0')
        self.assertEqual(result.returncode, 0, result.stderr)
        ready = (q / 'ready.tsv').read_text()
        self.assertIn('RQ-OLDER\tphantom\tdevin\twork', ready)
        self.assertIn(rows[1], ready)

    def test_reparked_reserved_job_does_not_spend_capacity_twice(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for job in ('RQ-RESERVED', 'RQ-OTHER'):
            pf = q / 'prompts' / f'{job}.md'
            pf.write_text('Keep the merge checks.\n')
            rows.append(f'PARKED-MERGERATE.devin\t{job}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        (q / 'mergerate-observed.json').write_text(json.dumps(
            {'count': 148, 'reservations': {'RQ-RESERVED': time.time()}}))
        (home / '.ashlr-runs/phantom-open-prs').write_text(f'{time.time()} 148\n')
        result = restock(home, '--per-lane', '0')
        self.assertEqual(result.returncode, 0, result.stderr)
        ready = (q / 'ready.tsv').read_text()
        self.assertIn(rows[0], ready)
        self.assertIn('RQ-OTHER\tphantom\tdevin\twork', ready)
        self.assertEqual(len(json.loads((q / 'mergerate-observed.json').read_text())['reservations']), 2)
        state_path = q / 'mergerate-observed.json'
        state = json.loads(state_path.read_text())
        state['reservations']['RQ-RESERVED'] = time.time() - 3601
        state_path.write_text(json.dumps(state))
        result = restock(home, '--per-lane', '0')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('RQ-RESERVED\tphantom\tdevin\twork', (q / 'ready.tsv').read_text())

    def test_capacity_drop_wakes_once_and_records_observed_wait(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for n in range(3):
            pf = q / 'prompts' / f'RQ-CAP-{n}.md'
            pf.write_text('Required checks and merge queue rules apply.\n')
            rows.append(f'PARKED-MERGERATE.devin\tRQ-CAP-{n}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        cache = home / '.ashlr-runs/phantom-open-prs'
        cache.write_text(f'{time.time()} 150\n')
        (q / 'mergerate-recovery-at').write_text(str(time.time()))
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        state = q / 'mergerate-observed.json'
        observed = json.loads(state.read_text())
        observed['first'] = dict.fromkeys(observed['first'], time.time() - 12)
        state.write_text(json.dumps(observed))
        (q / 'mergerate-recovery-at').write_text(str(time.time()))
        cache.write_text(f'{time.time()} 149\n')
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertIn('RQ-CAP-0\tphantom\tdevin\twork', (q / 'ready.tsv').read_text())
        self.assertRegex((home / '.ashlr-runs/dispatch-events.log').read_text(),
                         r'UNPARK RQ-CAP-0 reason=MERGERATE observed_wait_seconds=1[2-9]')
        before = (q / 'ready.tsv').read_text()
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text(), before)
        cache.write_text(f'{time.time()} 148\n')
        env = {'HOME': str(home), 'PATH': str(AUTHORITY_BIN) + ':' + os.environ.get('PATH', '/usr/bin:/bin')}
        processes = [subprocess.Popen([sys.executable, '-B', str(SCRIPT), '--per-lane', '0'],
                                      env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                     for _ in range(4)]
        for process in processes:
            _, err = process.communicate(timeout=60)
            self.assertEqual(process.returncode, 0, err)
        result = (q / 'ready.tsv').read_text()
        self.assertIn('RQ-CAP-1\tphantom\tdevin\twork', result)
        self.assertIn(rows[2], result)
        self.assertEqual(result.count('RQ-CAP-1\tphantom\tdevin\twork'), 1)

    def test_available_capacity_drains_backlog_once_across_ticks(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for n in range(22):
            pf = q / 'prompts' / f'RQ-BUDGET-{n}.md'
            pf.write_text('Required merge queue checks apply.\n')
            rows.append(f'PARKED-MERGERATE.devin\tRQ-BUDGET-{n}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        cache = home / '.ashlr-runs/phantom-open-prs'
        cache.write_text(f'{time.time()} 145\n')
        for remaining in (17, 17):
            result = restock(home, '--per-lane', '0')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((q / 'ready.tsv').read_text().count('PARKED-MERGERATE.'), remaining)
        cache.write_text(f'{time.time()} 143\n')
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text().count('PARKED-MERGERATE.'), 15)
        self.assertEqual((q / 'prompts/RQ-BUDGET-0.md').read_text(), 'Required merge queue checks apply.\n')

    def test_abandoned_reservation_releases_capacity_but_active_job_keeps_it(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for n in range(22):
            pf = q / 'prompts' / f'RQ-STALE-{n}.md'
            pf.write_text('Required merge queue checks apply; no merge without Security pin\n')
            rows.append(f'PARKED-MERGERATE.devin\tRQ-STALE-{n}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        (home / '.ashlr-runs/phantom-open-prs').write_text(f'{time.time()} 148\n')
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text().count('PARKED-MERGERATE.'), 20)
        state_path = q / 'mergerate-observed.json'
        state = json.loads(state_path.read_text())
        state['reservations'] = {j: time.time() - 3601 for j in state['reservations']}
        state_path.write_text(json.dumps(state))
        # The first vanished; the second is still queued. Only one place reopens.
        ready = (q / 'ready.tsv').read_text().splitlines()
        (q / 'ready.tsv').write_text('\n'.join(row for row in ready if not row.startswith('RQ-STALE-0\t')) + '\n')
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        ready = (q / 'ready.tsv').read_text()
        self.assertIn('RQ-STALE-2\tphantom\tdevin\twork', ready)
        self.assertEqual(ready.count('PARKED-MERGERATE.'), 19)
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text(), ready)
        self.assertIn('no merge without Security pin', (q / 'prompts/RQ-STALE-2.md').read_text())

    def test_concurrent_recovery_obeys_shared_cooldown(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for n in range(22):
            pf = q / 'prompts' / f'RQ-RACE-{n}.md'
            pf.write_text('Required checks and merge queue rules apply.\n')
            rows.append(f'PARKED-MERGERATE.devin\tRQ-RACE-{n}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        (home / '.ashlr-runs/phantom-open-prs').write_text(f'{time.time()} 149\n')
        env = {'HOME': str(home), 'PATH': str(AUTHORITY_BIN) + ':' + os.environ.get('PATH', '/usr/bin:/bin')}
        processes = [subprocess.Popen([sys.executable, '-B', str(SCRIPT), '--per-lane', '0'],
                                      env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                     for _ in range(4)]
        for process in processes:
            _, err = process.communicate(timeout=60)
            self.assertEqual(process.returncode, 0, err)
        result = (q / 'ready.tsv').read_text()
        self.assertEqual(result.count('PARKED-MERGERATE.'), 21)
        self.assertEqual(result.count('\tphantom\tdevin\twork\t'), 1)

    def test_duplicate_and_active_jobs_do_not_block_fair_recovery(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        rows = []
        for job in ('RQ-DUP', 'RQ-ACTIVE', 'RQ-NEXT'):
            pf = q / 'prompts' / f'{job}.md'
            pf.write_text('Required checks must pass; no merge without Security pin\n')
            rows.append(f'PARKED-MERGERATE.devin\t{job}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join([rows[0], rows[0], *rows[1:]]) + '\n')
        (q / 'run/RQ-ACTIVE.dispatched').write_text('1')
        (home / '.ashlr-runs/phantom-open-prs').write_text(f'{time.time()} 149\n')
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        result = (q / 'ready.tsv').read_text()
        self.assertEqual(result.count(rows[0]), 2)
        self.assertIn(rows[1], result)
        self.assertIn('RQ-NEXT\tphantom\tdevin\twork', result)
        self.assertEqual((q / 'prompts/RQ-NEXT.md').read_text(),
                         'Required checks must pass; no merge without Security pin\n')
        (q / 'mergerate-recovery-at').write_text(str(time.time() - 3601))
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text(), result)

    def test_saturation_recovery_and_repeated_runs(self):
        import time
        tmp = build('# empty\n')
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs' / 'queue'
        rows = []
        for n in range(2):
            pf = q / 'prompts' / f'RQ-RATE-{n}.md'
            pf.write_text('no merge without Security pin\n')
            rows.append(f'PARKED-MERGERATE.devin\tRQ-RATE-{n}\tdevin\twork\tphantom\t{pf}')
        (q / 'ready.tsv').write_text('\n'.join(rows) + '\n')
        cache = home / '.ashlr-runs' / 'phantom-open-prs'
        cache.write_text(f'{time.time()} 150\n')
        for evidence in [f'{time.time() - 601} 0\n', 'invalid\n']:
            cache.write_text(evidence)
            r = restock(home, '--per-lane', '0')
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual((q / 'ready.tsv').read_text(), '\n'.join(rows) + '\n')
        cache.write_text(f'{time.time()} 150\n')
        r = restock(home, '--per-lane', '0')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('RQ-RATE-0\tphantom\tdevin\twork', (q / 'ready.tsv').read_text())
        self.assertIn(rows[1], (q / 'ready.tsv').read_text())
        before = (q / 'ready.tsv').read_text()
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertEqual((q / 'ready.tsv').read_text(), before)
        self.assertIn('no merge without Security pin', (q / 'prompts' / 'RQ-RATE-0.md').read_text())
        (q / 'mergerate-recovery-at').write_text(str(time.time() - 3601))
        self.assertEqual(restock(home, '--per-lane', '0').returncode, 0)
        self.assertNotIn('PARKED-MERGERATE', (q / 'ready.tsv').read_text())

class QueueDepthGateTests(unittest.TestCase):
    def test_full_and_partial_queue(self):
        candidates = '\n'.join(line(f'RQ-GATE-{n}', pool='devin', tier='mid', repo='phantom') for n in range(60))
        for depth in (10, 100):
            with self.subTest(depth=depth):
                tmp = build(candidates)
                try:
                    home = Path(tmp.name)
                    q = home / '.ashlr-runs' / 'queue'
                    (q / 'admission.json').write_text(json.dumps({'cap': 18}))
                    before = ''.join(f'RQ-OLD-{n}\tphantom\tdevin\tmid\t/prompt\n' for n in range(depth))
                    (q / 'ready.tsv').write_text(before)
                    result = restock(home, '--per-lane', '100')
                    self.assertEqual(result.returncode, 0, result.stderr)
                    after = (q / 'ready.tsv').read_text().splitlines()
                    self.assertTrue(set(before.splitlines()).issubset(after))
                    self.assertLessEqual(len(after) - depth, max(0, 45 - depth))
                finally:
                    tmp.cleanup()

class QueueQualityTests(unittest.TestCase):
    def test_semantic_incident_admission_and_repeated_pass(self):
        fixture = (SCRIPT.parents[2] / 'test/fixtures/queue-semantic-nov16.md').read_text()
        tmp = build(fixture)
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        q = home / '.ashlr-runs/queue'
        preview = restock(home, '--dry-run', '--per-lane', '20', '--json')
        self.assertEqual(preview.returncode, 0, preview.stderr)
        report = json.loads(preview.stdout)
        self.assertEqual(report['queued'], 2)
        self.assertEqual(len(report['dedupe']['repeats']), 12)
        self.assertEqual(report['dedupe']['unknown'], [])
        self.assertTrue(all(r['reason'] == 'semantic-goal-overlap' and r['jaccard'] >= .5 for r in report['dedupe']['repeats']))
        self.assertEqual((q / 'router-queue.md').read_text(), fixture)
        applied = restock(home, '--per-lane', '20', '--json')
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(len((q / 'ready.tsv').read_text().splitlines()), 2)
        self.assertEqual((q / 'router-queue.md').read_text().count('- DUPLICATE-OF-'), 12)
        self.assertEqual(json.loads(restock(home, '--per-lane', '20', '--json').stdout)['queued'], 0)
        new = fixture.splitlines()[1].replace('RQ-GUARDIANROUTINGQ8', 'RQ-LATE')
        with (q / 'router-queue.md').open('a') as f: f.write(new + '\n')
        late = json.loads(restock(home, '--per-lane', '20', '--json').stdout)
        self.assertEqual(late['queued'], 0)
        self.assertEqual(late['dedupe']['repeats'][0]['repeatOf'], 'RQ-GUARDIANROUTINGQ8')

    def test_identical_filler_grouped_at_any_rate_and_distinct_work_kept(self):
        rows = [
            line('RQ-TEST1A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Add one test case in test/example.test.ts'),
            line('RQ-TEST2A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Add one test case in test/example.test.ts'),
            line('RQ-TEST3A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Add one test case in test/other.test.ts'),
            line('RQ-SUBSTANTIVE', pool='codex-personal', tier='work', repo='phantom', text='Fix behavior and add tests in test/example.test.ts'),
            line('RQ-GUARDIAN1A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Guardian: add one test case in test/example.test.ts'),
        ]
        for rate, expected in [(0.26, False), (0.25, False), (None, False)]:
            with self.subTest(rate=rate):
                tmp = build('\n'.join(rows) + '\n', slots={**{l: {'held': True} for l in LANES}, 'codex-personal': {'target': 6}})
                self.addCleanup(tmp.cleanup)
                q = Path(tmp.name) / '.ashlr-runs' / 'queue'
                (q / 'status.json').write_text(json.dumps({'lanes': {}, 'rollup_24h': {'by_lane': {'codex-personal': {'empty_rate': rate}}}}))
                r = restock(Path(tmp.name), '--dry-run', '--per-lane', '10')
                self.assertEqual(r.returncode, 0, r.stderr)
                ids = dry_ids(r.stdout)
                self.assertEqual('RQ-TEST2A123456Q8' in ids, expected, r.stdout)
                self.assertTrue({'RQ-TEST1A123456Q8', 'RQ-TEST3A123456Q8', 'RQ-SUBSTANTIVE', 'RQ-GUARDIAN1A123456Q8'} <= set(ids), r.stdout)
                if not expected: self.assertEqual(skips(r.stdout).get('duplicate-single-case-test-file'), 1)

    def test_recent_empty_streak_is_scoped_and_recovers(self):
        from datetime import datetime, timezone, timedelta
        task = 'Add one test case in test/example.test.ts'
        rows = [line(f'RQ-TEST{n}A123456Q8', pool='codex-personal', tier='work', repo='phantom', text=task) for n in range(1, 4)]
        rows.append(line('RQ-DISTINCT', pool='codex-personal', tier='work', repo='phantom', text='Fix behavior in test/example.test.ts'))
        tmp = build('\n'.join(rows) + '\n', slots={**{l: {'held': True} for l in LANES}, 'codex-personal': {'target': 6}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        metrics = home / '.ashlr-runs/metrics/jobs.jsonl'
        metrics.parent.mkdir(parents=True, exist_ok=True)
        now = datetime.now(timezone.utc)
        def evidence(job, minutes, **fields):
            return json.dumps({'job': job, 'ts': (now - timedelta(minutes=minutes)).isoformat(), **fields})
        empty = [evidence('RQ-TEST1A123456Q8', 20, empty=True), evidence('RQ-TEST2A123456Q8', 10, outcome='empty')]
        metrics.write_text('\n'.join(empty) + '\n')
        result = restock(home, '--dry-run', '--per-lane', '10')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(skips(result.stdout).get('recent-empty-streak'), 3)
        self.assertIn('RQ-DISTINCT', dry_ids(result.stdout))
        metrics.write_text('\n'.join(empty + [evidence('RQ-TEST2A123456Q8', 1, empty=False)]) + '\n')
        result = restock(home, '--dry-run', '--per-lane', '10')
        self.assertIn('RQ-TEST1A123456Q8', dry_ids(result.stdout))
        metrics.write_text('\n'.join([evidence('RQ-TEST1A123456Q8', 1500, empty=True), empty[1]]) + '\n')
        result = restock(home, '--dry-run', '--per-lane', '10')
        self.assertIn('RQ-TEST1A123456Q8', dry_ids(result.stdout))

    def test_existing_queued_group_survives_next_pass(self):
        rows = [line('RQ-TEST1A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Add one test case in test/example.test.ts'),
                line('RQ-TEST2A123456Q8', pool='codex-personal', tier='work', repo='phantom', text='Add one test case in test/example.test.ts')]
        tmp = build('\n'.join(rows) + '\n', slots={**{l: {'held': True} for l in LANES}, 'codex-personal': {'target': 6}})
        self.addCleanup(tmp.cleanup)
        q = Path(tmp.name) / '.ashlr-runs' / 'queue'
        (q / 'status.json').write_text(json.dumps({'lanes': {}, 'rollup_24h': {'by_lane': {'codex-personal': {'empty_rate': 0.5}}}}))
        prompt = q / 'prompts' / 'existing.md'
        prompt.write_text('existing work')
        (q / 'ready.tsv').write_text(f'RQ-TEST1A123456Q8\tphantom\tcodex-personal\twork\t{prompt}\n')
        r = restock(Path(tmp.name), '--dry-run', '--per-lane', '10')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn('RQ-TEST2A123456Q8', dry_ids(r.stdout))
        self.assertEqual(skips(r.stdout).get('duplicate-single-case-test-file'), 1)

    def test_merged_identical_filler_suppresses_stale_copy(self):
        task = 'Add one test case in test/example.test.ts'
        rows = [line('RQ-OLD1A123456Q8', pool='codex-personal', tier='work', repo='phantom', text=task),
                line('RQ-NEW1A123456Q8', pool='codex-personal', tier='work', repo='phantom', text=task),
                line('RQ-NEW2A123456Q8', pool='codex-personal', tier='work', repo='phantom', text=task + ' for invalid input')]
        tmp = build('\n'.join(rows) + '\n', slots={**{l: {'held': True} for l in LANES}, 'codex-personal': {'target': 6}})
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        metrics = home / '.ashlr-runs/metrics/jobs.jsonl'
        metrics.parent.mkdir(parents=True, exist_ok=True)
        metrics.write_text(json.dumps({'event': 'outcome', 'state': 'MERGED', 'job': 'RQ-OLD1A123456Q8', 'repo': 'phantom'}) + '\n')
        result = restock(home, '--dry-run', '--per-lane', '10')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(skips(result.stdout).get('acceptance-already-merged'), 1)
        self.assertIn('RQ-NEW2A123456Q8', dry_ids(result.stdout))


class MergedRequestTests(unittest.TestCase):
    task = 'Fix src/cache.ts. Acceptance: preserve "A  B" on retry.'

    def fixture(self, candidate=None, history=None, outcomes=None):
        old = line('RQ-SHIPPED', P=2, pool='devin', tier='work', repo='phantom', text=self.task)
        history = [old.replace('- READY', '- CLAIMED 12:00 dispatchd devin')] if history is None else history
        candidate = candidate or line('RQ-COPY', P=1, pool='any', tier='work', repo='ashlrai/phantom', enq=123, text=self.task)
        tmp = build('\n'.join([*history, candidate]) + '\n', repos=('phantom', 'locus'))
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        # Master's restock admits only the signed authority scope. The fixture
        # checks out locus, so sign it too; an unsigned checkout is not coverage.
        (home / '.fixture-restock-authority.json').write_text(json.dumps({
            'v': 1, 'kill': False, 'effectiveSwitch': 'propose',
            'policy': {'repos': [
                {'nameWithOwner': 'ashlrai/phantom', 'stage': 'propose'},
                {'nameWithOwner': 'ashlrai/locus', 'stage': 'propose'},
            ]},
        }))
        rows = [dict(event='outcome', state='MERGED', job='RQ-SHIPPED', repo='phantom')] if outcomes is None else outcomes
        (home / '.ashlr-runs/metrics/jobs.jsonl').write_text('{torn\n' + '\n'.join(map(json.dumps, rows)) + '\n')
        return home

    def report(self, home, *args):
        result = restock(home, '--json', *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_covered_copy_reported_and_retired_without_blocking_changed_acceptance(self):
        home = self.fixture()
        runs = home / '.ashlr-runs'; q = runs / 'queue'
        fix = line('RQ-FIX', pool='devin', tier='work', repo='phantom', text=self.task + ' Also reject null.')
        with (q / 'router-queue.md').open('a') as f: f.write(fix + '\n')
        snapshot = lambda: {str(p): p.read_bytes() for p in runs.rglob('*') if p.is_file()}
        before = snapshot()
        dry = self.report(home, '--dry-run')
        self.assertEqual(snapshot(), before)
        self.assertEqual(dry['done_noop'], ['RQ-COPY'])
        self.assertEqual(dry['skips'], {'acceptance-already-merged': 1})
        self.assertEqual(dry['dedupe']['repeats'], [dict(id='RQ-COPY', repeatOf='RQ-SHIPPED', repo='phantom',
                                                       match='merged-request', reason='acceptance-already-merged')])
        self.assertEqual([r['job'] for r in dry['jobs']], ['RQ-FIX'])
        self.assertEqual(self.report(home)['done_noop'], ['RQ-COPY'])
        self.assertEqual([r.split('\t')[0] for r in (q / 'ready.tsv').read_text().splitlines()], ['RQ-FIX'])
        self.assertFalse((q / 'prompts/RQ-COPY.md').exists())
        receipt = json.loads((runs / 'metrics/jobs.jsonl').read_text().splitlines()[-1])
        self.assertEqual((receipt['job'], receipt['state'], receipt['launched']), ('RQ-COPY', 'DONE-NOOP', False))

    def assert_multiline_request_stays_eligible(self, continuation):
        old = line('RQ-SHIPPED', P=2, pool='devin', tier='work', repo='phantom', text=self.task)
        old = old.replace('- READY', '- CLAIMED 12:00 dispatchd devin')
        for dry_run in (True, False):
            with self.subTest(dry_run=dry_run):
                home = self.fixture(history=[old, continuation])
                result = self.report(home, *(['--dry-run'] if dry_run else []))
                self.assertEqual(result['done_noop'], [])
                self.assertNotIn('acceptance-already-merged', result['skips'])
                self.assertEqual(result['dedupe']['repeats'], [])
                q = home / '.ashlr-runs' / 'queue'
                if dry_run:
                    self.assertEqual([row['job'] for row in result['jobs']], ['RQ-COPY'])
                else:
                    self.assertIn('RQ-COPY\tphantom\t', (q / 'ready.tsv').read_text())
                    outcomes = [json.loads(row) for row in (home / '.ashlr-runs' / 'metrics' / 'jobs.jsonl').read_text().splitlines()
                                if row.startswith('{') and row.endswith('}')]
                    self.assertFalse(any(row.get('job') == 'RQ-COPY' and row.get('state') == 'DONE-NOOP' for row in outcomes))

    def test_extra_bullet_keeps_merged_request_ambiguous_in_preview_and_apply(self):
        self.assert_multiline_request_stays_eligible('- Extra scope: reject null.')

    def test_indented_continuation_keeps_merged_request_ambiguous_in_preview_and_apply(self):
        self.assert_multiline_request_stays_eligible('  Extra scope: reject null.')

    def test_distinct_work_and_unknown_history_remain_eligible(self):
        base = line('RQ-COPY', pool='devin', tier='work', repo='phantom', text=self.task)
        old = base.replace('RQ-COPY', 'RQ-SHIPPED').replace('- READY', '- DONE')
        claimed = old.replace('- DONE', '- CLAIMED 12:00 dispatchd devin')
        cases = [(base.replace('preserve', 'do not preserve'), [old]), (base.replace('A  B', 'A B'), [old]),
                 (base.replace('repo=phantom', 'repo=locus'), [old]), (base.replace('src/cache.ts', 'src/other.ts'), [old]),
                 (base.replace('tier=work', 'tier=work, size<=80'), [old]),
                 (base.replace('tier=work', 'tier=work, after none'), [old]),
                 (base, []), (base, [old, old.replace('preserve', 'reject')]),
                 (base, [old, '  Extra scope: reject null.']), (base + '\n  Extra scope: reject null.', [old]),
                 (base, [claimed.replace('Acceptance: ', '')]), (base, [claimed, old.replace('preserve', 'reject')])]
        for candidate, history in cases:
            with self.subTest(candidate=candidate, history=history):
                report = self.report(self.fixture(candidate, history), '--dry-run')
                self.assertEqual([r['job'] for r in report['jobs']], ['RQ-COPY'])
                self.assertEqual(report['done_noop'], [])

    def test_only_merged_matching_outcomes_prove_coverage(self):
        old = line('RQ-SHIPPED', pool='devin', tier='work', repo='phantom', text=self.task).replace('- READY', '- DONE')
        merged = dict(event='outcome', state='MERGED', job='RQ-SHIPPED', repo='phantom')
        for row in [None, [], {**merged, 'state': 'OPEN'}, {**merged, 'state': 'EMPTY'},
                    {**merged, 'state': 'DONE-NOOP'}, {**merged, 'state': 'FAILED'},
                    {**merged, 'event': 'finish'}, {**merged, 'launched': False},
                    {**merged, 'repo': 'locus'}, {**merged, 'repo': ''}, {**merged, 'job': 'RQ-OTHER'}]:
            with self.subTest(row=row):
                report = self.report(self.fixture(history=[old], outcomes=[row]), '--dry-run')
                self.assertEqual([r['job'] for r in report['jobs']], ['RQ-COPY'])
        legacy = {k: v for k, v in merged.items() if k != 'repo'}
        self.assertEqual(self.report(self.fixture(history=[old], outcomes=[legacy]), '--dry-run')['done_noop'], ['RQ-COPY'])
        ambiguous = [old, old.replace('repo=phantom', 'repo=locus')]
        self.assertEqual(self.report(self.fixture(history=ambiguous, outcomes=[legacy]), '--dry-run')['queued'], 1)
