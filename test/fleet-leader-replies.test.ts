/** `ashlr fleet leader-replies` — the fleet-CLI spelling of `phm leader replies`'s ranked replies read. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetLeaderReplies } from '../src/cli/fleet-leader-replies.js';
import { runLeaderCli } from '../src/cli/leader.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { readLeaderReplies, type LeaderRepliesV1 } from '../src/core/fleet/mason-outbox.js';

// The same journal fixtures leader-outbox-planlog-fallback.test.ts drives
// the read with: dated "**Reply for Mason**" plan-log entries plus a
// MASON-OUTBOX "## " reply beside the plan log.
const PLAN = [
  '## 2026-11-17 09:00 ET',
  '**Reply for Mason**',
  'First answer',
  '',
  '## 2026-11-17 10:00 ET',
  '**Reply for Mason**',
  'Second answer about billing',
  '',
  '## 2026-11-17 11:00 ET',
  'A planning note with no reply',
  '',
].join('\n');
const OUTBOX = '## 2026-11-17 10:30 ET\nOutbox reply text\n';

const roots: string[] = [];
let runsDir: string;
beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'fleet-leader-replies-')); roots.push(runsDir);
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
  write('PLAN-LOG.md', PLAN);
  write('MASON-OUTBOX.md', OUTBOX);
};

function deps() {
  const lines: string[] = []; const errors: string[] = [];
  return { lines, errors, output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

const EMPTY_READ: LeaderRepliesV1 = {
  schema: 'leader.replies.v1', version: 1,
  sourceState: 'healthy', replies: [], entries: [],
};

it('resolves through the fleet dispatcher and answers --help and -h', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['leader-replies', '--help'])).toBe(0);
    expect(await cmdFleet(['leader-replies', '-h'])).toBe(0);
    // --help wins over every other flag and prints on stdout, exit 0.
    expect(await cmdFleetLeaderReplies(['--json', '--help'], { output: s => lines.push(s) })).toBe(0);
    expect(await cmdFleetLeaderReplies(['--limit', '2', '-h'], { output: s => lines.push(s) })).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet leader-replies');
  expect(typeof cmdFleetLeaderReplies).toBe('function');
});

it('prints the ranked replies as leader.replies.v1 JSON with sources, entries and dedupe', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(0);
  const read = JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  expect(read.schema).toBe('leader.replies.v1');
  expect(read.sourceState).toBe('healthy');
  // Newest first across both journals: the 10:30 outbox reply, then the two
  // dated plan-log replies — identical text once, each capped at 1,200.
  expect(read.replies.map(r => [r.at, r.source, r.text])).toEqual([
    ['2026-11-17 10:30', 'outbox', 'Outbox reply text\nET'],
    ['2026-11-17 10:00', 'plan-log', 'Second answer about billing'],
    ['2026-11-17 09:00', 'plan-log', 'First answer'],
  ]);
  // entries is the dated plan-log slice newest first, with stable plan- ids.
  expect(read.entries.map(e => [e.at, e.text, e.id])).toEqual([
    ['2026-11-17 10:00', 'Second answer about billing', expect.stringMatching(/^plan-[0-9a-f]{16}$/)],
    ['2026-11-17 09:00', 'First answer', expect.stringMatching(/^plan-[0-9a-f]{16}$/)],
  ]);
  expect(read.filtered).toBeUndefined();
  expect(read.windowed).toBeUndefined();
});

it('slices the read by limit, contains and the [since, before) window', async () => {
  writeAll();
  const d = deps();
  const read = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetLeaderReplies([...args, '--json'], d), args.join(' ')).toBe(0);
    return JSON.parse(d.lines.pop()!) as LeaderRepliesV1;
  };
  expect((await read(['--limit', '1'])).replies.map(r => r.text)).toEqual(['Outbox reply text\nET']);
  expect((await read(['--contains', 'BILLING'])).replies.map(r => r.text)).toEqual(['Second answer about billing']);
  expect((await read(['--contains', 'absent-needle'])).replies).toEqual([]);
  // [since, before): 10:30 ET is 15:30Z — since keeps it (inclusive), before drops it (exclusive).
  const since = await read(['--since', '2026-11-17T15:30:00.000Z']);
  expect(since.replies.map(r => r.source)).toEqual(['outbox']);
  expect(since.filtered).toEqual({ replies: { matched: 1, omitted: 0 }, entries: { matched: 0, omitted: 0 } });
  const before = await read(['--before', '2026-11-17T15:30:00.000Z']);
  expect(before.replies.map(r => r.source)).toEqual(['plan-log', 'plan-log']);
  expect(before.entries.map(e => e.at)).toEqual(['2026-11-17 10:00', '2026-11-17 09:00']);
  const windowed = await read(['--since', '2026-11-17T14:00:00.000Z', '--before', '2026-11-17T16:00:00.000Z']);
  expect(windowed.replies).toHaveLength(3);
  expect(windowed.filtered?.replies).toEqual({ matched: 3, omitted: 0 });
});

it('prints the plain reply lines by default and the reason line when the journal answers nothing', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderReplies([], d)).toBe(0);
  // The human read lists the dated plan-log entries newest first — the
  // same leaderRepliesLines `phm leader replies` prints.
  expect(d.lines).toEqual(['2026-11-17 10:00  Second answer about billing\n2026-11-17 09:00  First answer']);
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--limit', '1'], d)).toBe(0);
  expect(d.lines).toEqual(['2026-11-17 10:00  Second answer about billing']);
});

it('frames the reply lines as bounded untrusted data under --frame', async () => {
  writeAll();
  const d = deps();
  expect(await cmdFleetLeaderReplies(['--frame', 'claude'], d)).toBe(0);
  const framed = d.lines[0] ?? '';
  expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
  expect(framed).toContain('Second answer about billing');
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--frame', 'codex', '--json'], d)).toBe(0);
  const view = JSON.parse(d.lines[0]!) as { schema: string; framed?: string; entries: unknown[] };
  expect(view.schema).toBe('leader.replies.v1');
  expect(view.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(view.framed).toContain('Second answer about billing');
  expect(view.entries).toHaveLength(2);
});

it('prints No replies yet. on an empty home and names an unreadable plan log instead of inventing empty', async () => {
  const d = deps();
  expect(await cmdFleetLeaderReplies([], d)).toBe(0);
  expect(d.lines.join('\n')).toContain('No PLAN-LOG file');
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(0);
  expect(JSON.parse(d.lines.pop()!)).toMatchObject({
    schema: 'leader.replies.v1', sourceState: 'missing', replies: [], entries: [],
  });
  // A directory where the plan log file belongs fails the read: the source
  // is 'unknown', plain and framed exit 1 — never an invented reply list.
  mkdirSync(join(leaderDir(), 'PLAN-LOG.md'));
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies([], d)).toBe(1);
  expect(d.lines.join('\n')).toContain('Could not read the PLAN-LOG');
  d.lines.length = 0;
  expect(await cmdFleetLeaderReplies(['--json'], d)).toBe(1);
  expect(JSON.parse(d.lines.pop()!)).toMatchObject({ sourceState: 'unknown', replies: [], entries: [] });
});

it('passes only the validated read options to the shared read — no caller file, root or clock', async () => {
  const seen: Array<Parameters<typeof readLeaderReplies>[0]> = [];
  const d = {
    ...deps(),
    read: async (opts: Parameters<typeof readLeaderReplies>[0]) => {
      seen.push(opts);
      return EMPTY_READ;
    },
  };
  expect(await cmdFleetLeaderReplies(['--limit', '5', '--contains', 'billing', '--since', '2h'], d)).toBe(0);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ limit: 5 });
  expect(seen[0]!.filter?.contains).toBe('billing');
  expect(typeof seen[0]!.filter?.sinceMs).toBe('number');
  // Only the validated read options reach the read — no file, runsDir,
  // root, cwd or clock key ever does.
  const opts = seen[0] as Record<string, unknown>;
  expect(Object.keys(opts).every(key => ['limit', 'planLog', 'filter'].includes(key))).toBe(true);
  expect(d.lines).toEqual(['No replies yet.']);
});

it('renders byte-identical output to `phm leader replies` over the same fixture', async () => {
  writeAll();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const args of [
    [], ['--json'], ['--limit', '1'], ['--limit', '1', '--json'], ['--limit', '200'],
    ['--contains', 'billing'], ['--contains', 'absent-needle'], ['--contains', 'Second   ANSWER'],
    ['--since', '2026-11-17T15:30:00.000Z'], ['--before', '2026-11-17T15:30:00.000Z'],
    ['--since', '2026-11-17T14:00:00.000Z', '--before', '2026-11-17T16:00:00.000Z'],
    ['--frame', 'claude'], ['--frame', 'grok', '--json'],
  ]) {
    const commsLines: string[] = [];
    log.mockClear();
    const commsCode = await runLeaderCli(['replies', ...args]);
    commsLines.push(...log.mock.calls.map(call => String(call[0])));
    const d = deps();
    const fleetCode = await cmdFleetLeaderReplies(args, d);
    expect(fleetCode, args.join(' ')).toBe(commsCode);
    expect(d.lines, args.join(' ')).toEqual(commsLines);
  }
  expect(err).not.toHaveBeenCalled();
});

it('rejects unknown, duplicate, stray and malformed arguments — including --file and sync', async () => {
  const d = deps();
  for (const args of [
    ['extra'], ['sync'], ['--json', 'sync'], ['sync', '--json'], ['--bogus'], ['--json', '--json'],
    // --file retargets the journal and `sync` writes — both stay on the
    // `phm leader replies` spelling, so they are stray tokens here.
    ['--file', 'x.md'], ['--file'], ['--file', join(runsDir, 'leader', 'PLAN-LOG.md')],
    ['--limit'], ['--limit', '0'], ['--limit', 'x'], ['--limit', '201'], ['--limit', '1000'],
    ['--limit', '5', '--limit', '3'], ['--limit=5'],
    ['--contains', ''], ['--contains', '--json'], ['--contains', 'x'.repeat(513)],
    ['--since'], ['--since', 'abc'], ['--before', 'abc'],
    ['--frame'], ['--frame', 'emacs'], ['--frame', 'claude', '--frame', 'devin'],
  ]) {
    expect(await cmdFleetLeaderReplies(args, d), args.join(' ')).toBe(2);
  }
  expect(d.lines).toEqual([]);
  expect(d.errors.every(line => line.includes('Usage: ashlr fleet leader-replies'))).toBe(true);
});
