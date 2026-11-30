import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RANKING_FRESH_MS,
  RANKING_UNRESOLVED_MIN_JOBS,
  RANKING_UNKNOWN_MIN_JOBS,
  admissionRankingBacklogItems,
  parseRankingDocument,
  rankingCells,
} from '../src/core/improve/admission-ranking-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-11-29T12:00:00.000Z');
const NOW = new Date(NOW_MS);

const decision = (job: string, reason: string, outcome = 'ready', extra: Record<string, unknown> = {}) => ({
  job, mergeRate: reason === 'observed_merge_rate_24h' ? 0.5 : null,
  sampledLaunches: reason === 'observed_merge_rate_24h' ? 4 : 0,
  unknownLaunches: reason === 'unknown_outcomes' ? 3 : 0,
  score: reason === 'observed_merge_rate_24h' ? 0.5 : reason === 'unknown_outcomes' ? 0.1 : 1.0,
  reason, outcome, ...extra,
});

const doc = (atSec: number, decisions: unknown[]): string =>
  JSON.stringify({ at: atSec, decisions });

const readyJobs = (prefix: string, n: number, reason: string): unknown[] =>
  Array.from({ length: n }, (_, i) => decision(`${prefix}-${i}`, reason));

describe('parseRankingDocument', () => {
  it('validates the writer contract: epoch-seconds at, decision array with the writer fields', () => {
    const at = NOW_MS / 1000;
    const parsed = parseRankingDocument(doc(at, [decision('RQ-A-1', 'observed_merge_rate_24h'), decision('RQ-A-2', 'unknown_sample')]));
    expect(parsed).not.toBeNull();
    expect(parsed!.atMs).toBe(NOW_MS);
    expect(parsed!.decisions).toHaveLength(2);
    expect(parsed!.decisions[0]).toMatchObject({ job: 'RQ-A-1', reason: 'observed_merge_rate_24h', outcome: 'ready', mergeRate: 0.5 });
    expect(parsed!.malformed).toBe(0);
  });

  it('skips off-contract decisions and counts them, never guesses', () => {
    const at = NOW_MS / 1000;
    const parsed = parseRankingDocument(doc(at, [
      decision('RQ-A-1', 'observed_merge_rate_24h'),
      { job: 'bad id!', reason: 'unknown_sample', outcome: 'ready' },
      decision('RQ-A-2', 'not-a-reason'),
      decision('RQ-A-3', 'unknown_sample', 'weird-outcome'),
      'not-a-record',
      decision('RQ-A-4', 'unknown_sample', 'ready', { score: 0.05 }),
    ]));
    expect(parsed!.decisions.map((d) => d.job)).toEqual(['RQ-A-1']);
    expect(parsed!.malformed).toBe(5);
  });

  it('rejects off-contract documents', () => {
    expect(parseRankingDocument('not json')).toBeNull();
    expect(parseRankingDocument('[1,2]')).toBeNull();
    expect(parseRankingDocument('{"at":0,"decisions":[]}')).toBeNull();
    expect(parseRankingDocument('{"at":"soon","decisions":[]}')).toBeNull();
    expect(parseRankingDocument('{"at":1764400000}')).toBeNull();
    expect(parseRankingDocument('{"at":1764400000,"decisions":{}}')).toBeNull();
  });
});

describe('rankingCells', () => {
  const snap = (decisions: unknown[]) => parseRankingDocument(doc(NOW_MS / 1000, decisions))!;

  it('emits the unknown-evidence cell only at the distinct-job and dominance bars', () => {
    // Below the job bar: 7 unknown jobs of 10 ready — silent.
    expect(rankingCells(snap([
      ...readyJobs('RQ-S', 7, 'unknown_sample'),
      ...readyJobs('RQ-K', 3, 'observed_merge_rate_24h'),
    ]))).toEqual([]);
    // At the bar but below dominance: 8 unknown of 20 ready — silent.
    expect(rankingCells(snap([
      ...readyJobs('RQ-S', 8, 'unknown_sample'),
      ...readyJobs('RQ-K', 12, 'observed_merge_rate_24h'),
    ]))).toEqual([]);
    // Both bars met: 9 unknown of 12 ready — emits.
    const cells = rankingCells(snap([
      ...readyJobs('RQ-S', 9, 'unknown_sample'),
      ...readyJobs('RQ-K', 3, 'observed_merge_rate_24h'),
    ]));
    expect(cells.map((c) => c.kind)).toEqual(['unknown-evidence']);
    expect(cells[0]!.jobs).toBe(9);
    expect(cells[0]!.readyTotal).toBe(12);
  });

  it('emits the unresolved-outcomes cell at its own distinct-job bar, mixed reasons allowed', () => {
    // 5 unknown_outcomes of 5 ready: below the unknown-evidence job bar,
    // so only the unresolved cell emits.
    const cells = rankingCells(snap(readyJobs('RQ-U', RANKING_UNRESOLVED_MIN_JOBS, 'unknown_outcomes')));
    expect(cells.map((c) => c.kind)).toEqual(['unresolved-outcomes']);
    // Both bars met together: 6 unknown_sample + 5 unknown_outcomes of 11
    // ready — the two cells ask different questions so both emit.
    const both = rankingCells(snap([
      ...readyJobs('RQ-S', 6, 'unknown_sample'),
      ...readyJobs('RQ-U', 5, 'unknown_outcomes'),
    ]));
    expect(both.map((c) => c.kind)).toEqual(['unknown-evidence', 'unresolved-outcomes']);
    // Below the unresolved bar: 4 unknown_outcomes among mostly scored jobs — silent.
    expect(rankingCells(snap([
      ...readyJobs('RQ-U', 4, 'unknown_outcomes'),
      ...readyJobs('RQ-K', 8, 'observed_merge_rate_24h'),
    ]))).toEqual([]);
    // Exactly at the unresolved bar without the dominance bar: 5 of 12.
    const only = rankingCells(snap([
      ...readyJobs('RQ-U', RANKING_UNRESOLVED_MIN_JOBS, 'unknown_outcomes'),
      ...readyJobs('RQ-K', 7, 'observed_merge_rate_24h'),
    ]));
    expect(only.map((c) => c.kind)).toEqual(['unresolved-outcomes']);
  });

  it('counts DONE-NOOP retirements as context and dedupes repeated job ids', () => {
    const cells = rankingCells(snap([
      ...readyJobs('RQ-S', RANKING_UNKNOWN_MIN_JOBS, 'unknown_sample'),
      decision('RQ-S-0', 'unknown_sample'), // same id again — counted once
      decision('RQ-N-1', 'already-merged', 'DONE-NOOP'),
      decision('RQ-N-2', 'target_pr_merged', 'DONE-NOOP'),
    ]));
    expect(cells[0]!.doneNoop).toBe(2);
    expect(cells[0]!.jobs).toBe(RANKING_UNKNOWN_MIN_JOBS);
  });

  it('emits nothing for an empty or fully scored ready set', () => {
    expect(rankingCells(snap([]))).toEqual([]);
    expect(rankingCells(snap(readyJobs('RQ-K', 10, 'observed_merge_rate_24h')))).toEqual([]);
    expect(rankingCells(snap([decision('RQ-N-1', 'already-merged', 'DONE-NOOP')]))).toEqual([]);
  });
});

describe('admissionRankingBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'admission-ranking-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  const writeRanking = async (decisions: unknown[], atSec = NOW_MS / 1000) => {
    const dir = join(home, '.ashlr-runs', 'queue');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ranking.json'), doc(atSec, decisions));
  };

  it('emits items only for the fleet repository', async () => {
    await writeRanking(readyJobs('RQ-S', 10, 'unknown_sample'));
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toHaveLength(1);
  });

  it('emits nothing on missing, unreadable, stale or future-dated evidence', async () => {
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
    await writeRanking(readyJobs('RQ-S', 10, 'unknown_sample'), (NOW_MS - RANKING_FRESH_MS - 1000) / 1000);
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
    await writeRanking(readyJobs('RQ-S', 10, 'unknown_sample'), (NOW_MS + 60_000) / 1000);
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
    const dir = join(home, '.ashlr-runs', 'queue');
    await writeFile(join(dir, 'ranking.json'), 'not json');
    expect(await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW })).toEqual([]);
  });

  it('produces valid backlog items with honest prompts', async () => {
    await writeRanking([
      ...readyJobs('RQ-S', 9, 'unknown_sample'),
      ...readyJobs('RQ-U', 5, 'unknown_outcomes'),
      ...readyJobs('RQ-K', 6, 'observed_merge_rate_24h'),
      decision('RQ-N-1', 'already-merged', 'DONE-NOOP'),
    ]);
    const items = await admissionRankingBacklogItems({ repo: 'ashlrai/phantom', now: NOW });
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.priority).toBe(3);
      expect(item.prompt).toContain('queue/ranking.json');
      expect(item.prompt).toContain('unknown_sample');
    }
    expect(items.map((i) => i.id).sort()).toEqual(items.map((i) => i.id));
  });
});

describe('discoverBacklog wiring', () => {
  it('folds ranking evidence into discovery for the fleet repo only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'admission-ranking-discover-'));
    const saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    try {
      delete process.env.ASHLR_HOME;
      delete process.env.ASHLR_RUNS_DIR;
      process.env.HOME = home;
      const dir = join(home, '.ashlr-runs', 'queue');
      await mkdir(dir, { recursive: true });
      // discoverBacklog reads the real clock: the ranking must be fresh at real now.
      await writeFile(join(dir, 'ranking.json'), doc(Date.now() / 1000, readyJobs('RQ-S', 10, 'unknown_sample')));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const result = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(result.items.some((i) => i.id.startsWith('fleet-admission-ranking-'))).toBe(true);
      expect(result.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      const other = await discoverBacklog('ashlrai/other', { gh: greenGh });
      expect(other.items.some((i) => i.id.startsWith('fleet-admission-ranking-'))).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await rm(home, { recursive: true, force: true });
    }
  });
});
