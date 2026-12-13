/** `ashlr fleet leader-replies` — the fleet-CLI spelling of `phm leader replies`'s ranked leader-replies read. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetLeaderReplies } from '../src/cli/fleet-leader-replies.js';
import { runLeaderCli } from '../src/cli/leader.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { LEADER_REPLIES_TAIL_BYTES, type LeaderRepliesFilter, type LeaderRepliesV1 } from '../src/core/fleet/mason-outbox.js';

const MARK = '**Reply for Mason** (for OUTBOXFALLBACK to copy):';
const pass = (time: string, reply: string) => `## 2026-11-17 ~${time} ET (leader on fake-host)\n- checked the queue\n${MARK} ${reply}\n`;
const PLAN = pass('09:00', '"Queue is moving."') + pass('10:00', '"Main is green."') + pass('11:00', '"Shipped #7877."');
const OUTBOX = '## 2026-11-17T15:30:00Z\nOutbox-only reply here\n';

const roots: string[] = [];
let runsDir: string;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'fleet-leader-replies-')); roots.push(runsDir);
  mkdirSync(join(runsDir, 'leader'));
  // Both spellings resolve the plan log from the environment and config
  // exactly as production does, so the fixture below is the one
  // server-owned root each read sees.
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  vi.stubEnv('PHANTOM_PLAN_LOG', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const leaderDir = (): string => join(runsDir, 'leader');
const write = (name: string, text: string): void => { writeFileSync(join(leaderDir(), name), text); };
const writeAll = (): void => {
  write('PLAN-LOG.md', PLAN);
  write('MASON-OUTBOX.md', OUTBOX);
};

function deps() {
  const lines: string[] = []; const errors: string[] = [];
  return { lines, errors, output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

it('resolves through the fleet dispatcher and answers --help and -h', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['leader-replies', '--help'])).toBe(0);
    expect(await cmdFleet(['leader-replies', '-h'])).toBe(0);
    // --help wins over every other flag and prints on stdout, exit 0.
    expect(await cmdFleetLeaderReplies(['--json', '--help'], { output: s => lines.push(s) })).toBe(0);
    expect(await cmdFleetLeaderReplies(['--limit', '5', '-h'], { output: s => lines.push(s) })).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet leader-replies');
  expect(typeof cmdFleetLeaderReplies).toBe('function');
});

it('prints the leader.replies.v1 JSON with the merged digest, dated entries and sources', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  expect(read.schema).toBe('leader.replies.v1');
  expect(read.version).toBe(1);
  expect(read.sourceState).toBe('healthy');
  // replies merges the outbox and plan log newest-first, identical text once.
  expect(read.replies.map(r => [r.at, r.text, r.source])).toEqual([
    ['2026-11-17 11:00', 'Shipped #7877.', 'plan-log'],
    ['2026-11-17T15:30:00Z', 'Outbox-only reply here', 'outbox'],
    ['2026-11-17 10:00', 'Main is green.', 'plan-log'],
    ['2026-11-17 09:00', 'Queue is moving.', 'plan-log'],
  ]);
  // entries keeps the dated plan-log replies newest-first with stable ids.
  expect(read.entries.map(e => [e.at, e.text])).toEqual([
    ['2026-11-17 11:00', 'Shipped #7877.'],
    ['2026-11-17 10:00', 'Main is green.'],
    ['2026-11-17 09:00', 'Queue is moving.'],
  ]);
  expect(read.entries[0]!.id).toMatch(/^plan-[0-9a-f]{16}$/);
  expect(read.filtered).toBeUndefined();
  expect(read.windowed).toBeUndefined();
});

it('narrows both projections by contains, the [since, before) window and limit', async () => {
  writeAll();
  const d = deps();
  const read = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetLeaderReplies([...args, '--json'], d), args.join(' ')).toBe(0);
    return JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  };
  const contained = await read(['--contains', 'SHIPPED   #7877']);
  expect(contained.replies.map(r => r.text)).toEqual(['Shipped #7877.']);
  expect(contained.entries.map(e => e.text)).toEqual(['Shipped #7877.']);
  expect(contained.filtered).toEqual({
    replies: { matched: 1, omitted: 0 },
    entries: { matched: 1, omitted: 0 },
  });
  // [since, before): 11:00 and 10:30 ET (15:30Z boundary excluded by before).
  const windowed = await read(['--since', '2026-11-17T15:30:00.000Z']);
  expect(windowed.replies.map(r => r.text)).toEqual(['Shipped #7877.', 'Outbox-only reply here']);
  expect(windowed.entries.map(e => e.text)).toEqual(['Shipped #7877.']);
  const before = await read(['--before', '2026-11-17T15:30:00.000Z']);
  expect(before.replies.map(r => r.text)).toEqual(['Main is green.', 'Queue is moving.']);
  expect(before.entries.map(e => e.text)).toEqual(['Main is green.', 'Queue is moving.']);
  // A bounded window drops the reply whose time cannot be read, --contains alone keeps it.
  write('PLAN-LOG.md', `${MARK} "No clock here."\n` + PLAN);
  const undated = await read(['--contains', 'clock']);
  expect(undated.replies.map(r => r.text)).toEqual(['No clock here.']);
  const bounded = await read(['--since', '2020-01-01T00:00:00.000Z', '--contains', 'clock']);
  expect(bounded.replies).toEqual([]);
  expect(bounded.filtered?.replies).toEqual({ matched: 0, omitted: 0 });
  // --limit slices the filtered match set and reports the honest pair.
  const page = await read(['--limit', '1', '--contains', 'e']);
  expect(page.replies).toHaveLength(1);
  expect(page.filtered!.replies.matched).toBeGreaterThan(1);
  expect(page.filtered!.replies.omitted).toBe(page.filtered!.replies.matched - 1);
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--limit', '1', '--json'], d)).toBe(0);
  const unfiltered = JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  expect(unfiltered.replies).toHaveLength(1);
  expect(unfiltered.filtered).toBeUndefined();
});

it('prints the plain reply lines by default and frames them as bounded untrusted data under --frame', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderReplies([], d)).toBe(0);
  // The plain read prints the dated plan-log entries as one joined block —
  // one output call, newest first.
  expect(d.lines).toEqual([
    '2026-11-17 11:00  Shipped #7877.\n' +
    '2026-11-17 10:00  Main is green.\n' +
    '2026-11-17 09:00  Queue is moving.',
  ]);
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--frame', 'claude'], d)).toBe(0);
  const framed = d.lines[0] ?? '';
  expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
  expect(framed).toContain('Shipped #7877.');
  expect(framed).not.toContain('Outbox-only reply here');
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--frame', 'codex', '--json'], d)).toBe(0);
  const view = JSON.parse(d.lines[0]!) as { schema: string; framed?: string; replies: unknown[] };
  expect(view.schema).toBe('leader.replies.v1');
  expect(view.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(view.replies).toHaveLength(4);
});

it('prints No replies yet. on an empty home and names an unreadable plan log instead of inventing empty', async () => {
  const d = deps();
  expect(await cmdFleetLeaderReplies([], d)).toBe(0);
  expect(d.lines[0]).toContain('No PLAN-LOG file at');
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(0);
  expect(JSON.parse(d.lines.pop()!)).toMatchObject({
    schema: 'leader.replies.v1', sourceState: 'missing', replies: [], entries: [],
  });
  // A directory where the plan log file belongs fails the read: the source
  // is 'unknown', the exit is 1 and the reason is named — never an invented
  // empty or complete reply list.
  mkdirSync(join(leaderDir(), 'PLAN-LOG.md'));
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(1);
  expect(JSON.parse(d.lines.pop()!)).toMatchObject({ sourceState: 'unknown', replies: [], entries: [] });
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies([], d)).toBe(1);
  // The named reason is the read's own output line — stdout, not a usage error.
  expect(d.lines[0]).toContain('Could not read the PLAN-LOG at');
  expect(d.errors).toEqual([]);
});

it('marks a tail-truncated journal under windowed', async () => {
  write('PLAN-LOG.md', `${'x'.repeat(LEADER_REPLIES_TAIL_BYTES + 1024)}\n` + PLAN);
  const d = deps();
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  expect(read.sourceState).toBe('healthy');
  expect(read.windowed).toBe(true);
});

it('passes only the validated read options to the shared read — no caller file, path or clock', async () => {
  type ReadOpts = { limit?: number; file?: string; planLog?: string; filter?: LeaderRepliesFilter };
  const seen: ReadOpts[] = [];
  const d = {
    ...deps(),
    planLog: '/server/owned/PLAN-LOG.md',
    read: async (opts: ReadOpts = {}) => {
      seen.push(opts);
      return { schema: 'leader.replies.v1', version: 1, sourceState: 'healthy', replies: [], entries: [] } as LeaderRepliesV1;
    },
  };
  expect(await cmdFleetLeaderReplies(['--limit', '5', '--contains', 'green', '--since', '2h'], d)).toBe(0);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ limit: 5, planLog: '/server/owned/PLAN-LOG.md' });
  expect(seen[0]!.filter).toMatchObject({ contains: 'green' });
  expect(typeof seen[0]!.filter?.sinceMs).toBe('number');
  // The fleet surface never carries a caller file/path key — the plan-log
  // path stays server-owned like both MCP tools keep it.
  expect(seen[0]).not.toHaveProperty('file');
  expect(seen[0]).not.toHaveProperty('root');
  expect(seen[0]).not.toHaveProperty('cwd');
});

it('renders byte-identical output to `phm leader replies` over the same fixture', async () => {
  writeAll();
  for (const args of [
    [], ['--json'], ['--limit', '1'], ['--limit', '1', '--json'], ['--limit', '200'],
    ['--contains', 'green'], ['--contains', 'absent-needle'], ['--contains', 'OUTBOX'],
    ['--since', '2026-11-17T15:30:00.000Z'], ['--before', '2026-11-17T15:30:00.000Z'],
    ['--since', '2h'], ['--before', '1d'], ['--since', '2026-11-17T14:00:00Z', '--before', '2026-11-17T16:00:00Z'],
    ['--limit', '2', '--contains', 'e'], ['--frame', 'claude'], ['--frame', 'grok', '--json'],
    ['--json', '--limit', '2'], ['--contains', 'the', '--json'],
  ]) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const commsLines: string[] = [];
    const commsCode = await runLeaderCli(['replies', ...args]);
    commsLines.push(...log.mock.calls.map(call => String(call[0])));
    log.mockRestore(); err.mockRestore();
    const d = deps();
    const fleetCode = await cmdFleetLeaderReplies(args, d);
    expect(fleetCode, args.join(' ')).toBe(commsCode);
    expect(d.lines, args.join(' ')).toEqual(commsLines);
    expect(d.errors, args.join(' ')).toEqual([]);
  }
});

it('rejects unknown, duplicate, stray and malformed arguments — including --file and sync', async () => {
  const d = deps();
  for (const args of [
    ['extra'], ['--bogus'], ['--json', '--json'], ['--limit=5'], ['--channel', 'x'],
    // --file and the sync write stay on the `phm leader replies` spelling —
    // the fleet surface keeps the plan-log path server-owned and read-only.
    ['--file', 'x'], ['--file'], ['sync'], ['--json', 'sync'], ['sync', '--json'],
    ['--limit'], ['--limit', '0'], ['--limit', '201'], ['--limit', 'x'], ['--limit', '--json'],
    ['--contains'], ['--contains', ''], ['--contains', '--json'], ['--contains', 'x'.repeat(513)],
    ['--since'], ['--since', 'abc'], ['--before', 'abc'], ['--before'],
    ['--frame'], ['--frame', 'emacs'], ['--frame', 'claude', '--frame', 'devin'], ['--frame', '--json'],
  ]) {
    expect(await cmdFleetLeaderReplies(args, d), args.join(' ')).toBe(2);
  }
  expect(d.lines).toEqual([]);
  expect(d.errors.every(line => line.includes('Usage: ashlr fleet leader-replies'))).toBe(true);
});

it('keeps `phm leader replies` rejecting the same malformed arguments', async () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const args of [
      ['extra'], ['--bogus'], ['--json', '--json'], ['--limit=5'],
      ['--limit'], ['--limit', '0'], ['--limit', '201'], ['--limit', 'x'],
      ['--contains'], ['--contains', ''], ['--contains', '--json'],
      ['--since'], ['--since', 'abc'], ['--before', 'abc'],
      ['--frame'], ['--frame', 'emacs'], ['--frame', 'claude', '--frame', 'devin'],
      // sync still refuses the read filters and --file on the phm spelling.
      ['sync', '--limit', '5'], ['sync', '--contains', 'x'], ['sync', '--file', 'x'], ['sync', '--frame', 'claude'],
    ]) {
      expect(await runLeaderCli(['replies', ...args]), args.join(' ')).toBe(2);
    }
  } finally { log.mockRestore(); err.mockRestore(); }
});
