import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COUNTERFACTUAL_MIN_SAMPLES,
  counterfactualCalibrationBacklogItems,
} from '../src/core/improve/counterfactual-calibration-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = await mkdtemp(join(tmpdir(), 'improve-counterfactual-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const fleetDir = (): string => join(home, '.ashlr', 'fleet');
const reportPath = (): string => join(fleetDir(), 'calibration.json');
const configPath = (): string => join(home, '.ashlr', 'config.json');

/** Enable foundry.counterfactual the way the standing overlay would in ~/.ashlr/config.json. */
const enableCounterfactual = async (): Promise<void> => {
  await mkdir(join(home, '.ashlr'), { recursive: true });
  await writeFile(configPath(), `${JSON.stringify({ foundry: { counterfactual: true } })}\n`);
};

interface ReportOpts {
  generatedAt?: string;
  replayed?: number;
  agreements?: number;
  disagreements?: number;
  kappaByJudge?: Record<string, unknown>;
  calibrationBySource?: Record<string, unknown>;
  notes?: string[];
  extra?: Record<string, unknown>;
}

const judgeCell = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  judgeEngine: 'codex:gpt-5.5',
  sampleSize: 4,
  agreements: 1,
  agreementRate: 0.25,
  kappa: -0.2,
  ...over,
});

const sourceCell = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  workSource: 'codex:gpt-5.5',
  sampleSize: 4,
  agreements: 1,
  accuracy: 0.25,
  ...over,
});

const reportJson = (opts: ReportOpts = {}): string => JSON.stringify({
  generatedAt: opts.generatedAt ?? new Date(NOW_MS - HOUR_MS).toISOString(),
  replayed: opts.replayed ?? 6,
  agreements: opts.agreements ?? 2,
  disagreements: opts.disagreements ?? 4,
  kappaByJudge: opts.kappaByJudge ?? {},
  calibrationBySource: opts.calibrationBySource ?? {},
  details: [],
  notes: opts.notes ?? [],
  ...opts.extra,
});

/** Write a calibration report under the temp HOME's fleet dir. */
const writeReport = async (body: string): Promise<void> => {
  await mkdir(fleetDir(), { recursive: true });
  await writeFile(reportPath(), body);
};

describe('counterfactualCalibrationBacklogItems', () => {
  it('emits flag-on-no-report only when the flag is on and the file is missing', async () => {
    // Flag off (no config): a missing report is the correct dormant state.
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableCounterfactual();
    const items = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('counterfactual-flag-on-no-report');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.area).toBe('judge-calibration');
    expect(items[0]!.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    expect(items[0]!.prompt).toContain('foundry.counterfactual');
    expect(items[0]!.prompt).toContain('calibration.json');
    expect(items[0]!.prompt).toContain('runCounterfactualReplay');
    expect(items[0]!.prompt).toContain('no-change');
  });

  it('emits report-unreadable only when the flag is on and the file cannot be parsed', async () => {
    // Flag off + corrupt file: dormant machinery, no item.
    await writeReport('{not json');
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableCounterfactual();
    const badJson = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(badJson.map((i) => i.id)).toEqual(['counterfactual-report-unreadable']);

    // Valid JSON but shape-drifted (missing the report contract): same cell.
    await writeReport(JSON.stringify({ hello: 'world' }));
    const drifted = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(drifted.map((i) => i.id)).toEqual(['counterfactual-report-unreadable']);
    expect(drifted[0]!.prompt).toContain('CounterfactualReport');
  });

  it('emits report-stale for an enabled flag whose report aged out of the window', async () => {
    const staleAt = new Date(NOW_MS - 10 * DAY_MS).toISOString();
    await writeReport(reportJson({
      generatedAt: staleAt,
      kappaByJudge: { 'old:engine': judgeCell({ judgeEngine: 'old:engine', kappa: -0.9 }) },
    }));
    // Flag off + stale report: old evidence on dormant machinery, no item.
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableCounterfactual();
    const items = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['counterfactual-report-stale']);
    expect(items[0]!.title).toContain('10 day(s) old');
    expect(items[0]!.prompt).toContain('10 day(s) ago');
    // The stale report's degraded cells do not fold — stale evidence stays stale.
    expect(items.some((i) => i.id.includes('judge-degraded'))).toBe(false);
  });

  it('folds a fresh degraded judge cell and a degraded source cell', async () => {
    await writeReport(reportJson({
      kappaByJudge: {
        'codex:gpt-5.5': judgeCell(),
        'healthy:engine': judgeCell({ judgeEngine: 'healthy:engine', sampleSize: 5, agreementRate: 0.9, kappa: 0.7 }),
      },
      calibrationBySource: {
        'codex:gpt-5.5': sourceCell(),
        'steady:source': sourceCell({ workSource: 'steady:source', sampleSize: 5, accuracy: 0.9 }),
      },
    }));
    const items = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id);
    expect(ids.some((id) => id.startsWith('counterfactual-judge-degraded-'))).toBe(true);
    expect(ids.some((id) => id.startsWith('counterfactual-source-degraded-'))).toBe(true);
    const judge = items.find((i) => i.id.startsWith('counterfactual-judge-degraded-'))!;
    expect(judge.title).toContain('codex:gpt-5.5');
    expect(judge.prompt).toContain('kappa');
    expect(judge.prompt).toContain('-0.20');
    expect(judge.prompt).toContain('codex:gpt-5.5');
    expect(judge.prompt).toContain('no-change');
    expect(validBacklogItem(judge)).not.toBeNull();
    const source = items.find((i) => i.id.startsWith('counterfactual-source-degraded-'))!;
    expect(source.title).toContain('codex:gpt-5.5');
    expect(source.prompt).toContain('25%');
  });

  it('needs the sample floor before a degraded rate means anything', async () => {
    await writeReport(reportJson({
      kappaByJudge: { 'thin:engine': judgeCell({ judgeEngine: 'thin:engine', sampleSize: COUNTERFACTUAL_MIN_SAMPLES - 1, kappa: -0.9 }) },
      calibrationBySource: { 'thin:source': sourceCell({ workSource: 'thin:source', sampleSize: COUNTERFACTUAL_MIN_SAMPLES - 1, accuracy: 0 }) },
    }));
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
  });

  it('stays quiet on healthy cells, quiet notes and empty reports', async () => {
    await writeReport(reportJson({
      kappaByJudge: { 'ok:engine': judgeCell({ judgeEngine: 'ok:engine', sampleSize: 4, agreementRate: 0.9, kappa: 0.6 }) },
      calibrationBySource: { 'ok:source': sourceCell({ workSource: 'ok:source', sampleSize: 4, accuracy: 0.9 }) },
      notes: ['2 outcome-linked trace(s) skipped (no recoverable diff)', 'no judged proposals with a recorded outcome found'],
    }));
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // A kappa at the bar (0.20 is not below 0.20) and accuracy at one half stay quiet.
    await writeReport(reportJson({
      kappaByJudge: { 'edge:engine': judgeCell({ judgeEngine: 'edge:engine', sampleSize: 3, kappa: 0.2, agreementRate: 0.5 }) },
      calibrationBySource: { 'edge:source': sourceCell({ workSource: 'edge:source', sampleSize: 3, accuracy: 0.5 }) },
    }));
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
  });

  it('classifies replay-failure notes into fixed kinds and never quotes them', async () => {
    await writeReport(reportJson({
      replayed: 0, agreements: 0, disagreements: 0,
      notes: ['no frontier judge client available — cannot re-judge'],
    }));
    const items = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('counterfactual-replay-note-')).toBe(true);
    expect(items[0]!.prompt).toContain('no frontier judge client');
    expect(items[0]!.prompt).toContain('resolveFrontierJudgeClient');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    // The class identity is hashed into the id — stable across refreshes.
    const again = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));

    await writeReport(reportJson({
      replayed: 0, agreements: 0, disagreements: 0,
      notes: ['no replayable proposals (outcomes present but diffs unrecoverable)'],
    }));
    const diffs = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.prompt).toContain('diff');

    await writeReport(reportJson({
      replayed: 0, agreements: 0, disagreements: 0,
      notes: ['no replayable proposals (merged proposal authority missing or unrecoverable)'],
    }));
    const authority = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(authority).toHaveLength(1);
    expect(authority[0]!.prompt).toContain('authority');

    await writeReport(reportJson({
      replayed: 0, agreements: 0, disagreements: 0,
      notes: ['unexpected error during counterfactual replay'],
    }));
    const errored = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(errored).toHaveLength(1);
    expect(errored[0]!.prompt).toContain('unexpected error');
  });

  it('treats a future-dated report as corrupt: unreadable when enabled, quiet when not', async () => {
    await writeReport(reportJson({ generatedAt: new Date(NOW_MS + 2 * HOUR_MS).toISOString() }));
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
    await enableCounterfactual();
    const items = await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['counterfactual-report-unreadable']);
  });

  it('emits only for the fleet repository', async () => {
    await writeReport(reportJson({
      kappaByJudge: { 'x:y': judgeCell({ judgeEngine: 'x:y' }) },
    }));
    const opts = { now: NOW_MS };
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/other', ...opts })).toEqual([]);
    expect(await counterfactualCalibrationBacklogItems({ repo: 'ashlrai/phantom-extra', ...opts })).toEqual([]);
    expect(await counterfactualCalibrationBacklogItems({ repo: 'phantom', ...opts })).toHaveLength(1);
    expect(await counterfactualCalibrationBacklogItems({ repo: 'AshlrAI/Phantom', ...opts })).toHaveLength(1);
  });

  it('derives stable ids across refreshes and scrubs quoted engine names', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    await writeReport(reportJson({
      kappaByJudge: { [`eng:${token}`]: judgeCell({ judgeEngine: `eng:${token}` }) },
      calibrationBySource: { [`src:${token}`]: sourceCell({ workSource: `src:${token}` }) },
    }));
    const opts = { repo: 'ashlrai/phantom', now: NOW_MS };
    const first = await counterfactualCalibrationBacklogItems(opts);
    const second = await counterfactualCalibrationBacklogItems(opts);
    expect(first).toHaveLength(2);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    for (const item of first) {
      expect(item.prompt).not.toContain(token);
      expect(validBacklogItem(item)).not.toBeNull();
    }
  });

  it('appends calibration items through discovery and dedupes on refresh', async () => {
    await writeReport(reportJson({
      kappaByJudge: { 'codex:gpt-5.5': judgeCell() },
    }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    // discoverBacklog reads the report with the real clock — stamp it at real
    // now, the fictional NOW_MS fixtures are for the injected-clock tests only.
    await writeReport(reportJson({
      generatedAt: new Date().toISOString(),
      kappaByJudge: { 'codex:gpt-5.5': judgeCell() },
    }));
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const calibrationItems = first.items.filter((i) => i.id.startsWith('counterfactual-'));
    expect(calibrationItems.length).toBeGreaterThanOrEqual(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(calibrationItems)).toBe(calibrationItems.length);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('counterfactual-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('counterfactual-'))).toHaveLength(calibrationItems.length);
  });
});
