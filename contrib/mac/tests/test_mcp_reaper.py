import os
from pathlib import Path
import signal
import subprocess
import sys
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import mcp_reaper as reaper

NPM = 'npm exec -y phantom-secrets-mcp@0.7.9'
SH = 'sh -c phantom-secrets-mcp'
NODE = 'node /x/.npm/_npx/1/node_modules/.bin/phantom-secrets-mcp'
STACK = 'npm exec -y -p @ashlr/stack@0.3.6 ashlr-stack-mcp'
START = 'Tue Nov 17 07:03:20 2026'


def row(pid, ppid=1, pgid=None, age='05:00', command=NPM, uid=None, tty='??', start=START):
    return f'{pid} {ppid} {pgid or pid} {os.geteuid() if uid is None else uid} {tty} {age} 100 {start} {command}\n'


def rows(*entries):
    return reaper.parse_rows(''.join(entries))


class ParseTests(unittest.TestCase):
    def test_etime_forms(self):
        self.assertEqual(reaper.parse_etime('00:59'), 59)
        self.assertEqual(reaper.parse_etime('01:02:03'), 3723)
        self.assertEqual(reaper.parse_etime('2-00:00:01'), 172801)
        self.assertIsNone(reaper.parse_etime('soon'))

    def test_malformed_or_duplicate_inventory_is_unknown(self):
        for text in (row(5) + 'garbage', row(5, age='bad'), row(5) + row(5)):
            self.assertIsNone(reaper.parse_rows(text))

    def test_matches_only_known_mcp_invocations(self):
        yes = (
            NPM, SH, NODE, STACK, 'ashlr mcp', 'phm mcp run --lazy', 'phm mcp docs', 'phantom-mcp',
            'node /opt/homebrew/bin/ashlr mcp', 'node /x/@ashlr/phantom/dist/cli/index.js mcp fleet',
            'npm exec @upstash/context7-mcp@4.7.1',
            'node /x/node_modules/@upstash/context7-mcp/dist/index.js',
            'npx -y -p @ashlr/lexicon@0.5.9 lexicon-mcp',
        )
        no = (
            'node /app/ashlr-mcp-server-extras', 'vim ashlr-mcp', 'node app.js phantom-mcp',
            'sh ./deploy.sh context7-mcp', 'ashlr mcp doctor', 'npm exec -p phantom-mcp unrelated',
            'npm install phantom-mcp', 'node /x/node_modules/unrelated/context7-mcp-backup.js',
        )
        for command in yes + no:
            with self.subTest(command=command):
                self.assertEqual(reaper.is_mcp({'command': command}), command in yes)


class AnalyseTests(unittest.TestCase):
    def test_live_job_servers_are_never_killed(self):
        inventory = rows(row(10, command='codex exec -C /wt/RQ-A'),
                         row(11, ppid=10, command=NPM), row(12, ppid=11, command=SH),
                         row(13, ppid=12, command=NODE))
        report = reaper.analyse(inventory)
        self.assertEqual(report['kill'], [])
        self.assertEqual((report['mcp_processes'], report['npm_exec_processes'], report['orphan_roots']), (3, 1, 0))
        self.assertEqual(report['rss_kb'], 300)

    def test_interactive_ancestor_group_and_darwin_responsibility_exclusions(self):
        for app in ('Grok Bot', 'ChatGPT', 'Codex', 'Claude', 'Cursor', 'RobloxStudio'):
            with self.subTest(app=app):
                inventory = rows(
                    row(5, command=f'/Applications/{app}.app/Contents/MacOS/{app}'),
                    row(6, ppid=5, command='node /app/helper.js'),
                    row(11, ppid=6), row(12, pgid=5), row(13), row(14), row(15), row(16),
                )
                owners = {13: 5, 14: 6, 15: -1}
                self.assertEqual(reaper.analyse(inventory, responsible=lambda pid: owners.get(pid, pid))['kill'], [16])

    def test_only_stale_orphan_pids_match_even_in_an_mcp_group(self):
        inventory = rows(
            row(11, age='02:01'), row(12, ppid=11, pgid=11, command=SH),
            row(13, ppid=12, pgid=11, command=NODE),
            row(14, pgid=11, command='node /opt/other/server.js'),
            row(15, age='02:00'), row(16, age='01:59'), row(17, tty='ttys001'),
            row(18, uid=os.geteuid() + 1),
        )
        report = reaper.analyse(inventory)
        self.assertEqual(report['kill'], [11])
        self.assertEqual(report['orphan_roots'], 5)
        self.assertEqual(report['oldest_orphan_age'], 300)


class ReapTests(unittest.TestCase):
    def setUp(self):
        self.kill = patch.object(os, 'kill').start()
        self.killpg = patch.object(os, 'killpg').start()
        self.addCleanup(patch.stopall)
        self.addCleanup(self.killpg.assert_not_called)

    def reap(self, read, **kwargs):
        return reaper.reap(read=read, responsible=lambda pid: pid, **kwargs)

    def test_unknown_inventory_kills_nothing(self):
        self.assertEqual(self.reap(lambda: None), {'known': False, 'killed': 0})
        self.kill.assert_not_called()

    def test_blocked_ps_is_unknown(self):
        with patch.object(reaper.process_snapshot, '_bounded', side_effect=PermissionError):
            self.assertIsNone(reaper.snapshot())

    def test_ps_reads_arguments_only_for_candidates_and_checks_parent_and_birth_again(self):
        inventory = ''.join([row(11, command='node'), row(12, ppid=8, command='node'),
                             row(13, age='00:10', command='npm'), row(14, command='phantom-mcp'),
                             row(15, command='npm'), row(16, command='npm')])
        argv = row(11, ppid=10, command=NODE) + row(15, command=NPM, start=START.replace('20', '21', 1)) + row(16)
        result = [subprocess.CompletedProcess([], 0, inventory), subprocess.CompletedProcess([], 1, argv)]
        with patch.object(reaper.process_snapshot, '_bounded', side_effect=result) as probe:
            snapshot = reaper.snapshot(orphan_only=True)
        self.assertEqual(probe.call_args.args[0][3], '11,14,15,16')
        self.assertEqual(reaper.analyse(snapshot)['kill'], [16])

    def test_reap_terms_then_kills_only_same_identity_still_eligible(self):
        before = rows(*(row(pid) for pid in range(11, 16)))
        after = rows(row(11), row(12, start=START.replace('20', '21', 1)), row(13, ppid=6),
                     row(14, pgid=14), row(17, pgid=14, command='/Applications/Cursor.app/Contents/MacOS/Cursor'))
        slept = []
        events = []
        samples = iter((before, after))
        result = self.reap(lambda: next(samples), sleep=slept.append,
                           on_signal=lambda sig, count: events.append((sig, count)))
        self.assertEqual((result['termed'], result['killed']), (5, 1))
        self.assertEqual(slept, [10])
        self.assertEqual(events, [(signal.SIGTERM, 5), (signal.SIGKILL, 1)])
        self.assertEqual(self.kill.call_args_list, [call(pid, signal.SIGTERM) for pid in range(11, 16)] +
                         [call(11, signal.SIGKILL)])

    def test_failed_confirmation_or_desktop_hold_never_escalates(self):
        for after, enabled in ((None, True), (rows(row(11)), False)):
            with self.subTest(known=after is not None):
                self.kill.reset_mock()
                gates = iter((True, enabled))
                samples = iter((rows(row(11)), after))
                result = self.reap(lambda: next(samples), sleep=lambda _: None, enabled=lambda: next(gates))
                self.assertEqual(result['known'], after is not None)
                self.assertEqual((result['termed'], result['killed']), (1, 0))
                self.kill.assert_called_once_with(11, signal.SIGTERM)

    def test_term_failure_is_not_escalated(self):
        self.kill.side_effect = PermissionError
        result = self.reap(lambda: rows(row(11)), sleep=lambda _: self.fail('no signal delivered'))
        self.assertEqual((result['termed'], result['killed']), (0, 0))
        self.kill.assert_called_once_with(11, signal.SIGTERM)

    def test_dry_run_signals_nothing(self):
        result = self.reap(lambda: rows(row(11, pgid=os.getpgrp())), dry_run=True)
        self.assertEqual((result['killed'], result['would_kill']), (0, 1))
        self.assertEqual((result['groups'], result['loose']), ([], [11]))
        self.kill.assert_not_called()

    def test_census_reports_without_kill_key(self):
        result = reaper.census(read=lambda: rows(row(11)))
        self.assertNotIn('kill', result)
        self.assertEqual((result['known'], result['rss_kb'], result['orphan_roots_over_grace']), (True, 100, 1))


if __name__ == '__main__':
    unittest.main()
