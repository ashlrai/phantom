/** `ashlr fleet leader-thread` — the fleet-CLI spelling of `phm leader thread`'s merged Leader conversation read. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetLeaderThread } from '../src/cli/fleet-leader-thread.js';
import { runLeaderCli } from '../src/cli/leader.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { readLeaderThread, type LeaderThreadRead } from '../src/core/fleet/leader-thread-merge.js';

// The same journal fixtures leader-thread-merge.test.ts drives the read with.
const HEADING = '## 2026-11-17 09:40 ET (Mason, Phantom desktop) PRIORITY P0\nShip the billing fix\n';
const LINE = '2026-11-17T14:30:00.000Z [src:phone id:phone-1] Is the release green?\n';
const OUTBOX = '# Outbox\n\n## 2026-11-17 10:00 ET\nBilling fix is merging now\n';
const PLAN = '## 2026-11-17 10:05 ET plan\n**Reply for Mason**: "Billing fix is merging now"\n';
const PLAN_ONLY = '## 2026-11-17 11:05 ET plan\n**Reply for Mason**: "Shipped #7877"\n';

const roots: string[] = [];
let runsDir: string;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'fleet-leader-thread-')); roots.push(runsDir);
  mkdirSync(join(runsDir, 'leader'));
  // Both spellings resolve the fleet home from the environment, so the
  // fixture below is the one server-owned root each read sees.
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  vi.stubEnv('PHANTOM_PLAN_LOG', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const leaderDir = (): string => join(runsDir, 'leader');
const write = (name: string, text: string): void => { writeFileSync(join(leaderDir(), name), text); };
const writeAll = (): void => {
  write('MASON-INBOX.md', `${HEADING}\n${LINE}`);
  write('MASON-OUTBOX.md', OUTBOX);
  write('PLAN-LOG.md', PLAN + PLAN_ONLY);
};

function deps() {
  const lines: string[] = []; const errors: string[] = [];
  return { lines, errors, output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

const EMPTY_READ: LeaderThreadRead = {
  schema: 'leader.thread.v1', generatedAt: '2026-11-19T12:00:00.000Z',
  sources: { inbox: 'missing', outbox: 'missing', planLog: 'missing' }, thread: [],
};

it('resolves through the fleet dispatcher and answers --help and -h', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['leader-thread', '--help'])).toBe(0);
    expect(await cmdFleet(['leader-thread', '-h'])).toBe(0);
    // --help wins over every other flag and prints on stdout, exit 0.
    expect(await cmdFleetLeaderThread(['--json', '--help'], { output: s => lines.push(s) })).toBe(0);
    expect(await cmdFleetLeaderThread(['--since', '2', '-h'], { output: s => lines.push(s) })).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet leader-thread');
  expect(typeof cmdFleetLeaderThread).toBe('function');
});

it('prints the merged thread as leader.thread.v1 JSON with dedupe, sources and refs', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderThread(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderThreadRead;
  expect(read.schema).toBe('leader.thread.v1');
  expect(read.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(read.sources).toEqual({ inbox: 'healthy', outbox: 'healthy', planLog: 'healthy' });
  // Oldest first: the two inbox forms, the reply the outbox and plan log both
  // carry shown once (outbox wins), then the plan-log-only reply.
  expect(read.thread.map(e => [e.from, e.channel, e.source, e.text])).toEqual([
    ['mason', 'phone', 'inbox', 'Is the release green?'],
    ['mason', 'desktop', 'inbox', 'Ship the billing fix'],
    ['leader', 'outbox', 'outbox', 'Billing fix is merging now'],
    ['leader', 'plan-log', 'plan-log', 'Shipped #7877'],
  ]);
  expect(read.thread[3]).toMatchObject({ refs: [7877] });
  expect(read.matched).toBeUndefined();
  expect(read.omitted).toBeUndefined();
});

it('slices the merged read by from, channel, contains, window and limit', async () => {
  writeAll();
  const d = deps();
  const texts = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetLeaderThread([...args, '--json'], d), args.join(' ')).toBe(0);
    return (JSON.parse(d.lines.pop()!) as LeaderThreadRead).thread.map(e => e.text);
  };
  expect(await texts(['--from', 'leader'])).toEqual(['Billing fix is merging now', 'Shipped #7877']);
  expect(await texts(['--from', 'mason'])).toEqual(['Is the release green?', 'Ship the billing fix']);
  expect(await texts(['--channel', 'phone'])).toEqual(['Is the release green?']);
  // A reply's channel is the journal it was recorded in.
  expect(await texts(['--channel', 'outbox'])).toEqual(['Billing fix is merging now']);
  expect(await texts(['--channel', 'plan-log'])).toEqual(['Shipped #7877']);
  expect(await texts(['--contains', 'BILLING   fix'])).toEqual(['Ship the billing fix', 'Billing fix is merging now']);
  // [since, before): the 14:30 and 14:40 inbox entries and the 15:00 reply stay,
  // the 16:05 plan-only reply drops.
  expect(await texts(['--before', '2026-11-17T15:30:00.000Z'])).toEqual(['Is the release green?', 'Ship the billing fix', 'Billing fix is merging now']);
  expect(await texts(['--since', '2026-11-17T15:30:00.000Z'])).toEqual(['Shipped #7877']);
  expect(await texts(['--limit', '1'])).toEqual(['Shipped #7877']);
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--limit', '1', '--json'], d)).toBe(0);
  const page = JSON.parse(d.lines.pop()!) as LeaderThreadRead;
  expect(page.thread).toHaveLength(1);
  expect(page.matched).toBe(4);
  expect(page.omitted).toBe(3);
});

it('prints the plain lines by default and the matched/omitted footer under --limit', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderThread([], d)).toBe(0);
  const plain = d.lines.join('\n');
  expect(plain).toContain('Owner (phone)');
  expect(plain).toContain('Owner (desktop)');
  expect(plain).toContain('Leader (outbox)');
  expect(plain).toContain('Leader (plan-log)');
  expect(plain).toContain('[#7877]');
  expect(plain).not.toContain('matched=');
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--limit', '1'], d)).toBe(0);
  expect(d.lines.at(-1)).toBe('matched=4 omitted=3');
});

it('frames the merged read as bounded untrusted data under --frame', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderThread(['--frame', 'claude'], d)).toBe(0);
  const framed = d.lines[0] ?? '';
  expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
  expect(framed).toContain('Is the release green?');
  expect(framed).toContain('Billing fix is merging now');
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--frame', 'codex', '--json'], d)).toBe(0);
  const view = JSON.parse(d.lines[0]!) as { schema: string; framed?: string; thread: unknown[] };
  expect(view.schema).toBe('leader.thread.v1');
  expect(view.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(view.framed).toContain('Billing fix is merging now');
  expect(view.thread).toHaveLength(4);
});

it('prints No messages yet. on an empty home and names an unreadable journal instead of inventing empty', async () => {
  const d = deps();
  expect(await cmdFleetLeaderThread([], d)).toBe(0);
  expect(d.lines).toEqual(['No messages yet.']);
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--json'], d)).toBe(0);
  expect(JSON.parse(d.lines.pop()!)).toMatchObject({
    schema: 'leader.thread.v1', thread: [],
    sources: { inbox: 'missing', outbox: 'missing', planLog: 'missing' },
  });
  // A directory where the journal file belongs fails the read: the source is
  // 'unknown' and the plain read names it — never an invented complete view.
  mkdirSync(join(leaderDir(), 'MASON-INBOX.md'));
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderThreadRead;
  expect(read.sources.inbox).toBe('unknown');
  expect(read.windowed).toBeUndefined();
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread([], d)).toBe(0);
  expect(d.lines).toContain('(inbox could not be read)');
  expect(d.lines.join('\n')).not.toContain('windowed:');
});

it('marks a tail-truncated journal under windowed and prints the coverage', async () => {
  // One ignored filler line pushes the inbox past the 256 KiB tail window.
  write('MASON-INBOX.md', `${'x'.repeat(270 * 1024)}\n${LINE}`);
  write('PLAN-LOG.md', PLAN);
  const d = deps();
  expect(await cmdFleetLeaderThread(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderThreadRead;
  expect(read.sources).toEqual({ inbox: 'healthy', outbox: 'missing', planLog: 'healthy' });
  expect(read.windowed).toEqual(['inbox']);
  d.lines.length = 0;
  expect(await cmdFleetLeaderThread(['--limit', '1'], d)).toBe(0);
  const out = d.lines.join('\n');
  expect(out).toContain('windowed: inbox journal tail-truncated');
  expect(out).toContain('matched=2 omitted=1');
});

it('passes only the validated read options to the shared read — no caller root or clock', async () => {
  const seen: Array<Parameters<typeof readLeaderThread>[0]> = [];
  const d = {
    ...deps(),
    read: async (opts: Parameters<typeof readLeaderThread>[0]) => {
      seen.push(opts);
      return EMPTY_READ;
    },
  };
  expect(await cmdFleetLeaderThread(['--since', '2', '--from', 'leader', '--limit', '5'], d)).toBe(0);
  expect(seen).toEqual([{ sinceHours: 2, from: 'leader', limit: 5 }]);
  // A view filter was passed, so the empty page says so instead of "yet".
  expect(d.lines).toEqual(['No messages matching the filters.']);
});

it('renders byte-identical output to `phm leader thread` over the same fixture', async () => {
  writeAll();
  // Pin the clock so generatedAt — the one field that legitimately differs
  // between two reads — is identical too: full byte parity, JSON included.
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-11-19T12:00:00Z'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const args of [
    [], ['--json'], ['--text'], ['--limit', '1'], ['--limit', '1', '--json'],
    ['--since', '48'], ['--since', '2026-11-17T15:00:00.000Z'],
    ['--before', '2026-11-17T15:30:00.000Z'],
    ['--since', '2026-11-17T14:00:00Z', '--before', '2026-11-17T16:00:00Z'],
    ['--from', 'leader'], ['--from', 'mason'], ['--channel', 'phone'], ['--channel', 'plan-log'],
    ['--contains', 'billing'], ['--contains', 'absent-needle'],
    ['--frame', 'claude'], ['--frame', 'grok', '--json'],
  ]) {
    const commsLines: string[] = [];
    log.mockClear();
    const commsCode = await runLeaderCli(['thread', ...args]);
    commsLines.push(...log.mock.calls.map(call => String(call[0])));
    const d = deps();
    const fleetCode = await cmdFleetLeaderThread(args, d);
    expect(fleetCode, args.join(' ')).toBe(commsCode);
    expect(d.lines, args.join(' ')).toEqual(commsLines);
  }
  expect(err).not.toHaveBeenCalled();
});

it('rejects unknown, duplicate, stray and malformed arguments', async () => {
  const d = deps();
  for (const args of [
    ['extra'], ['--bogus'], ['--json', '--json'], ['--json', '--text'], ['--channel=phone'],
    ['--since'], ['--since', 'abc'], ['--since', '0'], ['--before', 'abc'],
    ['--limit'], ['--limit', '0'], ['--limit', 'x'], ['--limit', '10000'],
    ['--from', 'owner'], ['--from'], ['--channel', 'Two Words'], ['--channel'],
    ['--contains', ''], ['--contains', '--json'], ['--contains', 'x'.repeat(513)],
    ['--frame'], ['--frame', 'emacs'], ['--frame', 'claude', '--frame', 'devin'],
    // --legacy and --follow read the Leader's own session thread on the
    // `phm leader thread` spelling — unknown tokens here, never a silent
    // route to a different surface.
    ['--legacy'], ['--follow'], ['--legacy', '--follow'],
  ]) {
    expect(await cmdFleetLeaderThread(args, d), args.join(' ')).toBe(2);
  }
  expect(d.lines).toEqual([]);
  expect(d.errors.every(line => line.includes('Usage: ashlr fleet leader-thread'))).toBe(true);
});
