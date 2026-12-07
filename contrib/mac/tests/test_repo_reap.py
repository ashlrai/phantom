import ast
import contextlib
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
SRC = Path(__file__).parents[1] / 'repo_reap.py'
spec = importlib.util.spec_from_file_location('repo_reap', SRC)
rr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rr)

ENV = {**os.environ, 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@t'}
URL = 'https://github.com/ashlrai/phantom.git'


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, env=ENV, check=True, capture_output=True, text=True).stdout.strip()


def age(path, days):
    """Backdate the files the staleness check reads."""
    t = time.time() - days * 86400
    gd = Path(sh(path, 'git', 'rev-parse', '--absolute-git-dir'))
    for f in (gd / 'HEAD', gd / 'index'):
        if f.exists():
            os.utime(f, (t, t))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(os.path.realpath(self.tmp.name)) / 'home'
        self.proj = self.home / 'Projects/ashlrai'
        self.wt = self.proj / 'wt'
        self.wt.mkdir(parents=True)
        self.canon = self.proj / 'phantom'
        self.canon.mkdir()
        sh(self.canon, 'git', 'init', '-q', '-b', 'master')
        sh(self.canon, 'git', 'remote', 'add', 'origin', URL)
        (self.canon / 'a.txt').write_text('a\n')
        (self.canon / '.gitignore').write_text('dist/\nnode_modules/\ntarget/\n')
        sh(self.canon, 'git', 'add', '-A')
        sh(self.canon, 'git', 'commit', '-qm', 'base')
        self.push_remote(self.canon)
        sh(self.canon, 'git', 'checkout', '-q', '-b', 'work')
        self.master = sh(self.canon, 'git', 'rev-parse', 'master')
        self.cfg = rr.default_config(self.home, 'linux')
        self.cfg.update(worktree_roots=[str(self.wt)], clone_roots=[str(self.proj)], canonical={'phantom': str(self.canon)},
                        live_enabled=True)

    def tearDown(self):
        self.tmp.cleanup()

    def push_remote(self, repo, branch='master'):
        sh(repo, 'git', 'update-ref', 'refs/remotes/origin/' + branch, 'refs/heads/' + branch)

    def reaper(self, apply=True, **kw):
        cwds = kw.pop('cwds', ['/nowhere'])
        with mock.patch.object(rr, 'cwd_inventory', **({'side_effect': cwds} if isinstance(cwds, Exception) else {'return_value': cwds})):
            return rr.Reaper({**self.cfg, **kw}, self.home, apply=apply)

    def worktree(self, name, commit=False):
        p = self.wt / name
        sh(self.canon, 'git', 'worktree', 'add', '-q', '-b', 'b-' + name, str(p), 'master')
        if commit:
            (p / 'f.txt').write_text(name)
            sh(p, 'git', 'add', '-A')
            sh(p, 'git', 'commit', '-qm', name)
        return p

    def actions(self, rep, kind=None):
        return {Path(a['path']).name: a for a in rep['actions'] if kind in (None, a['kind'])}


class DryRunDefault(Base):
    def test_plan_only_unless_both_switches(self):
        p = self.worktree('merged')
        age(p, 1)
        for apply, enabled in ((False, True), (True, False), (False, False)):
            rep = self.reaper(apply=apply, live_enabled=enabled).run_all()
            self.assertEqual(rep['mode'], 'dry-run')
            self.assertEqual(self.actions(rep)['merged']['action'], 'would-reap')
            self.assertTrue(p.exists())
        self.assertEqual(rr.default_config(self.home)['live_enabled'], False)

    def test_cli_defaults_to_dry_run_and_writes_state(self):
        p = self.worktree('merged')
        age(p, 1)
        state = self.home / 'state'
        state.mkdir()
        conf = self.home / 'c.json'
        conf.write_text(json.dumps({**self.cfg, 'live_enabled': True}))
        with mock.patch.object(rr, 'cwd_inventory', return_value=['/nowhere']), \
                mock.patch.dict(os.environ, {'HOME': str(self.home)}):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(rr.main(['run', '--config', str(conf), '--state', str(state)]), 0)
        self.assertTrue(p.exists())
        self.assertEqual(json.loads((state / 'repo-reap.json').read_text())['mode'], 'dry-run')

    def test_box_roots_empty_by_default(self):
        cfg = rr.default_config(self.home, 'linux')
        for k in ('worktree_roots', 'clone_roots', 'cache_roots', 'log_roots'):
            self.assertEqual(cfg[k], [])
        self.assertEqual(cfg['canonical'], {})
        self.assertIn('Masbot', cfg['note'])
        with mock.patch.object(rr, 'cwd_inventory', return_value=['/nowhere']):
            rep = rr.Reaper(cfg, self.home).run_all()
        self.assertEqual((rep['mode'], rep['actions'], rep['roots']['worktree_roots']), ('dry-run', [], []))

    def test_diskguard_floor_reported_not_changed(self):
        rep = self.reaper().run_all()
        self.assertEqual(rep['diskguard']['floor_gb'], 100.0)
        self.assertNotIn('DISK_REUSE_ONLY_GB', SRC.read_text())


class Worktrees(Base):
    def test_merged_removed_branch_and_master_kept(self):
        p = self.worktree('merged')
        age(p, 1)
        tag_before = sh(self.canon, 'git', 'tag')
        rep = self.reaper().run_all()
        self.assertEqual(self.actions(rep)['merged']['action'], 'reaped')
        self.assertFalse(p.exists())
        self.assertIn('b-merged', sh(self.canon, 'git', 'branch', '--list', 'b-merged'))
        self.assertEqual(sh(self.canon, 'git', 'rev-parse', 'master'), self.master)
        self.assertEqual(sh(self.canon, 'git', 'tag'), tag_before)

    def test_fresh_dirty_default_branch_and_claimed_are_held(self):
        fresh = self.worktree('fresh')
        dirty = self.worktree('dirty')
        age(dirty, 1)
        (dirty / 'x.txt').write_text('x')
        claimed = self.worktree('claimed')
        age(claimed, 1)
        runs = self.home / 'runs'
        (runs / 'queue').mkdir(parents=True)
        (runs / 'queue/keep.txt').write_text('claimed\n')
        onmaster = self.wt / 'onmaster'
        sh(self.canon, 'git', 'worktree', 'add', '-q', str(onmaster), 'master')
        age(onmaster, 1)
        rep = self.reaper(runs_dir=str(runs)).run_all()
        a = self.actions(rep)
        self.assertEqual([a[n]['reason'] for n in ('fresh', 'dirty', 'claimed', 'onmaster')],
                         ['active', 'dirty', 'claimed', 'default-branch'])
        for n in a:
            self.assertEqual(a[n]['action'], 'hold')
            self.assertTrue((self.wt / n).exists())

    def test_process_inside_holds(self):
        p = self.worktree('busy')
        age(p, 1)
        rep = self.reaper(cwds=[str(p / 'sub')]).run_all()
        self.assertEqual(self.actions(rep)['busy']['reason'], 'process-cwd-inside')
        rep = self.reaper(cwds=rr.Hold('cwd-inventory-unavailable')).run_all()   # no inventory is no evidence: never reap blind
        self.assertEqual(self.actions(rep)['busy']['reason'], 'cwd-inventory-unavailable')
        self.assertTrue(p.exists())

    def test_unpushed_commit_is_published_before_removal(self):
        p = self.worktree('stale', commit=True)
        age(p, 5)
        runs, order = self.home / 'runs', []
        runs.mkdir()
        pub = self.home / 'publish.sh'
        pub.write_text('#!/bin/sh\n')
        pub.chmod(0o755)

        def fake(cmd, **kw):
            order.append(('publish', p.exists(), (runs / (cmd[1] + '.base')).exists()))
            (runs / (cmd[1] + '.publish')).write_text('noise\nRESULT PR https://github.com/ashlrai/phantom/pull/1 SENS=[]\n')
            return subprocess.CompletedProcess(cmd, 0, '', '')
        with mock.patch.object(rr, 'cwd_inventory', return_value=['/nowhere']):
            r = rr.Reaper({**self.cfg, 'runs_dir': str(runs), 'publish_cmd': str(pub)}, self.home, apply=True, run=fake)
            rep = r.run_all()
        a = self.actions(rep)['stale']
        self.assertEqual((a['action'], a['unpushed'], order), ('reaped', 1, [('publish', True, True)]))
        self.assertFalse(p.exists())
        self.assertEqual(list(runs.glob('REAP-*.base')), [])

    def test_failed_publish_never_deletes(self):
        p = self.worktree('stale', commit=True)
        age(p, 5)
        runs = self.home / 'runs'
        runs.mkdir()
        pub = self.home / 'publish.sh'
        pub.write_text('#!/bin/sh\n')
        pub.chmod(0o755)
        outcomes = {'abort': (0, 'RESULT ABORT push\n'), 'rc': (1, 'RESULT PR https://x\n'), 'silent': (0, '')}
        for name, (rc, text) in outcomes.items():
            def fake(cmd, **kw):
                (runs / (cmd[1] + '.publish')).write_text(text)
                return subprocess.CompletedProcess(cmd, rc, '', '')
            with mock.patch.object(rr, 'cwd_inventory', return_value=['/nowhere']):
                rep = rr.Reaper({**self.cfg, 'runs_dir': str(runs), 'publish_cmd': str(pub)}, self.home, apply=True, run=fake).run_all()
            a = self.actions(rep)['stale']
            self.assertEqual((name, a['action'], a['reason']), (name, 'hold', 'publish-failed'))
            self.assertTrue(p.exists())
        rep = self.reaper(publish_cmd=str(self.home / 'missing.sh'), runs_dir=str(runs)).run_all()
        self.assertEqual(self.actions(rep)['stale']['reason'], 'publisher-unavailable')
        self.assertTrue(p.exists())

    def test_dry_run_reports_would_push(self):
        p = self.worktree('stale', commit=True)
        age(p, 5)
        a = self.actions(self.reaper(apply=False).run_all())['stale']
        self.assertEqual((a['action'], a['publish']), ('would-reap', 'would-push 1 commits'))


class Clones(Base):
    def dup(self, name='dup'):
        p = self.proj / name
        sh(self.proj, 'git', 'clone', '-q', '-b', 'master', str(self.canon), str(p))
        sh(p, 'git', 'remote', 'set-url', 'origin', URL)
        sh(p, 'git', 'update-ref', 'refs/remotes/origin/master', 'refs/heads/master')
        return p

    def test_duplicate_removed_canonical_kept(self):
        p = self.dup()
        rep = self.reaper().run_all()
        self.assertEqual(self.actions(rep, 'clone')['dup']['action'], 'reaped')
        self.assertFalse(p.exists())
        self.assertTrue((self.canon / '.git').is_dir())
        self.assertNotIn('phantom', self.actions(rep, 'clone'))

    def test_holds(self):
        stash, unpushed, other, orphan, tags = (self.dup(n) for n in ('stash', 'unpushed', 'other', 'orphan', 'tags'))
        (stash / 'a.txt').write_text('changed')
        sh(stash, 'git', 'stash')
        (unpushed / 'n.txt').write_text('n')
        sh(unpushed, 'git', 'add', '-A')
        sh(unpushed, 'git', 'commit', '-qm', 'n')
        sh(other, 'git', 'checkout', '-q', '-b', 'side')
        (other / 's.txt').write_text('s')
        sh(other, 'git', 'add', '-A')
        sh(other, 'git', 'commit', '-qm', 's')
        sh(other, 'git', 'checkout', '-q', 'master')
        (other / 'm.txt').write_text('m')
        sh(other, 'git', 'add', '-A')
        sh(other, 'git', 'commit', '-qm', 'm')
        sh(orphan, 'git', 'remote', 'set-url', 'origin', 'https://github.com/ashlrai/other.git')
        sh(tags, 'git', 'commit', '-q', '--allow-empty', '-m', 't')
        sh(tags, 'git', 'tag', 'v1')
        a = self.actions(self.reaper().run_all(), 'clone')
        self.assertEqual({n: (a[n]['action'], a[n]['reason']) for n in a},
                         {'stash': ('hold', 'stash-unpublished'), 'unpushed': ('hold', 'publisher-unavailable'),
                          'other': ('hold', 'other-branches-unpublished'), 'orphan': ('hold', 'no-canonical'),
                          'tags': ('hold', 'local-only-tags')})
        for n in a:
            self.assertTrue((self.proj / n).exists())

    def test_clone_with_worktrees_held(self):
        p = self.dup()
        sh(p, 'git', 'worktree', 'add', '-q', '-b', 'k', str(self.home / 'elsewhere'), 'master')
        self.assertEqual(self.actions(self.reaper().run_all(), 'clone')['dup']['reason'], 'has-worktrees')


class Protected(Base):
    def test_never_touch_paths(self):
        home = self.home
        bad = [home / 'Desktop/dhs', home / 'Desktop/rde-other', home / 'Desktop/anything/repo', home / 'Library/Containers/com.docker.docker/Data',
               home / 'Library/Messages', home / 'Library/Keychains', home / 'Documents/x', home / '.codex', home / '.codex-cmp/wt',
               home / 'Library/Messages/chat.db', home / 'x/Docker/data', home / 'login.keychain-db']
        for b in bad:
            self.assertTrue(rr.protected(b, home), b)
        for ok in (self.wt, home / 'Projects/ashlrai/phantom', home / '.bun/install/cache'):
            self.assertFalse(rr.protected(ok, home), ok)

    def test_roots_rejected_not_scanned(self):
        for d in ('Desktop/dhs', 'Desktop/rde-other', '.codex', '.codex-cmp', 'Library/Messages', 'Library/Containers/com.docker.docker'):
            (self.home / d).mkdir(parents=True, exist_ok=True)
        link = self.home / 'linkroot'
        link.symlink_to(self.wt)
        roots = [self.home / d for d in ('Desktop/dhs', 'Desktop/rde-other', '.codex', '.codex-cmp', 'Library/Messages',
                                          'Library/Containers/com.docker.docker')] + [self.home, Path('/'), link]
        r = self.reaper(worktree_roots=[str(x) for x in roots], clone_roots=[], cache_roots=[str(self.home / '.codex')], log_roots=[])
        self.assertEqual(r.roots['worktree_roots'], [])
        self.assertEqual(r.roots['cache_roots'], [])
        self.assertEqual({x['reason'] for x in r.rejected}, {'protected', 'too-broad', 'missing-or-symlink'})
        self.assertEqual(r.run_all()['actions'], [])

    def test_guard_refuses_outside_roots_symlinks_and_roots(self):
        r = self.reaper()
        (self.home / 'Desktop/dhs').mkdir(parents=True)
        outside = self.home / 'outside'
        outside.mkdir()
        link = self.wt / 'lnk'
        link.symlink_to(outside)
        for p in (self.home / 'Desktop/dhs', outside, link, self.wt, self.canon, self.home):
            with self.assertRaises(rr.Forbidden):
                r.guard(p)
        r.guard(self.wt / 'whatever')


class BuildCachesLogs(Base):
    def test_build_outputs(self):
        for d in ('dist', 'out', 'build'):
            (self.canon / d).mkdir()
            (self.canon / d / 'f').write_text(d)
        (self.canon / 'tracked').mkdir()
        (self.canon / 'build/tracked.txt').write_text('t')
        sh(self.canon, 'git', 'add', '-f', 'build/tracked.txt')
        sh(self.canon, 'git', 'commit', '-qm', 'tracked build')
        (self.canon / 'node_modules/dist').mkdir(parents=True)
        for d in ('dist', 'out', 'build'):
            t = time.time() - 3600
            os.utime(self.canon / d / 'f', (t, t))
            os.utime(self.canon / d, (t, t))
        (self.canon / 'pkg/dist').mkdir(parents=True)
        (self.canon / 'pkg/dist/f').write_text('x')
        t = time.time() - 3600
        for q in (self.canon / 'pkg/dist/f', self.canon / 'pkg/dist'):
            os.utime(q, (t, t))
        a = self.actions(self.reaper().run_all(), 'build')
        self.assertEqual(a['dist']['action'], 'reaped')
        self.assertFalse((self.canon / 'dist').exists())
        self.assertEqual((a['out']['reason'], a['build']['reason']), ('tracked-or-not-ignored', 'tracked-or-not-ignored'))
        self.assertTrue((self.canon / 'out/f').exists() and (self.canon / 'build/tracked.txt').exists())
        self.assertTrue((self.canon / 'node_modules/dist').exists())
        self.assertEqual(a['dist']['reason'], 'ignored-build-output')
        self.assertFalse((self.canon / 'pkg/dist').exists())

    def test_recent_build_output_is_held(self):
        (self.canon / 'dist').mkdir()
        (self.canon / 'dist/f').write_text('x')
        a = self.actions(self.reaper().run_all(), 'build')
        self.assertEqual(a['dist']['reason'], 'active')
        self.assertTrue((self.canon / 'dist').exists())

    def test_caches(self):
        cache = self.home / '.bun/install/cache'
        cache.mkdir(parents=True)
        old, new = cache / 'old', cache / 'new'
        for d in (old, new):
            d.mkdir()
            (d / 'f').write_text('x')
        t = time.time() - 30 * 86400
        for p in (old / 'f', old):
            os.utime(p, (t, t))
        (cache / 'lnk').symlink_to(self.wt)
        os.utime(cache / 'lnk', (t, t), follow_symlinks=False)
        with mock.patch.object(rr, 'running_tools', return_value=set()):
            a = self.actions(self.reaper(cache_roots=[str(cache)]).run_all(), 'cache')
        self.assertEqual((a['old']['action'], a['lnk']['reason']), ('reaped', 'symlink-or-protected'))
        self.assertTrue(new.exists() and self.wt.exists() and not old.exists())
        os.mkdir(old)
        os.utime(old, (t, t))
        with mock.patch.object(rr, 'running_tools', return_value={'bun'}):
            rep = self.reaper(cache_roots=[str(cache)]).run_all()
        self.assertEqual(rep['actions'][0]['reason'], 'tool-running bun')
        self.assertTrue(old.exists())

    def test_logs_only_when_content_is_in_git(self):
        logs = self.home / 'logs'
        logs.mkdir()
        (logs / 'same.log').write_text('a\n')          # identical bytes to a.txt in git
        (logs / 'other.log').write_text('not in git\n')
        (logs / 'same.txt').write_text('a\n')          # not a log glob
        t = time.time() - 3 * 86400
        for f in logs.iterdir():
            os.utime(f, (t, t))
        a = self.actions(self.reaper(log_roots=[str(logs)]).run_all(), 'log')
        self.assertEqual(list(a), ['same.log'])
        self.assertFalse((logs / 'same.log').exists())
        self.assertTrue((logs / 'other.log').exists() and (logs / 'same.txt').exists())

    def test_max_actions_caps_a_run(self):
        for n in ('a', 'b', 'c'):
            age(self.worktree(n), 1)
        rep = self.reaper(max_actions=2).run_all()
        self.assertEqual(rep['counts']['reaped'], 2)


class DispatchdHook(unittest.TestCase):
    """dispatchd spawns the reaper at most every 30 minutes, always as a dry-run, never while paused or switched off."""

    def run_hook(self, prep=None):
        from test_dispatchd import build, tick
        with build() as root:
            home = Path(root)
            runs = home / '.ashlr-runs'
            (runs / 'bin/repo_reap.py').write_text('import sys, pathlib\n'
                                                   'pathlib.Path(sys.argv[0] + ".ran").write_text(" ".join(sys.argv[1:]))\n')
            if prep:
                prep(runs)
            r = tick(home)
            self.assertEqual(r.returncode, 0, r.stderr)
            deadline = time.time() + 5
            ran = runs / 'bin/repo_reap.py.ran'
            while not ran.exists() and time.time() < deadline and (runs / 'queue/.repo-reap.stamp').exists():
                time.sleep(0.05)
            return (runs / 'queue/.repo-reap.stamp').exists(), ran.read_text() if ran.exists() else None

    def test_spawned_as_dry_run_without_apply(self):
        stamped, args = self.run_hook()
        self.assertTrue(stamped)
        self.assertEqual(args, 'run')
        stamped, args = self.run_hook(lambda r: (r / 'repo-reap.json').write_text('{}'))
        self.assertTrue(args.startswith('run --config '))
        self.assertNotIn('--apply', args)

    def test_not_while_paused_off_or_recent(self):
        self.assertEqual(self.run_hook(lambda r: (r / 'PAUSE').write_text('x')), (False, None))
        self.assertEqual(self.run_hook(lambda r: (r / 'REPO_REAP_OFF').write_text('')), (False, None))
        self.assertEqual(self.run_hook(lambda r: (r / 'queue/.repo-reap.stamp').write_text('')), (True, None))


class Inventory(unittest.TestCase):
    def test_real_inventory_sees_a_process_sitting_in_a_directory(self):
        with tempfile.TemporaryDirectory() as d:
            d = os.path.realpath(d)
            p = subprocess.Popen(['sleep', '30'], cwd=d)
            try:
                time.sleep(0.2)
                cwds = rr.cwd_inventory()
                self.assertTrue(rr.busy(d, cwds))
                self.assertFalse(rr.busy(d + '-other', cwds))
            finally:
                p.terminate()
                p.wait()


class Rules(unittest.TestCase):
    def test_git_allowlist(self):
        for args in (('push', 'x'), ('fetch',), ('tag', '-d', 'v1'), ('reset', '--hard'), ('checkout', 'master'), ('branch', '-D', 'x'),
                     ('update-ref', '-d', 'x'), ('gc',), ('clean', '-fd'), ('commit', '-m', 'x'), ('worktree', 'add', 'x'),
                     ('worktree', 'remove', '--force', 'x'), ('worktree', 'remove', '-f', 'x'), ('stash', 'drop'), ('stash', 'clear'),
                     ('config', 'user.name', 'x'), ('rebase', 'master'), ('merge', 'x')):
            with self.assertRaises(rr.Forbidden, msg=args):
                rr.git('/nonexistent', *args)

    def test_source_never_signals_or_touches_launchd(self):
        tree = ast.parse(SRC.read_text())
        calls = {n.func.attr if isinstance(n.func, ast.Attribute) else getattr(n.func, 'id', '')
                 for n in ast.walk(tree) if isinstance(n, ast.Call)}
        self.assertFalse(calls & {'kill', 'killpg', 'terminate', 'send_signal', 'chmod', 'chown'})
        imports = {a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
        self.assertNotIn('signal', imports)
        words = {n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str)}
        self.assertFalse(words & {'launchctl', 'bootout', 'disable', 'kill', 'push', 'fetch', 'tag', 'reset', 'checkout',
                                  'update-ref', 'keychain', 'security', 'find-identity'})
        self.assertNotIn('rg', words)

    def test_no_scan_of_root_or_home(self):
        src = SRC.read_text()
        self.assertNotIn('os.walk', src)
        self.assertNotIn('rglob', src)
        self.assertNotIn('Path.home', src)


if __name__ == '__main__':
    unittest.main()
