/**
 * test/model-race-sync.test.ts — sampled model-race scheduler (M166).
 *
 * Covers the gates syncModelRaceSample applies before any engine spend:
 * flag off, journal completeness, daily cap, min interval, dedup window,
 * repo/git candidacy, engine availability, judge resolvability, abort —
 * plus the deterministic per-day candidate pick and the raced result shape.
 *
 * All side effects are injected (loadItems / race / resolveJudge /
 * engineReady / racingDir) — no engine, judge, or home-dir access.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AshlrConfig, WorkItem } from '../src/core/types.js';
import {
  syncModelRaceSample,
  isModelRaceDesignedAbsence,
  MODEL_RACE_MAX_PER_DAY,
} from '../src/core/fleet/model-race-sync.js';
import { readRacingJournalSummary, type RaceResult } from '../src/core/fleet/model-racing.js';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const TODAY = new Date(NOW).toISOString().slice(0, 10);

function makeCfg(enabled = true): AshlrConfig {
  return {
    version: 1,
    roots: ['/tmp'],
    editor: 'cursor',
    staleDays: 30,
    categories: {},
    tidyRules: [],
    keepers: [],
    models: { lmstudio: '', ollama: '', providerChain: ['ollama'] },
    telemetry: {},
    tools: {},
    foundry: {
      allowedBackends: ['local-coder', 'claude'],
      modelRacing: { enabled },
    },
  } as unknown as AshlrConfig;
}

function makeItem(id: string, repo: string): WorkItem {
  return {
    id,
    repo,
    source: 'issue',
    title: `Item ${id}`,
    detail: `Detail ${id}`,
    value: 3,
    effort: 2,
    score: 4,
    tags: [],
    ts: new Date(NOW).toISOString(),
  };
}

function raceRecord(taskId: string, tsMs: number) {
  return {
    taskId,
    taskTitle: `Item ${taskId}`,
    localDiff: 'd',
    frontierDiff: 'd',
    localScore: 8,
    frontierScore: 14,
    winner: 'frontier' as const,
    ts: new Date(tsMs).toISOString(),
  };
}

function writeJournal(dir: string, fileDate: string, records: unknown[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${fileDate}.jsonl`),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
}

describe('model-race-sync gates', () => {
  let tmp: string;
  let racingDir: string;
  let gitRepo: string;
  let plainRepo: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-mrs-'));
    racingDir = path.join(tmp, 'racing');
    gitRepo = path.join(tmp, 'repo-git');
    plainRepo = path.join(tmp, 'repo-plain');
    fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
    fs.mkdirSync(plainRepo, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const baseOpts = () => ({
    nowMs: NOW,
    racingDir,
    loadItems: () => [makeItem('item-a', gitRepo)],
    race: vi.fn(async (): Promise<RaceResult> => ({
      localEngine: 'local-coder',
      frontierEngine: 'claude',
      localScore: 8,
      frontierScore: 14,
      winner: 'frontier',
      scoreDelta: 6,
    })),
    resolveJudge: () => ({ complete: async () => '', model: 'judge-model' }),
    engineReady: () => true,
  });

  it('skips when the flag is disabled', async () => {
    const opts = baseOpts();
    const result = await syncModelRaceSample(makeCfg(false), opts);
    expect(result).toMatchObject({ raced: false, reason: 'disabled' });
    expect(opts.race).not.toHaveBeenCalled();
  });

  it('skips when the journal read is incomplete', async () => {
    // A directory named *.jsonl fails the isFile() bound → complete:false.
    fs.mkdirSync(path.join(racingDir, `${TODAY}.jsonl`), { recursive: true });
    const result = await syncModelRaceSample(makeCfg(), baseOpts());
    expect(result.reason).toBe('journal-incomplete');
  });

  it('skips at the daily cap', async () => {
    writeJournal(racingDir, TODAY, Array.from({ length: MODEL_RACE_MAX_PER_DAY }, (_, i) =>
      raceRecord(`old-${i}`, NOW - 3_600_000)));
    const result = await syncModelRaceSample(makeCfg(), baseOpts());
    expect(result.reason).toBe('daily-cap');
  });

  it('skips inside the min interval', async () => {
    writeJournal(racingDir, TODAY, [raceRecord('recent', NOW - 60_000)]);
    const result = await syncModelRaceSample(makeCfg(), baseOpts());
    expect(result.reason).toBe('min-interval');
  });

  it('skips when no candidates exist', async () => {
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      loadItems: () => [],
    });
    expect(result.reason).toBe('no-candidates');
  });

  it('never re-races a taskId inside the dedup window', async () => {
    writeJournal(racingDir, TODAY, [raceRecord('item-a', NOW - 24 * 3_600_000)]);
    const result = await syncModelRaceSample(makeCfg(), baseOpts());
    expect(result.reason).toBe('no-candidates');
  });

  it('requires a git checkout — plain dirs and missing repos are not candidates', async () => {
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      loadItems: () => [
        makeItem('plain', plainRepo),
        makeItem('missing', path.join(tmp, 'does-not-exist')),
      ],
    });
    expect(result.reason).toBe('no-candidates');
  });

  it('skips when an engine is unavailable', async () => {
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      engineReady: (engine) => engine !== 'claude',
    });
    expect(result.reason).toBe('engine-unavailable:claude');
  });

  it('skips when no judge client resolves', async () => {
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      resolveJudge: () => null,
    });
    expect(result.reason).toBe('no-judge');
  });

  it('skips on an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      signal: controller.signal,
    });
    expect(result.reason).toBe('aborted');
  });

  it('races the deterministically picked candidate and reports the result', async () => {
    const opts = baseOpts();
    opts.loadItems = () => [makeItem('item-a', gitRepo), makeItem('item-b', gitRepo)];
    const result = await syncModelRaceSample(makeCfg(), opts);
    expect(result.raced).toBe(true);
    expect(result.reason).toBe('raced');
    expect(['item-a', 'item-b']).toContain(result.taskId);
    expect(result.winner).toBe('frontier');
    expect(result.localScore).toBe(8);
    expect(result.frontierScore).toBe(14);
    expect(result.scoreDelta).toBe(6);
    expect(opts.race).toHaveBeenCalledTimes(1);
    const [, , raceOpts] = (opts.race as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(raceOpts.judgeClient).toMatchObject({ model: 'judge-model' });
    expect(typeof raceOpts.judgeClient.complete).toBe('function');
  });

  it('picks the same candidate on a retried sync (day-keyed determinism)', async () => {
    const opts = baseOpts();
    opts.loadItems = () => [makeItem('item-a', gitRepo), makeItem('item-b', gitRepo)];
    const first = await syncModelRaceSample(makeCfg(), opts);
    const second = await syncModelRaceSample(makeCfg(), opts);
    expect(first.taskId).toBe(second.taskId);
  });

  it('reports race-error when the runner throws', async () => {
    const result = await syncModelRaceSample(makeCfg(), {
      ...baseOpts(),
      race: vi.fn(async () => { throw new Error('runner exploded'); }),
    });
    expect(result).toMatchObject({ raced: false, reason: 'race-error' });
  });
});

describe('isModelRaceDesignedAbsence', () => {
  it('classifies every pre-spend gate reason as a designed absence', () => {
    for (const reason of [
      'disabled', 'aborted', 'daily-cap', 'min-interval',
      'no-candidates', 'no-judge', 'engine-unavailable:local-coder',
      'engine-unavailable:claude',
    ]) {
      expect(isModelRaceDesignedAbsence(reason), reason).toBe(true);
    }
  });

  it('never classifies work or failure reasons as designed absences', () => {
    for (const reason of ['raced', 'journal-incomplete', 'race-error', '']) {
      expect(isModelRaceDesignedAbsence(reason), reason).toBe(false);
    }
  });
});

describe('readRacingJournalSummary', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-mrs-journal-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('returns a complete empty summary when the dir is absent', () => {
    const summary = readRacingJournalSummary(path.join(tmp, 'nope'), { nowMs: NOW });
    expect(summary).toMatchObject({ recordsScanned: 0, today: 0, newestMs: null, complete: true });
    expect(summary.racedTaskIds.size).toBe(0);
  });

  it('counts today, tracks newest ts and collects in-window taskIds', () => {
    writeJournal(tmp, TODAY, [
      raceRecord('a', NOW - 60_000),
      raceRecord('b', NOW - 2 * 86_400_000), // inside the 7d dedup window
    ]);
    // A record 30 days old only counts if its FILE date is inside the window —
    // the file-date gate skips it before any line is parsed.
    const oldDate = new Date(NOW - 30 * 86_400_000).toISOString().slice(0, 10);
    writeJournal(tmp, oldDate, [raceRecord('c', NOW - 30 * 86_400_000)]);

    const summary = readRacingJournalSummary(tmp, { nowMs: NOW });
    expect(summary.complete).toBe(true);
    expect(summary.recordsScanned).toBe(2); // old file skipped by date gate
    expect(summary.today).toBe(1); // only 'a' stamped today
    expect(summary.newestMs).toBe(NOW - 60_000);
    expect(summary.racedTaskIds.has('a')).toBe(true);
    expect(summary.racedTaskIds.has('b')).toBe(true);
    expect(summary.racedTaskIds.has('c')).toBe(false);
  });

  it('marks incomplete on an unreadable in-window file', () => {
    writeJournal(tmp, TODAY, [raceRecord('a', NOW - 60_000)]);
    fs.mkdirSync(path.join(tmp, new Date(NOW - 86_400_000).toISOString().slice(0, 10) + '.jsonl'));
    const summary = readRacingJournalSummary(tmp, { nowMs: NOW });
    expect(summary.complete).toBe(false);
  });
});
