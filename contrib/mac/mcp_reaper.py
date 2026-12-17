"""Measure known MCP servers and signal stale, same-user launchd orphans."""
import argparse
import ctypes
import json
import os
import re
import signal
import sys
import time

import process_snapshot

GRACE_SECONDS = 120
TERM_WAIT_SECONDS = 10
SERVERS = {
    'phantom-secrets-mcp', 'phantom-mcp', 'context7-mcp', 'lexicon-mcp',
    'ashlr-stack-mcp', 'locus-mcp', 'ashlr-mcp',
}
GATEWAYS = {'ashlr', 'phm', 'phantom'}
GATEWAY_MODES = {'mcp', 'mcp --lazy', 'mcp run', 'mcp run --lazy', 'mcp fleet', 'mcp context', 'mcp docs'}
LAUNCHERS = {'npm', 'npx', 'node', 'bun', 'sh', 'bash', 'zsh'}
INTERACTIVE = {'grok bot', 'grokbot', 'chatgpt', 'codex', 'claude', 'cursor', 'robloxstudio'}
ETIME = re.compile(r'^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$')
FIELDS = 'pid=,ppid=,pgid=,uid=,tty=,etime=,rss=,lstart='
ROW = re.compile(r'\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(.{24})\s+(\S.*?)\s*')


def parse_etime(text):
    """Convert ps etime ([[dd-]hh:]mm:ss) to seconds, or None if malformed."""
    match = ETIME.fullmatch(text)
    if match is None:
        return None
    days, hours, minutes, seconds = (int(value or 0) for value in match.groups())
    return ((days * 24 + hours) * 60 + minutes) * 60 + seconds


def parse_rows(text):
    rows = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        match = ROW.fullmatch(line)
        if match is None:
            return None
        pid, ppid, pgid, uid, tty, elapsed, rss, start, command = match.groups()
        age = parse_etime(elapsed)
        if age is None or int(pid) in rows:
            return None
        rows[int(pid)] = {'ppid': int(ppid), 'pgid': int(pgid), 'uid': int(uid), 'tty': tty,
                          'age': age, 'rss_kb': int(rss), 'start': start, 'command': command}
    return rows


def _package(token):
    return os.path.basename(token).split('@', 1)[0]


def _server_command(parts):
    if not parts:
        return False
    name = os.path.basename(parts[0])
    return _package(parts[0]) in SERVERS or (name in GATEWAYS and ' '.join(parts[1:]) in GATEWAY_MODES)


def is_mcp(row):
    parts = row['command'].split()
    if not parts:
        return False
    name = os.path.basename(parts[0])
    args = parts[1:]
    if _server_command(parts):
        return True
    if name in {'node', 'bun'} and args:
        script = args[0]
        packages = re.findall(r'/node_modules/(?:@[^/]+/)?([^/]+)/', script)
        if script.endswith('/@ashlr/phantom/dist/cli/index.js'):
            return _server_command(['ashlr', *args[1:]])
        return _server_command(args) or any(package in SERVERS for package in packages)
    if name in {'sh', 'bash', 'zsh'}:
        return args[:1] == ['-c'] and _server_command(args[1:])
    if name == 'npm':
        if args[:1] != ['exec']:
            return False
        args = args[1:]
    elif name != 'npx':
        return False
    arguments = iter(args)
    for arg in arguments:
        if arg in {'-y', '--yes', '--'}:
            continue
        if arg in {'-p', '--package'}:
            next(arguments, None)
            continue
        if arg.startswith('--package='):
            continue
        return _server_command([arg, *arguments])
    return False


def _interactive(command):
    # Also cover helpers inside app bundles and renamed copies of an app.
    return '.app/' in command.casefold() or os.path.basename(command).casefold() in INTERACTIVE


def _responsible_pid():
    if sys.platform != 'darwin':
        return lambda pid: pid
    # Darwin retains responsibility across reparenting and setsid(). This
    # symbol is optional on macOS, so loss of the probe disables signaling.
    try:
        read = ctypes.CDLL(None).responsibility_get_pid_responsible_for_pid
    except AttributeError:
        return lambda _pid: -1
    read.argtypes = (ctypes.c_int,)
    read.restype = ctypes.c_int
    return read


def _eligible(pid, row, grace):
    return (pid > 1 and row['ppid'] == 1 and row['uid'] == os.geteuid() and
            row['tty'] in {'?', '??', '-'} and row['age'] > grace)


def _protected(pid, rows, responsible, app_groups):
    if rows[pid]['pgid'] in app_groups or _interactive(rows[pid]['command']):
        return True
    owner = responsible(pid)
    if owner in (1, pid):
        return False
    seen = set()
    while owner > 1 and owner in rows and owner not in seen:
        row = rows[owner]
        if _interactive(row['command']) or row['pgid'] in app_groups:
            return True
        seen.add(owner)
        owner = row['ppid']
    return owner != 1


def analyse(rows, grace=GRACE_SECONDS, responsible=lambda pid: pid):
    mcp = {pid for pid, row in rows.items() if is_mcp(row)}
    roots = {pid for pid in mcp if rows[pid]['ppid'] not in mcp}
    orphans = sorted(pid for pid in roots if rows[pid]['ppid'] == 1)
    app_groups = {row['pgid'] for row in rows.values() if _interactive(row['command'])}
    kill = [pid for pid in orphans if _eligible(pid, rows[pid], grace) and
            not _protected(pid, rows, responsible, app_groups)]
    return {
        'mcp_processes': len(mcp),
        'npm_exec_processes': sum(os.path.basename(rows[pid]['command'].split()[0]) in {'npm', 'npx'} for pid in mcp),
        'rss_kb': sum(rows[pid]['rss_kb'] for pid in mcp),
        'roots': len(roots),
        'orphan_roots': len(orphans),
        'orphan_roots_over_grace': sum(rows[pid]['age'] > grace for pid in orphans),
        'oldest_orphan_age': max((rows[pid]['age'] for pid in orphans), default=0),
        'kill': kill,
    }


def _identity(row):
    return (row['start'], row['uid'], row['pgid'])


def snapshot(timeout=3, orphan_only=False, grace=GRACE_SECONDS):
    """Read full argv only for possible MCP executables."""
    try:
        done = process_snapshot._bounded(['ps', '-ww', '-axo', FIELDS + ',comm='], timeout)
        rows = parse_rows(done.stdout) if not done.returncode else None
        if not rows:
            return None
        targets = [str(pid) for pid, row in rows.items()
                   if (not orphan_only or _eligible(pid, row, grace))
                   and os.path.basename(row['command']) in LAUNCHERS | GATEWAYS | SERVERS
                   and not _interactive(row['command'])]
        if not targets:
            return rows
        done = process_snapshot._bounded(
            ['ps', '-ww', '-p', ','.join(targets), '-o', FIELDS + ',command='], timeout)
        commands = parse_rows(done.stdout) if done.returncode in (0, 1) else None
        if commands is None:
            return None
        for target in targets:
            pid = int(target)
            if pid in commands and _identity(commands[pid]) == _identity(rows[pid]):
                rows[pid] = commands[pid]
            else:
                # A bare comm can be an allowlisted server name. Never signal
                # it without the second sample of ancestry and start time.
                rows[pid]['command'] = ''
        return rows
    except (OSError, UnicodeError):
        return None


def _signal(pids, sig):
    sent = []
    for pid in pids:
        try:
            os.kill(pid, sig)
        except OSError:
            continue
        sent.append(pid)
    return sent


def reap(grace=GRACE_SECONDS, dry_run=False, *, read=None, sleep=time.sleep, responsible=None,
         enabled=lambda: True, on_signal=lambda sig, count: None):
    read = read or (lambda: snapshot(orphan_only=True, grace=grace))
    responsible = responsible or _responsible_pid()
    rows = read()
    if rows is None:
        return {'known': False, 'killed': 0}
    report = analyse(rows, grace, responsible)
    candidates = report.pop('kill')
    report.update(known=True, killed=0, termed=0, would_kill=len(candidates),
                  groups=[], loose=candidates)
    if dry_run or not candidates or not enabled():
        return report
    termed = _signal(candidates, signal.SIGTERM)
    report['termed'] = len(termed)
    if not termed:
        return report
    on_signal(signal.SIGTERM, len(termed))
    sleep(TERM_WAIT_SECONDS)
    after = read()
    if after is None:
        report['known'] = False
    elif enabled():
        eligible = set(analyse(after, grace, responsible)['kill'])
        killed = _signal((pid for pid in termed if pid in eligible and
                          _identity(rows[pid]) == _identity(after[pid])), signal.SIGKILL)
        report['killed'] = len(killed)
        if killed:
            on_signal(signal.SIGKILL, len(killed))
    return report


def census(read=snapshot):
    rows = read()
    if rows is None:
        return {'known': False}
    report = analyse(rows)
    report.pop('kill')
    report['known'] = True
    return report


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('action', choices=('census', 'reap'))
    ap.add_argument('--grace', type=int, default=GRACE_SECONDS)
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args(argv)
    if args.grace < 0:
        ap.error('--grace must be nonnegative')
    report = census() if args.action == 'census' else reap(args.grace, args.dry_run, read=snapshot)
    if args.json:
        print(json.dumps(report, sort_keys=True))
    else:
        print(' '.join(f'{k}={v}' for k, v in sorted(report.items())))
    return 0 if report.get('known') else 3


if __name__ == '__main__':
    sys.exit(main())
