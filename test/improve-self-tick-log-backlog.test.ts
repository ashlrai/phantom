import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SELF_TICK_LOG_FUTURE_SKEW_MS,
  SELF_TICK_LOG_MIN_FATAL,
  SELF_TICK_LOG_MIN_REFUSED,
  foldSelfTickLogEvidence,
  parseSelfTickLogJournal,
  parseSelfTickLogRunDoc,
  selfTickLogBacklogItems,
} from '../src/core/improve/self-tick-log-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const HOUR = 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

/** One scheduled-run document line, writer-shaped: the --json report plus the logCap stamp. */
const runLine = (atMsAgo: number, over: Record<string, unknown> = {}): string => JSON.stringify({
  v: 1,
  at: iso(atMsAgo),
  mode: 'apply',
  state: 'ran',
  steps: [{ step: 'planner-tick', state: 'ok', exitCode: 0, report: { outcome: 'ran' } }],
  finishedAt: iso(atMsAgo - 1000),
  liveJobs: 'written',
  leaderBrief: 'written',
  familyStops: null,
  logCap: { state: 'under' },
  ...over,
});

/** A busy bounce still prints a report — same contract, state 'busy'. */
const busyLine = (atMsAgo: number): string => runLine(atMsAgo, { state: 'busy' });

/** A manual `--last` view — valid JSON, wrong contract (no logCap, state 'ok'). */
const lastViewLine = (atMsAgo: number): string => JSON.stringify({
  state: 'ok',
  at: iso(atMsAgo),
  mode: 'apply',
  failedSteps: [],
});

/** Node's uncaught-exception tail: error, stack frames, version footer. */
const crashLines = (): string[] => [
  'file:///x/src/cli/index.ts:10',
  'throw new Error(\'boom\');',
  'Error: boom',
  '    at cmdFleetSelfTick (/x/src/cli/fleet-self-tick.ts:20:3)',
  '    at async main (/x/src/cli/index.ts:5:1)',
  '',
  'Node.js v22.15.0',
];

/** The CLI's own argv refusal — one line, exit 2, no report. */
const refusedLine = (): string =>
  'Invalid arguments. Usage: ashlr fleet self-tick [--json] [--runs-dir <abs>] [--apply] [--last] [--status]';

describe('parseSelfTickLogRunDoc', () => {
  it('accepts an on-contract run document and rejects off-contract shapes', () => {
    const doc = JSON.parse(runLine(HOUR)) as Record<string, unknown>;
    const run = parseSelfTickLogRunDoc(doc);
    expect(run).not.toBeNull();
    expect(run).toMatchObject({ mode: 'apply', state: 'ran' });
    expect(run!.atMs).toBe(NOW_MS - HOUR);

    const cases: unknown[] = [
      null,
      [],
      'text',
      {},
      { ...doc, v: 2 },
      { ...doc, at: 'not-a-date' },
      { ...doc, at: 42 },
      { ...doc, mode: 'bogus' },
      { ...doc, state: 'failed' },
      { ...doc, steps: 'none' },
      { ...doc, logCap: undefined },
      { ...doc, logCap: {} },
      { ...doc, logCap: { state: 'weird' } },
      // The --last view shape: right fields minus the scheduled-only stamp.
      JSON.parse(lastViewLine(HOUR)),
    ];
    for (const value of cases) expect(parseSelfTickLogRunDoc(value)).toBeNull();
  });

  it('accepts every mode/state/logCap combination the writer emits', () => {
    for (const mode of ['apply', 'dry-run']) {
      for (const state of ['ran', 'busy']) {
        for (const cap of ['absent', 'under', 'capped', 'skipped']) {
          const doc = JSON.parse(runLine(HOUR, { mode, state, logCap: { state: cap } })) as Record<string, unknown>;
          expect(parseSelfTickLogRunDoc(doc)).not.toBeNull();
        }
      }
    }
  });
});

describe('parseSelfTickLogJournal', () => {
  it('classifies run documents, fatal signatures, refusals and noise', () => {
    const text = [
      runLine(4 * HOUR),
      'a node warning line',
      ...crashLines(),
      runLine(3 * HOUR),
      refusedLine(),
      busyLine(2 * HOUR),
      'ExperimentalWarning: something benign',
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
      runLine(HOUR),
      '',
    ].join('\n');
    const parsed = parseSelfTickLogJournal(text);
    expect(parsed.runs).toHaveLength(4);
    expect(parsed.runs.map((r) => r.state)).toEqual(['ran', 'ran', 'busy', 'ran']);
    // The crash block contributes one footer; the FATAL ERROR line one more.
    // Its five stack/source lines stay unclassified coverage, joined by the
    // warning and ExperimentalWarning lines — counted, never evidence.
    expect(parsed.fatalEvents).toBe(2);
    expect(parsed.refusedEvents).toBe(1);
    expect(parsed.tailFatalEvents).toBe(0);
    expect(parsed.tailRefusedEvents).toBe(0);
    expect(parsed.strayLines).toBe(7);
    expect(parsed.invalidDocs).toBe(0);
  });

  it('counts each fatal line once and never quotes stderr', () => {
    const parsed = parseSelfTickLogJournal([
      'Node.js v22.15.0',
      'Node.js v22.15.0',
      'FATAL ERROR: aborted',
      'JavaScript heap out of memory',
    ].join('\n'));
    expect(parsed.fatalEvents).toBe(4);
    expect(parsed.runs).toHaveLength(0);
  });

  it('does not count stack-shaped verb output or near-miss lines as fatal', () => {
    const parsed = parseSelfTickLogJournal([
      'Error: spawn gh ENOENT',
      '    at somewhere (/x/file.ts:1:1)',
      '    at elsewhere (/x/file.ts:2:2)',
      'Node.js is great',
      'node.js v22.15.0 lowercase',
      'prefix Node.js v22.15.0',
      'Invalid arguments. Usage: ashlr fleet needs-triage [--json]',
      'Invalid arguments for the fleet self-tick verb',
    ].join('\n'));
    expect(parsed.fatalEvents).toBe(0);
    expect(parsed.refusedEvents).toBe(0);
    expect(parsed.strayLines).toBe(8);
  });

  it('counts off-contract JSON lines as invalidDocs, not runs or noise', () => {
    const parsed = parseSelfTickLogJournal([
      lastViewLine(HOUR),
      '{"unrelated":true}',
      '{not json at all}',
      runLine(HOUR),
    ].join('\n'));
    expect(parsed.runs).toHaveLength(1);
    expect(parsed.invalidDocs).toBe(2);
    expect(parsed.strayLines).toBe(1);
  });
});

describe('foldSelfTickLogEvidence', () => {
  it('anchors the span on non-skewed reports and counts skewed docs separately', () => {
    const skewedAt = NOW_MS + SELF_TICK_LOG_FUTURE_SKEW_MS + HOUR;
    const parsed = parseSelfTickLogJournal([
      runLine(5 * HOUR),
      runLine(HOUR, { at: new Date(skewedAt).toISOString() }),
      runLine(2 * HOUR),
    ].join('\n'));
    const evidence = foldSelfTickLogEvidence(parsed, { nowMs: NOW_MS });
    expect(evidence.runDocs).toBe(3);
    expect(evidence.skewedDocs).toBe(1);
    expect(evidence.firstReportMs).toBe(NOW_MS - 5 * HOUR);
    expect(evidence.lastReportMs).toBe(NOW_MS - 2 * HOUR);
    expect(evidence.fatalEvents).toBe(0);
    expect(evidence.refusedEvents).toBe(0);
  });

  it('reports a null span when every report is skewed', () => {
    const parsed = parseSelfTickLogJournal(
      runLine(HOUR, { at: new Date(NOW_MS + SELF_TICK_LOG_FUTURE_SKEW_MS + HOUR).toISOString() }),
    );
    // runLine joins with no trailing newline need — single line parses fine.
    const evidence = foldSelfTickLogEvidence(parsed, { nowMs: NOW_MS });
    expect(evidence.runDocs).toBe(1);
    expect(evidence.skewedDocs).toBe(1);
    expect(evidence.firstReportMs).toBeNull();
    expect(evidence.lastReportMs).toBeNull();
  });
});

/** `n` bare node fatal footers — one dead invocation each. */
const footers = (n: number): string[] => Array.from({ length: n }, () => 'Node.js v22.15.0');

describe('selfTickLogBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'self-tick-log-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write journal lines as the schedule's append sink would. */
  async function journal(name: string, lines: string[]): Promise<string> {
    const dir = join(home, '.ashlr', 'logs');
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, lines.join('\n') + '\n');
    return path;
  }
  const opts = (journalPath: string, repo = 'ashlrai/phantom') => ({ repo, journalPath, now: NOW });

  it('emits the fatal item at the signature bar', async () => {
    const path = await journal('self-tick.jsonl', [
      runLine(6 * HOUR),
      runLine(5 * HOUR),
      runLine(4 * HOUR),
      runLine(3 * HOUR),
      runLine(2 * HOUR),
      runLine(HOUR),
      ...crashLines(),
      ...crashLines(),
      ...footers(SELF_TICK_LOG_MIN_FATAL - 2),
    ]);
    const items = await selfTickLogBacklogItems(opts(path));
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ id: 'self-tick-log-fatal', priority: 3, repo: 'ashlrai/phantom', area: 'fleet-self-tick' });
    expect(item!.prompt).toContain('self-tick.jsonl');
    expect(item!.prompt).toContain('phm fleet self-tick');
    expect(item!.prompt).toContain('3 fatal process signature(s)');
    expect(item!.prompt).toContain('6 run report(s)');
    expect(item!.prompt).toContain(iso(6 * HOUR));
    expect(item!.prompt).toContain('no-change');
  });

  it('emits nothing below the fatal bar or on recovered noise', async () => {
    const two = await journal('two-fatal.jsonl', [
      runLine(3 * HOUR),
      ...footers(SELF_TICK_LOG_MIN_FATAL - 1),
      runLine(2 * HOUR),
      runLine(HOUR),
    ]);
    expect(await selfTickLogBacklogItems(opts(two))).toEqual([]);

    // Three older fatal signatures followed by a completed report are a
    // recovered episode. Counting them again would manufacture noisy work.
    const recovered = await journal('recovered.jsonl', [
      runLine(4 * HOUR),
      ...footers(SELF_TICK_LOG_MIN_FATAL),
      runLine(3 * HOUR),
      runLine(2 * HOUR),
      runLine(HOUR),
    ]);
    expect(await selfTickLogBacklogItems(opts(recovered))).toEqual([]);

    // Fatal-looking but not node's own markers: verb stacks stay coverage.
    const benign = await journal('benign.jsonl', [
      runLine(3 * HOUR),
      'Error: spawn gh ENOENT',
      '    at somewhere (/x/file.ts:1:1)',
      '    at elsewhere (/x/file.ts:2:2)',
      '    at third (/x/file.ts:3:3)',
      runLine(2 * HOUR),
      'ExperimentalWarning: --experimental-loader is deprecated',
      runLine(HOUR),
    ]);
    expect(await selfTickLogBacklogItems(opts(benign))).toEqual([]);
  });

  it('emits the refused item at the refusal bar', async () => {
    const path = await journal('self-tick.jsonl', [
      runLine(5 * HOUR),
      runLine(4 * HOUR),
      runLine(3 * HOUR),
      runLine(2 * HOUR),
      runLine(HOUR),
      ...Array.from({ length: SELF_TICK_LOG_MIN_REFUSED }, refusedLine),
    ]);
    const items = await selfTickLogBacklogItems(opts(path));
    expect(items.map((i) => i.id)).toEqual(['self-tick-log-refused']);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('Invalid arguments.');
    expect(item!.prompt).toContain('selfTickSchedule');
    expect(item!.prompt).toContain('cmdFleetSelfTick');
    expect(item!.prompt).toContain('3 `Invalid arguments.` exit-2 lines');
  });

  it('emits both items on a mixed tail', async () => {
    const path = await journal('self-tick.jsonl', [
      runLine(6 * HOUR),
      runLine(5 * HOUR),
      runLine(4 * HOUR),
      runLine(3 * HOUR),
      runLine(2 * HOUR),
      runLine(HOUR),
      ...crashLines(),
      'Node.js v22.15.0',
      'Node.js v22.15.0',
      refusedLine(),
      refusedLine(),
      refusedLine(),
    ]);
    const items = await selfTickLogBacklogItems(opts(path));
    expect(items.map((i) => i.id).sort()).toEqual(['self-tick-log-fatal', 'self-tick-log-refused']);
  });

  it('folds a reports-free all-signature journal into the fatal item', async () => {
    const path = await journal('all-dead.jsonl', [
      ...crashLines(),
      ...crashLines(),
      'Node.js v22.15.0',
    ]);
    const items = await selfTickLogBacklogItems(opts(path));
    expect(items.map((i) => i.id)).toEqual(['self-tick-log-fatal']);
    expect(items[0]!.prompt).toContain('no completed run report appears in the retained tail');
  });

  it('stays silent on pure silence, noise-only tails and foreign-repo targets', async () => {
    // Only healthy reports — the designed state.
    const healthy = await journal('healthy.jsonl', [runLine(3 * HOUR), runLine(2 * HOUR), runLine(HOUR)]);
    expect(await selfTickLogBacklogItems(opts(healthy))).toEqual([]);

    // Unclassified noise and off-contract JSON alone are coverage, never evidence.
    const noise = await journal('noise.jsonl', [
      'plain stderr',
      '{"half":',
      lastViewLine(HOUR),
      'a warning',
    ]);
    expect(await selfTickLogBacklogItems(opts(noise))).toEqual([]);

    const path = await journal('self-tick.jsonl', [...crashLines(), ...crashLines(), 'Node.js v22.15.0']);
    expect(await selfTickLogBacklogItems(opts(path, 'ashlrai/other'))).toEqual([]);
    expect(await selfTickLogBacklogItems(opts(path, 'AshlrAI/Phantom'))).toHaveLength(1);
    expect(await selfTickLogBacklogItems({ repo: '', journalPath: path, now: NOW })).toEqual([]);
  });

  it('honors homeDir resolution and the limit', async () => {
    const path = await journal('self-tick.jsonl', [
      runLine(HOUR),
      ...crashLines(),
      ...crashLines(),
      'Node.js v22.15.0',
      refusedLine(),
      refusedLine(),
      refusedLine(),
    ]);
    const viaHome = await selfTickLogBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(viaHome.map((i) => i.id).sort()).toEqual(['self-tick-log-fatal', 'self-tick-log-refused']);
    const viaOpts = await selfTickLogBacklogItems({ repo: 'ashlrai/phantom', homeDir: home, journalPath: path, now: NOW });
    expect(viaOpts.map((i) => i.id).sort()).toEqual(viaHome.map((i) => i.id).sort());
    expect(await selfTickLogBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW, limit: 1 })).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const path = await journal('self-tick.jsonl', [...crashLines(), ...crashLines(), 'Node.js v22.15.0']);
    const first = await selfTickLogBacklogItems(opts(path));
    const second = await selfTickLogBacklogItems(opts(path));
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends self-tick-log items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await journal('self-tick.jsonl', [...crashLines(), ...crashLines(), 'Node.js v22.15.0']);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const logItems = first.items.filter((i) => i.id.startsWith('self-tick-log-'));
      expect(logItems.map((i) => i.id)).toEqual(['self-tick-log-fatal']);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(logItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('self-tick-log-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('self-tick-log-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
