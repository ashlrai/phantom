import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendMetricsProducerPassError,
  appendOutsidePrTelemetrySyncPass,
  appendPrTelemetrySyncPass,
  appendRewardSyncPass,
  appendSessionTelemetrySyncPass,
  metricsProducerPassJournalPath,
  metricsProducerPassJournalRelative,
  METRICS_PRODUCER_NAMES,
} from '../src/core/improve/metrics-producer-pass-journal.js';
import type { MetricsProducerName } from '../src/core/improve/metrics-producer-pass-journal.js';
import type { RewardFeedResult } from '../src/core/metrics/reward-feed.js';
import type { PrLifecycleSyncResult } from '../src/core/metrics/pr-lifecycle.js';
import type { SessionLifecycleSyncResult } from '../src/core/metrics/session-lifecycle.js';
import type { OutsidePrLifecycleSyncResult } from '../src/core/metrics/outside-pr-lifecycle.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-metrics-producer-journal-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function rewardPass(over: Partial<RewardFeedResult> = {}): RewardFeedResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    truncated: false,
    spendState: 'read',
    folded: 12,
    skippedRecorded: 3,
    recorded: 9,
    duplicates: 0,
    conflicts: 0,
    invalid: 0,
    path: '/ashlr/metrics/reward-signals.jsonl',
    ...over,
  };
}

function prPass(over: Partial<PrLifecycleSyncResult> = {}): PrLifecycleSyncResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    truncated: false,
    folded: 8,
    ambiguous: 1,
    opened: 2,
    skippedRecorded: 4,
    recorded: 6,
    invalid: 0,
    path: '/ashlr/metrics/events.jsonl',
    ...over,
  };
}

function sessionPass(over: Partial<SessionLifecycleSyncResult> = {}): SessionLifecycleSyncResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    spendState: 'read',
    marketState: 'read',
    marketTruncated: false,
    truncated: false,
    launches: 10,
    finishes: 9,
    launchFailures: 1,
    candidates: 18,
    skippedRecorded: 5,
    recorded: 13,
    invalid: 0,
    path: '/ashlr/metrics/events.jsonl',
    ...over,
  };
}

function outsidePass(over: Partial<OutsidePrLifecycleSyncResult> = {}): OutsidePrLifecycleSyncResult {
  return {
    state: 'read',
    journalPath: '/runs/metrics/outside-pr-outcomes.jsonl',
    truncated: false,
    folded: 6,
    ignored: 0,
    undated: 1,
    opened: 1,
    skippedRecorded: 2,
    recorded: 4,
    invalid: 0,
    path: '/ashlr/metrics/events.jsonl',
    ...over,
  };
}

async function rowsFor(name: MetricsProducerName): Promise<Array<Record<string, unknown>>> {
  const path = metricsProducerPassJournalPath(name, dir);
  return (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRewardSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendRewardSyncPass(rewardPass(), { runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rowsFor('reward-sync');
    expect(row).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [] });
    expect(row!['detail']).toContain('folded=12');
    expect(row!['detail']).toContain('recorded=9');
    expect(row!['detail']).toContain('conflicts=0');
    expect(row!['detail']).toContain('src=jobs:read spend:read');
  });

  it('signals jobs-ledger degradation on every non-read state', async () => {
    appendRewardSyncPass(rewardPass({ state: 'missing', folded: 0, skippedRecorded: 0, recorded: 0, spendState: 'not-read' }), { runsDir: dir });
    const [row] = await rowsFor('reward-sync');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-jobs-missing']);
    expect(row!['detail']).toContain('jobs:missing');
    // 'not-read' on the join source is designed — detail only, no signal.
    expect(row!['detail']).toContain('spend:not-read');
  });

  it('signals degraded join sources and write-boundary refusals', async () => {
    appendRewardSyncPass(rewardPass({
      spendState: 'unreadable',
      invalid: 2,
      conflicts: 3,
    }), { runsDir: dir });
    const [row] = await rowsFor('reward-sync');
    expect(row!['signals']).toEqual(['src-spend-unreadable', 'invalid-rows', 'conflicts-rows']);
    expect(row).toMatchObject({ state: 'degraded' });
  });

  it('treats a missing or not-read spend ledger as a designed absence', async () => {
    appendRewardSyncPass(rewardPass({ spendState: 'missing' }), { runsDir: dir });
    const [row] = await rowsFor('reward-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('spend:missing');
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendRewardSyncPass(rewardPass({ state: 'error', folded: 0, skippedRecorded: 0, recorded: 0, spendState: 'not-read' }), { runsDir: dir });
    const [row] = await rowsFor('reward-sync');
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toBe('error=producer sync failed');
    expect(row!['detail']).not.toContain('folded=0');
  });
});

describe('appendPrTelemetrySyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row', async () => {
    appendPrTelemetrySyncPass(prPass(), { runsDir: dir });
    const [row] = await rowsFor('pr-telemetry-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('ambiguous=1');
    expect(row!['detail']).toContain('opened=2');
    expect(row!['detail']).toContain('src=jobs:read');
  });

  it('signals telemetry-unreadable as pass-error and not-file as a degraded source', async () => {
    appendPrTelemetrySyncPass(prPass({ state: 'telemetry-unreadable', folded: 0, opened: 0, skippedRecorded: 0, recorded: 0, invalid: 0 }), { runsDir: dir });
    let [row] = await rowsFor('pr-telemetry-sync');
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });

    await rm(metricsProducerPassJournalPath('pr-telemetry-sync', dir));
    appendPrTelemetrySyncPass(prPass({ state: 'not-file', folded: 0, opened: 0, skippedRecorded: 0, recorded: 0, invalid: 0 }), { runsDir: dir });
    [row] = await rowsFor('pr-telemetry-sync');
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-jobs-not-file'] });
  });

  it('signals invalid rows at the write boundary', async () => {
    appendPrTelemetrySyncPass(prPass({ invalid: 4 }), { runsDir: dir });
    const [row] = await rowsFor('pr-telemetry-sync');
    expect(row!['signals']).toEqual(['invalid-rows']);
  });
});

describe('appendSessionTelemetrySyncPass', () => {
  it('journals a healthy pass with all three source states', async () => {
    appendSessionTelemetrySyncPass(sessionPass(), { runsDir: dir });
    const [row] = await rowsFor('session-telemetry-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('launches=10');
    expect(row!['detail']).toContain('candidates=18');
    expect(row!['detail']).toContain('src=jobs:read spend:read market:read');
  });

  it('signals only the degraded join source among spend and market', async () => {
    appendSessionTelemetrySyncPass(sessionPass({
      spendState: 'missing',
      marketState: 'unreadable',
      invalid: 1,
    }), { runsDir: dir });
    const [row] = await rowsFor('session-telemetry-sync');
    // spend 'missing' is designed (no api-spend rows yet); market 'unreadable' is not.
    expect(row!['signals']).toEqual(['src-market-unreadable', 'invalid-rows']);
    expect(row!['detail']).toContain('spend:missing');
    expect(row!['detail']).toContain('marketTrunc=false');
  });

  it('signals jobs-ledger missing while join sources stay not-read', async () => {
    appendSessionTelemetrySyncPass(sessionPass({
      state: 'missing',
      spendState: 'not-read',
      marketState: 'not-read',
      launches: 0, finishes: 0, launchFailures: 0, candidates: 0, skippedRecorded: 0, recorded: 0, invalid: 0,
    }), { runsDir: dir });
    const [row] = await rowsFor('session-telemetry-sync');
    expect(row!['signals']).toEqual(['src-jobs-missing']);
  });
});

describe('appendOutsidePrTelemetrySyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row', async () => {
    appendOutsidePrTelemetrySyncPass(outsidePass(), { runsDir: dir });
    const [row] = await rowsFor('outside-pr-telemetry-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('folded=6');
    expect(row!['detail']).toContain('undated=1');
    expect(row!['detail']).toContain('src=outsideJournal:read');
  });

  it('treats a missing outside-PR journal as a designed absence', async () => {
    appendOutsidePrTelemetrySyncPass(outsidePass({
      state: 'missing', folded: 0, ignored: 0, undated: 0, opened: 0, skippedRecorded: 0, recorded: 0, invalid: 0,
    }), { runsDir: dir });
    const [row] = await rowsFor('outside-pr-telemetry-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('outsideJournal:missing');
  });

  it('signals an unreadable journal, ignored rows and invalid rows', async () => {
    appendOutsidePrTelemetrySyncPass(outsidePass({
      state: 'unreadable', folded: 0, ignored: 0, undated: 0, opened: 0, skippedRecorded: 0, recorded: 0, invalid: 0,
    }), { runsDir: dir });
    let [row] = await rowsFor('outside-pr-telemetry-sync');
    expect(row!['signals']).toEqual(['src-outsideJournal-unreadable']);

    await rm(metricsProducerPassJournalPath('outside-pr-telemetry-sync', dir));
    appendOutsidePrTelemetrySyncPass(outsidePass({ ignored: 5, invalid: 2 }), { runsDir: dir });
    [row] = await rowsFor('outside-pr-telemetry-sync');
    expect(row!['signals']).toEqual(['invalid-rows', 'ignored-rows']);
  });
});

describe('appendMetricsProducerPassError', () => {
  it('journals a thrown pass as an error row under the named producer', async () => {
    appendMetricsProducerPassError('session-telemetry-sync', 'module blew up: nope', {
      runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rowsFor('session-telemetry-sync');
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
    // The other producers' journals were never touched.
    await expect(readFile(metricsProducerPassJournalPath('reward-sync', dir), 'utf8')).rejects.toThrow();
  });
});

describe('journal paths', () => {
  it('derives one improve-<job>.jsonl per producer under runsDir/metrics', () => {
    expect(METRICS_PRODUCER_NAMES).toEqual([
      'reward-sync', 'pr-telemetry-sync', 'session-telemetry-sync', 'outside-pr-telemetry-sync',
    ]);
    for (const name of METRICS_PRODUCER_NAMES) {
      expect(metricsProducerPassJournalRelative(name)).toBe(join('metrics', `improve-${name}.jsonl`));
      expect(metricsProducerPassJournalPath(name, '/tmp/runs')).toBe(join('/tmp/runs', 'metrics', `improve-${name}.jsonl`));
    }
  });
});
