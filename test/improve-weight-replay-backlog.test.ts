import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  WEIGHT_REPLAY_MIN_DIVERGENT,
  WEIGHT_REPLAY_MIN_DIVERGENT_SHARE,
  weightReplayBacklogItems,
} from '../src/core/improve/weight-replay-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import type { LedgerTailRead } from '../src/core/router/outcomes.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-weight-replay-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const runsDir = (): string => join(home, '.ashlr-runs');
const journalPath = (): string => join(runsDir(), 'metrics', 'router-weight-replay.jsonl');
const jobsPath = (): string => join(runsDir(), 'metrics', 'jobs.jsonl');
const configPath = (): string => join(home, '.ashlr', 'config.json');

/** Enable foundry.selfImprove the way the standing config would in ~/.ashlr/config.json. */
const enableSelfImprove = async (): Promise<void> => {
  await mkdir(join(home, '.ashlr'), { recursive: true });
  await writeFile(configPath(), `${JSON.stringify({ foundry: { selfImprove: true } })}\n`);
};

const metric = (value: number | null, n = 10): Record<string, unknown> => ({ value, ci95: null, n });

const policySlice = (name: string, coverage: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  coverage,
  mergeRate: metric(0.6),
  costPerMergedPrUsd: metric(1.25),
  tokensPerMergedPr: metric(5000),
  wallTimeMsMean: metric(600_000),
  ...over,
});

const BASE_COVERAGE = { jobs: 100, changed: 0, rejected: 0, observed: 90, unobserved: 0, held: 0, pending: 0, resolved: 80 };

interface RowOpts {
  at?: string;
  coverage?: Record<string, unknown>;
  loggedCoverage?: Record<string, unknown>;
  holdAllCoverage?: Record<string, unknown> | null;
  weightTable?: unknown;
  extra?: Record<string, unknown>;
}

/** One router.weight-replay.v1 row line — valid against parseWeightReplayRow by default. */
const replayRow = (opts: RowOpts = {}): string => JSON.stringify({
  schema: 'router.weight-replay.v1',
  at: opts.at ?? new Date(NOW_MS - HOUR_MS).toISOString(),
  evidence_sha: 'a'.repeat(64),
  ledger: { state: 'read', path: '/runs/metrics/jobs.jsonl', truncated: false },
  sources: { jobs: 'read', eval: 'healthy', market: 'read' },
  truncated_sources: [],
  dataset: { jobs: 100, sha256: 'b'.repeat(64), outcomes: { merged: 50, reverted: 3 }, unattributed: 2 },
  proposals: {
    groups: 4,
    proposed: 2,
    refused: 2,
    known_outcomes: 80,
    unknown_outcomes: 10,
    unclassified_outcomes: 5,
    weight_table: opts.weightTable ?? [
      { work_class: 'fix', lane: 'codex', weight: 0.7 },
      { work_class: 'feat', lane: 'claude', weight: 0.4 },
    ],
  },
  policies: {
    weights: policySlice('weights', opts.coverage ?? { ...BASE_COVERAGE, changed: 12, unobserved: 12, observed: 80, resolved: 70 }),
    logged: policySlice('logged', opts.loggedCoverage ?? BASE_COVERAGE),
    ...(opts.holdAllCoverage === null ? { hold_all: null } : {
      hold_all: policySlice('hold-all', opts.holdAllCoverage ?? {
        jobs: 100, changed: 12, rejected: 0, observed: 0, unobserved: 12, held: 88, pending: 0, resolved: 0,
      }),
    }),
  },
  bootstrap: { seed: 1, resamples: 200 },
  ...opts.extra,
});

const writeJournal = async (lines: string[]): Promise<void> => {
  await mkdir(join(runsDir(), 'metrics'), { recursive: true });
  await writeFile(journalPath(), `${lines.join('\n')}\n`);
};

const writeJobs = async (): Promise<void> => {
  await mkdir(join(runsDir(), 'metrics'), { recursive: true });
  await writeFile(jobsPath(), '{"event":"finish","job":"j1"}\n');
};

describe('weightReplayBacklogItems', () => {
  it('emits only for the fleet repository', async () => {
    await writeJournal([replayRow()]);
    const opts = { now: NOW_MS };
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/other', ...opts })).toEqual([]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom-extra', ...opts })).toEqual([]);
    expect(await weightReplayBacklogItems({ repo: 'phantom', ...opts })).toHaveLength(1);
    expect(await weightReplayBacklogItems({ repo: 'AshlrAI/Phantom', ...opts })).toHaveLength(1);
  });

  it('emits divergence-unverifiable on a divergent newest row even with the flag off', async () => {
    await writeJournal([replayRow()]);
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-divergence-unverifiable']);
    const item = items[0]!;
    expect(item.area).toBe('weight-replay');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('12');
    expect(item.prompt).toContain('unobserved');
    expect(item.prompt).toContain('counterfactual');
    expect(item.prompt).toContain('router-weight-replay.jsonl');
    expect(item.prompt).toContain('weight-proposals.ts');
    expect(item.prompt).toContain('no-change');
    // mergeRate fixture is 0.6 — rendered as a percent, never a guessed zero.
    expect(item.prompt).toContain('60.0%');
  });

  it('stays quiet below the divergent-count and share bars', async () => {
    // Under WEIGHT_REPLAY_MIN_DIVERGENT unobserved reroutes.
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE, changed: WEIGHT_REPLAY_MIN_DIVERGENT - 1, unobserved: WEIGHT_REPLAY_MIN_DIVERGENT - 1 },
    })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Count clears but share does not: 12 unobserved of 1000 jobs < 2%.
    await rm(journalPath(), { force: true });
    await writeJournal([replayRow({
      coverage: { jobs: 1000, changed: 12, rejected: 0, observed: 900, unobserved: 12, held: 0, pending: 0, resolved: 800 },
    })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
    expect(WEIGHT_REPLAY_MIN_DIVERGENT_SHARE).toBeGreaterThan(0.01);
  });

  it('stays quiet on a neutral weight table, a stale newest row, and a sub-bar newest row', async () => {
    // All-0.5 table: divergence cannot come from learned weights.
    await writeJournal([replayRow({ weightTable: [{ work_class: 'fix', lane: 'codex', weight: 0.5 }] })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Newest row older than the window: stale evidence.
    await rm(journalPath(), { force: true });
    await writeJournal([replayRow({ at: new Date(NOW_MS - 8 * DAY_MS).toISOString() })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Newest row healthy while an older row diverged: the newest verdict governs.
    await rm(journalPath(), { force: true });
    await writeJournal([
      replayRow({ at: new Date(NOW_MS - 2 * DAY_MS).toISOString() }),
      replayRow({ at: new Date(NOW_MS - HOUR_MS).toISOString(), coverage: BASE_COVERAGE }),
    ]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
  });

  it('emits journal-missing only when armed and the jobs ledger reads', async () => {
    // Flag off + missing journal + readable jobs: dormant machinery, no item.
    await writeJobs();
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Armed but jobs ledger missing too: nothing to replay — expected, no item.
    await enableSelfImprove();
    await rm(jobsPath(), { force: true });
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Armed + jobs read + no journal: the sync has never completed an append.
    await writeJobs();
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-journal-missing']);
    expect(items[0]!.prompt).toContain('foundry.selfImprove');
    expect(items[0]!.prompt).toContain('weight-replay-sync');
    expect(items[0]!.prompt).toContain('no-change');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('treats an empty journal file as never-recorded and a non-file path as unreadable', async () => {
    await writeJobs();
    await mkdir(journalPath(), { recursive: true }); // a directory where the file should be
    const notFile = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, selfImprove: true });
    expect(notFile.map((i) => i.id)).toEqual(['weight-replay-journal-unreadable']);
    expect(notFile[0]!.prompt).toContain('ledger-blocked');

    await rm(journalPath(), { recursive: true, force: true });
    await mkdir(join(runsDir(), 'metrics'), { recursive: true });
    await writeFile(journalPath(), '\n  \n'); // blank lines only — no row, no invalid line
    const empty = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, selfImprove: true });
    expect(empty.map((i) => i.id)).toEqual(['weight-replay-journal-missing']);
    expect(empty[0]!.prompt).toContain('no parseable router.weight-replay.v1 row');
  });

  it('emits journal-corrupt when every retained line fails validation', async () => {
    await mkdir(join(runsDir(), 'metrics'), { recursive: true });
    await writeFile(journalPath(), '{broken\n{"schema":"other.v1"}\nnull\n');
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, selfImprove: true });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-journal-corrupt']);
    expect(items[0]!.prompt).toContain('parseWeightReplayRow');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits journal-future-dated for a newest row past the skew ceiling, flag-gated', async () => {
    await writeJournal([replayRow({ at: new Date(NOW_MS + 2 * HOUR_MS).toISOString() })]);
    // Flag off: corrupt timestamp on dormant machinery folds nothing.
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, selfImprove: true });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-journal-future-dated']);
    expect(items[0]!.prompt).toContain('future');
  });

  it('does not let a future-dated tail row mask an older valid divergence verdict', async () => {
    await writeJournal([
      replayRow({ at: new Date(NOW_MS - 2 * HOUR_MS).toISOString() }),
      replayRow({ at: new Date(NOW_MS + 2 * HOUR_MS).toISOString() }),
    ]);
    // Flag off: the corrupt tail row folds nothing, but the older
    // in-window verdict still stands on its own evidence.
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-divergence-unverifiable']);
    expect(items[0]!.prompt).toContain(new Date(NOW_MS - 2 * HOUR_MS).toISOString());
    // Flag on: the corrupt row's health cell joins the verdict cell.
    const armed = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, selfImprove: true });
    expect(armed.map((i) => i.id).sort()).toEqual([
      'weight-replay-divergence-unverifiable',
      'weight-replay-journal-future-dated',
    ]);
  });

  it('keeps folding cells when the journal mixes valid and invalid lines', async () => {
    await writeJournal(['{torn', replayRow()]);
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-divergence-unverifiable']);
    expect(items[0]!.prompt).toContain('weight-replay-sync');
  });

  it('reports unknown metrics as unknown, never zero, and names truncated tails as floors', async () => {
    const row = JSON.parse(replayRow());
    row.policies.weights.mergeRate = { value: null, ci95: null, n: 0 };
    row.policies.logged.mergeRate = { value: null, ci95: null, n: 0 };
    const journalRead = async (): Promise<LedgerTailRead> => ({ state: 'read', text: `${JSON.stringify(row)}\n`, truncated: true });
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS, journalRead });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('mergeRate unknown');
    expect(items[0]!.prompt).toContain('recorded floor');
    expect(items[0]!.prompt).not.toContain('mergeRate 0');
  });

  it('emits control-breach when the newest in-window hold-all slice records observed outcomes', async () => {
    // weights coverage stays sub-bar so only the tripwire cell fires.
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      holdAllCoverage: { jobs: 100, changed: 12, rejected: 0, observed: 3, unobserved: 9, held: 88, pending: 0, resolved: 0 },
    })]);
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-control-breach']);
    const item = items[0]!;
    expect(item.area).toBe('weight-replay');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('observed 3');
    expect(item.prompt).toContain('hold-all');
    expect(item.prompt).toContain('HOLD_ALL');
    expect(item.prompt).toContain('router-weight-replay.jsonl');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet on a clean hold-all slice, a null slice and a stale breach', async () => {
    // observed=0 negative control: the designed verdict, no item.
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      holdAllCoverage: { jobs: 100, changed: 12, rejected: 0, observed: 0, unobserved: 12, held: 88, pending: 0, resolved: 0 },
    })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Explicit null slice (pre-field or journal-blocked row): unknown, never a breach.
    await rm(journalPath(), { force: true });
    await writeJournal([replayRow({ coverage: { ...BASE_COVERAGE }, holdAllCoverage: null })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // A breach older than the window is stale evidence; the newest clean row governs.
    await rm(journalPath(), { force: true });
    await writeJournal([
      replayRow({
        at: new Date(NOW_MS - 2 * DAY_MS).toISOString(),
        coverage: { ...BASE_COVERAGE },
        holdAllCoverage: { jobs: 100, changed: 12, rejected: 0, observed: 5, unobserved: 7, held: 88, pending: 0, resolved: 0 },
      }),
      replayRow({
        at: new Date(NOW_MS - HOUR_MS).toISOString(),
        coverage: { ...BASE_COVERAGE },
        holdAllCoverage: { jobs: 100, changed: 12, rejected: 0, observed: 0, unobserved: 12, held: 88, pending: 0, resolved: 0 },
      }),
    ]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
  });

  it('emits baseline-drift when the newest in-window logged slice breaks its designed zeros', async () => {
    // weights coverage stays sub-bar and hold-all stays clean so only
    // the baseline tripwire fires.
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      loggedCoverage: { jobs: 100, changed: 4, rejected: 0, observed: 86, unobserved: 4, held: 0, pending: 0, resolved: 80 },
      holdAllCoverage: { jobs: 100, changed: 4, rejected: 0, observed: 0, unobserved: 4, held: 96, pending: 0, resolved: 0 },
    })]);
    const items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-baseline-drift']);
    const item = items[0]!;
    expect(item.area).toBe('weight-replay');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('changed=4');
    expect(item.prompt).toContain('loggedPolicy');
    expect(item.prompt).toContain('router-weight-replay.jsonl');
    expect(item.prompt).toContain('no-change');
  });

  it('emits baseline-drift on unobserved or rejected logged coverage alone', async () => {
    // changed=0 but unobserved>0 — inconsistent coverage is still drift.
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      loggedCoverage: { jobs: 100, changed: 0, rejected: 0, observed: 90, unobserved: 2, held: 0, pending: 0, resolved: 80 },
      holdAllCoverage: { jobs: 100, changed: 0, rejected: 0, observed: 0, unobserved: 0, held: 100, pending: 0, resolved: 0 },
    })]);
    let items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-baseline-drift']);
    expect(items[0]!.prompt).toContain('unobserved=2');

    // rejected>0 alone — a baseline pick outside candidates is drift too.
    await rm(journalPath(), { force: true });
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      loggedCoverage: { jobs: 100, changed: 0, rejected: 1, observed: 89, unobserved: 0, held: 0, pending: 0, resolved: 80 },
      holdAllCoverage: { jobs: 100, changed: 0, rejected: 0, observed: 0, unobserved: 0, held: 100, pending: 0, resolved: 0 },
    })]);
    items = await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['weight-replay-baseline-drift']);
    expect(items[0]!.prompt).toContain('rejected=1');
  });

  it('stays quiet on designed-zero logged coverage, null fields and a stale drift', async () => {
    // Designed zeros: the honest baseline verdict, no item.
    await writeJournal([replayRow({ coverage: { ...BASE_COVERAGE } })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Null coverage fields read unknown, never a guessed drift.
    await rm(journalPath(), { force: true });
    await writeJournal([replayRow({
      coverage: { ...BASE_COVERAGE },
      loggedCoverage: { jobs: 100, changed: null, rejected: null, observed: 90, unobserved: null, held: 0, pending: 0, resolved: 80 },
      holdAllCoverage: { jobs: 100, changed: 0, rejected: 0, observed: 0, unobserved: 0, held: 100, pending: 0, resolved: 0 },
    })]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // A drift older than the window is stale evidence; the newest clean row governs.
    await rm(journalPath(), { force: true });
    await writeJournal([
      replayRow({
        at: new Date(NOW_MS - 2 * DAY_MS).toISOString(),
        coverage: { ...BASE_COVERAGE },
        loggedCoverage: { jobs: 100, changed: 7, rejected: 0, observed: 83, unobserved: 7, held: 0, pending: 0, resolved: 80 },
        holdAllCoverage: { jobs: 100, changed: 7, rejected: 0, observed: 0, unobserved: 7, held: 93, pending: 0, resolved: 0 },
      }),
      replayRow({
        at: new Date(NOW_MS - HOUR_MS).toISOString(),
        coverage: { ...BASE_COVERAGE },
        holdAllCoverage: { jobs: 100, changed: 0, rejected: 0, observed: 0, unobserved: 0, held: 100, pending: 0, resolved: 0 },
      }),
    ]);
    expect(await weightReplayBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
  });

  it('derives stable ids across refreshes', async () => {
    await writeJournal([replayRow()]);
    const opts = { repo: 'ashlrai/phantom', now: NOW_MS };
    const first = await weightReplayBacklogItems(opts);
    const second = await weightReplayBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    for (const item of first) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('appends weight-replay items through discovery and dedupes on refresh', async () => {
    // discoverBacklog reads the journal with the real clock — stamp the
    // row at real now; the fictional NOW_MS fixtures are for the
    // injected-clock tests only.
    await writeJournal([replayRow({ at: new Date().toISOString() })]);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const replayItems = first.items.filter((i) => i.id.startsWith('weight-replay-'));
    expect(replayItems.length).toBeGreaterThanOrEqual(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(replayItems)).toBe(replayItems.length);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('weight-replay-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('weight-replay-'))).toHaveLength(replayItems.length);
  });
});
