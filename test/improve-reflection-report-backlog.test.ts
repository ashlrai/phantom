import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  REFLECTION_FAILURE_TOTAL_MIN,
  REFLECTION_MIN_DAYS,
  REFLECTION_MIN_REPORTS,
  reflectionReportBacklogItems,
} from '../src/core/improve/reflection-report-backlog.js';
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
  home = await mkdtemp(join(tmpdir(), 'improve-reflection-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const reportsDir = (): string => join(home, '.ashlr', 'learn', 'reports');
const configPath = (): string => join(home, '.ashlr', 'config.json');

/** Enable foundry.selfImprove the way the standing config would in ~/.ashlr/config.json. */
const enableSelfImprove = async (): Promise<void> => {
  await mkdir(join(home, '.ashlr'), { recursive: true });
  await writeFile(configPath(), `${JSON.stringify({ foundry: { selfImprove: true } })}\n`);
};

interface ReportOpts {
  generatedAt?: string;
  since?: string;
  window?: string | null;
  swarmsAnalyzed?: number;
  swarmsDone?: number;
  swarmsFailed?: number;
  successRate?: number;
  avgCostUsd?: number | null;
  totalCostUsd?: number | null;
  localShare?: number | null;
  effectivenessPct?: number | null;
  topFailures?: unknown[];
  goalCategories?: unknown[];
  extra?: Record<string, unknown>;
}

const failureMode = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: 'npm ERR! code ERESOLVE',
  label: 'npm ERR! code ERESOLVE unable to resolve dependency tree',
  count: 3,
  phases: ['build'],
  exampleSwarmIds: ['swarm-1'],
  ...over,
});

const goalCategory = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  category: 'refactor',
  swarms: 5,
  avgCostUsd: 0.5,
  avgTokens: 12000,
  successRate: 0.4,
  ...over,
});

const reportJson = (opts: ReportOpts = {}): string => {
  const done = opts.swarmsDone ?? 6;
  const failed = opts.swarmsFailed ?? 2;
  const analyzed = opts.swarmsAnalyzed ?? done + failed;
  const terminal = done + failed;
  return JSON.stringify({
    generatedAt: opts.generatedAt ?? new Date(NOW_MS - HOUR_MS).toISOString(),
    since: opts.since ?? new Date(NOW_MS - 30 * DAY_MS).toISOString(),
    window: opts.window === undefined ? null : opts.window,
    swarmsAnalyzed: analyzed,
    swarmsDone: done,
    swarmsFailed: failed,
    successRate: opts.successRate ?? (terminal > 0 ? done / terminal : 0),
    avgCostUsd: opts.avgCostUsd === undefined ? 0.25 : opts.avgCostUsd,
    avgTokens: 9000,
    totalCostUsd: opts.totalCostUsd === undefined ? 2 : opts.totalCostUsd,
    localShare: opts.localShare === undefined ? 0.5 : opts.localShare,
    topFailures: opts.topFailures ?? [],
    goalCategories: opts.goalCategories ?? [],
    delta: {
      previousAt: null,
      effectivenessPct: opts.effectivenessPct ?? null,
      costPct: null,
      localSharePct: null,
      headline: '',
    },
    genome: {
      totalEntries: 10,
      projects: 2,
      hubEntries: 8,
      sizeBytes: 4096,
      lastLearnedAt: null,
      embeddingsAvailable: false,
    },
    ...opts.extra,
  });
};

/** Write one snapshot file named <generatedAt-ms>.json, matching saveReport's stem. */
const writeReport = async (body: string, generatedAt?: string): Promise<void> => {
  await mkdir(reportsDir(), { recursive: true });
  const stem = generatedAt !== undefined
    ? String(Date.parse(generatedAt))
    : String(Date.now());
  await writeFile(join(reportsDir(), `${stem}.json`), body);
};

/** Write `count` snapshots spread across `days` distinct UTC days ending at NOW; the body's generatedAt matches its filename stem. */
const writeSeries = async (
  bodyFor: (generatedAt: string, index: number) => string,
  count: number,
  days: number,
): Promise<void> => {
  await mkdir(reportsDir(), { recursive: true });
  for (let i = 0; i < count; i += 1) {
    // Spread evenly backwards from NOW across the requested day span.
    const dayOffset = Math.floor((i * days) / count);
    const generatedAt = new Date(NOW_MS - HOUR_MS - dayOffset * DAY_MS - (i % 3) * HOUR_MS).toISOString();
    await writeFile(join(reportsDir(), `${Date.parse(generatedAt)}.json`), bodyFor(generatedAt, i));
  }
};

describe('reflectionReportBacklogItems', () => {
  it('emits flag-on-no-reports only when the flag is on and the directory has no candidates', async () => {
    // Flag off (no config): a missing stream is the correct dormant state.
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableSelfImprove();
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('reflection-flag-on-no-reports');
    expect(items[0]!.priority).toBe(3);
    expect(items[0]!.area).toBe('reflection');
    expect(items[0]!.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    expect(items[0]!.prompt).toContain('foundry.selfImprove');
    expect(items[0]!.prompt).toContain('learn/reports');
    expect(items[0]!.prompt).toContain('runReflectionCycle');
    expect(items[0]!.prompt).toContain('no-change');

    // An existing-but-empty directory is the same signal.
    await mkdir(reportsDir(), { recursive: true });
    const empty = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(empty.map((i) => i.id)).toEqual(['reflection-flag-on-no-reports']);
  });

  it('emits reports-unreadable only when the flag is on and every candidate fails validation', async () => {
    await writeReport('{not json');
    // Flag off + corrupt files: dormant machinery, no item.
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableSelfImprove();
    const badJson = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(badJson.map((i) => i.id)).toEqual(['reflection-reports-unreadable']);

    // Valid JSON but shape-drifted (missing the report contract): same cell.
    await writeReport(JSON.stringify({ hello: 'world' }));
    const drifted = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    // The first corrupt file plus the drifted one are both unreadable —
    // two candidates, zero valid.
    expect(drifted.map((i) => i.id)).toEqual(['reflection-reports-unreadable']);
    expect(drifted[0]!.prompt).toContain('ReflectionReport');
  });

  it('emits report-stale for an enabled flag whose newest snapshot aged out of the window', async () => {
    const staleAt = new Date(NOW_MS - 10 * DAY_MS).toISOString();
    await writeReport(reportJson({ generatedAt: staleAt }));
    // Flag off + stale report: old evidence on dormant machinery, no item.
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    await enableSelfImprove();
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['reflection-report-stale']);
    expect(items[0]!.title).toContain('10 day(s) old');
    expect(items[0]!.prompt).toContain('10 day(s) ago');
  });

  it('emits report-future-dated when the newest snapshot is stamped past the skew ceiling', async () => {
    await writeReport(reportJson({ generatedAt: new Date(NOW_MS + 2 * HOUR_MS).toISOString() }));
    // Flag off: corrupt evidence on dormant machinery folds nothing.
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
    await enableSelfImprove();
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['reflection-report-future-dated']);
    expect(items[0]!.prompt).toContain('future');
  });

  it('folds a recurring failure mode only at the reports/days/total bars', async () => {
    // Below the report bar: same mode in 3 snapshots — under REFLECTION_MIN_REPORTS.
    await writeSeries(
      (generatedAt) => reportJson({ generatedAt, topFailures: [failureMode()] }),
      REFLECTION_MIN_REPORTS - 1,
      REFLECTION_MIN_DAYS,
    );
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // At the bars: 4 snapshots across 3 distinct UTC days, total count 12.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeSeries(
      (generatedAt) => reportJson({ generatedAt, topFailures: [failureMode()] }),
      REFLECTION_MIN_REPORTS,
      REFLECTION_MIN_DAYS,
    );
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    const mode = items.filter((i) => i.id.startsWith('reflection-failure-mode-recurring-'));
    expect(mode).toHaveLength(1);
    expect(mode[0]!.title).toContain('ERESOLVE');
    expect(mode[0]!.prompt).toContain('clusterFailures');
    expect(mode[0]!.prompt).toContain('deriveTuning');
    expect(mode[0]!.prompt).toContain('no-change');
    expect(validBacklogItem(mode[0]!)).not.toBeNull();
  });

  it('never mixes window populations when counting recurrence', async () => {
    const at = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();
    const put = async (msAgo: number, window: string | null): Promise<void> => {
      const generatedAt = at(msAgo);
      await writeFile(
        join(reportsDir(), `${Date.parse(generatedAt)}.json`),
        reportJson({ generatedAt, window, topFailures: [failureMode()] }),
      );
    };
    await mkdir(reportsDir(), { recursive: true });
    // The same failure key in daemon-window (null) and '--since all'
    // reports: two populations of 2 snapshots each — neither reaches
    // the bars, and no filename stems collide.
    await put(HOUR_MS, null);
    await put(DAY_MS + 2 * HOUR_MS, null);
    await put(3 * HOUR_MS, 'all');
    await put(2 * DAY_MS + HOUR_MS, 'all');
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Two more 'all'-window snapshots reach the bars inside their own
    // group while the default group stays under it.
    await put(3 * DAY_MS + HOUR_MS, 'all');
    await put(4 * DAY_MS + HOUR_MS, 'all');
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    const mode = items.filter((i) => i.id.startsWith('reflection-failure-mode-recurring-'));
    expect(mode).toHaveLength(1);
    expect(mode[0]!.prompt).toContain("window 'all'");
    expect(mode[0]!.prompt).toContain('4 of 4');
  });

  it('needs the recorded-failure floor before recurrence means anything', async () => {
    // 4 snapshots across 3 days but count 1 each — total 4 < REFLECTION_FAILURE_TOTAL_MIN.
    await writeSeries(
      (generatedAt) => reportJson({ generatedAt, topFailures: [failureMode({ count: 1 })] }),
      REFLECTION_MIN_REPORTS,
      REFLECTION_MIN_DAYS,
    );
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);
    expect(REFLECTION_FAILURE_TOTAL_MIN).toBeGreaterThan(4);
  });

  it('folds a struggling goal category only while the latest snapshot still fails it', async () => {
    // i=0 is the newest snapshot (dayOffset 0); it alone carries latestRate.
    const series = (latestRate: number) => (generatedAt: string, i: number) => reportJson({
      generatedAt,
      goalCategories: [goalCategory({ successRate: i === 0 ? latestRate : 0.4 })],
    });
    // Category recurring at the bars but healthy in the latest snapshot: quiet.
    await writeSeries(series(0.9), REFLECTION_MIN_REPORTS, REFLECTION_MIN_DAYS);
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Latest snapshot still under the floor with the sample bar met.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeSeries(series(0.4), REFLECTION_MIN_REPORTS, REFLECTION_MIN_DAYS);
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    const cat = items.filter((i) => i.id.startsWith('reflection-goal-category-struggling-'));
    expect(cat).toHaveLength(1);
    expect(cat[0]!.title).toContain('refactor');
    expect(cat[0]!.prompt).toContain('40%');
    expect(cat[0]!.prompt).toContain('deriveTuning');
    expect(validBacklogItem(cat[0]!)).not.toBeNull();
  });

  it('emits success-rate-low only on the newest fresh snapshot at the terminal floor', async () => {
    // Healthy fleet: quiet.
    await writeReport(reportJson({ swarmsDone: 9, swarmsFailed: 1 }));
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // Below the terminal floor even at 0%: a 2-swarm sample is noise.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeReport(reportJson({ swarmsDone: 0, swarmsFailed: 2, successRate: 0 }));
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // 3 of 8 terminal succeeded — under the floor at the sample bar.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeReport(reportJson({ swarmsDone: 3, swarmsFailed: 5, swarmsAnalyzed: 9, successRate: 3 / 8 }));
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items.map((i) => i.id)).toEqual(['reflection-success-rate-low']);
    expect(items[0]!.title).toContain('3/8');
    expect(items[0]!.prompt).toContain('terminal');
    expect(items[0]!.prompt).toContain('deriveTuning');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('stays quiet on healthy streams, empty reports and missing optional fields', async () => {
    await writeReport(reportJson());
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS })).toEqual([]);

    // A snapshot with zero analyzed swarms and no arrays still validates.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeReport(reportJson({
      swarmsAnalyzed: 0, swarmsDone: 0, swarmsFailed: 0, successRate: 0,
      avgCostUsd: null, totalCostUsd: null, localShare: null, effectivenessPct: null,
      topFailures: undefined, goalCategories: undefined,
    }));
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeReport(reportJson({ swarmsDone: 0, swarmsFailed: 8, successRate: 0 }));
    const opts = { now: NOW_MS };
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/other', ...opts })).toEqual([]);
    expect(await reflectionReportBacklogItems({ repo: 'ashlrai/phantom-extra', ...opts })).toEqual([]);
    expect(await reflectionReportBacklogItems({ repo: 'phantom', ...opts })).toHaveLength(1);
    expect(await reflectionReportBacklogItems({ repo: 'AshlrAI/Phantom', ...opts })).toHaveLength(1);
  });

  it('derives stable ids across refreshes and scrubs quoted failure text', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    await writeSeries(
      (generatedAt) => reportJson({
        generatedAt,
        topFailures: [failureMode({
          key: `err:${token}`,
          label: `token ${token} leaked into error`,
        })],
      }),
      REFLECTION_MIN_REPORTS,
      REFLECTION_MIN_DAYS,
    );
    const opts = { repo: 'ashlrai/phantom', now: NOW_MS };
    const first = await reflectionReportBacklogItems(opts);
    const second = await reflectionReportBacklogItems(opts);
    const mode = first.filter((i) => i.id.startsWith('reflection-failure-mode-recurring-'));
    expect(mode).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    for (const item of first) {
      expect(item.prompt).not.toContain(token);
      expect(validBacklogItem(item)).not.toBeNull();
    }
  });

  it('still folds cells when some snapshot files are corrupt', async () => {
    await writeReport('{broken');
    await writeReport(reportJson({ swarmsDone: 0, swarmsFailed: 8, successRate: 0 }));
    const items = await reflectionReportBacklogItems({ repo: 'ashlrai/phantom', now: NOW_MS });
    // One valid snapshot at the success floor: the cell folds, no
    // machinery item (flag off), corrupt file is skipped silently.
    expect(items.map((i) => i.id)).toEqual(['reflection-success-rate-low']);
  });

  it('appends reflection items through discovery and dedupes on refresh', async () => {
    await writeReport(reportJson({ swarmsDone: 0, swarmsFailed: 8, successRate: 0 }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    // discoverBacklog reads the stream with the real clock — stamp the
    // snapshot at real now, the fictional NOW_MS fixtures are for the
    // injected-clock tests only.
    await rm(reportsDir(), { recursive: true, force: true });
    await writeReport(reportJson({
      generatedAt: new Date().toISOString(),
      swarmsDone: 0, swarmsFailed: 8, successRate: 0,
    }));
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const reflectionItems = first.items.filter((i) => i.id.startsWith('reflection-'));
    expect(reflectionItems.length).toBeGreaterThanOrEqual(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(reflectionItems)).toBe(reflectionItems.length);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('reflection-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('reflection-'))).toHaveLength(reflectionItems.length);
  });
});
