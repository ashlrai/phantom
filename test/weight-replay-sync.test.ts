/**
 * weight-replay-sync.test.ts — the learned-weight replay producer.
 *
 * Covers the router.weight-replay.v1 row build (dataset fold -> proposal
 * weight table -> weights/logged policy replay), the content-hash dedup,
 * the journal read-back and the sync's state reporting. All hermetic:
 * temp dirs, injected outcome reads and injected journal tails — the live
 * readRouterOutcomes fold is never touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { cmdFleetRouterWeights } from '../src/cli/fleet-router-weights.js';
import {
  buildWeightReplayRow,
  parseWeightReplayRow,
  readLatestWeightReplay,
  scanWeightReplayTail,
  syncWeightReplay,
  WEIGHT_REPLAY_JOURNAL_RELATIVE,
  WEIGHT_REPLAY_SCHEMA,
  type WeightReplayRow,
} from '../src/core/router/weight-replay-sync.js';
import type { RouterOutcome, RouterOutcomeRead } from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const NOW = Date.parse('2026-11-20T12:00:00.000Z');

function outcome(over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id: 'RQ-X', lane: 'alpha', model: null, tier: 'work', work_class: null, repo: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    area: null, batch: null, batch_size: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    merged: null, reverted: null, ci_first_pass: null, cost_usd: null, pool_pct_used: null, wall_s: null,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, publish_class: null, publish_inferred: null,
    empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    task_outcome: null, lane_hint_blocked_by: null,
    skipped: null, skip_reason: null, skip_code: null,
    deferred: null, defer_reason: null, defer_repeat_of: null,
    noop: null, noop_reason: null, noop_repeat_of: null,
    market_lane: null, market_preferred: null, market_override: null, market_reasons: null,
    market_rejected: null, market_view: null,
    handoff_trigger: null, handoff_lane: null, handoff_target: null,
    provider_wall_trigger: null, provider_wall_pattern: null, provider_wall_lane: null,
    pool_kind: null, pool_mem_free_pct: null, pool_swap_gb: null,
    launch_mem_free_pct: null, launch_swap_gb: null,
    launch_fail_reason: null, launch_fail_class: null, launch_fail_action: null, launch_fail_attempt: null,
    node_outcome: null, node_id: null, node_pack: null,
    session_pool_id: null, session_pool_outcome: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    passk: null,
    dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
    ...over,
  };
}

/** Enough same-group merges to clear the 20-sample proposal floor, plus a refused group and a pending job. */
function fixtureOutcomes(): RouterOutcome[] {
  const merged = (n: number, lane: string, workClass: string): RouterOutcome[] =>
    Array.from({ length: n }, (_, i) => outcome({
      job_id: `RQ-M-${workClass}-${lane}-${i}`, lane, work_class: workClass,
      merged: true, wall_s: 100 + i, exit_code: 0, empty: false,
      cost_usd: 0.01 * (i + 1), tokens_total: 1000 + i,
    }));
  return [
    ...merged(20, 'alpha', 'code'),
    ...merged(5, 'beta', 'docs'),
    outcome({ job_id: 'RQ-PEND', lane: 'alpha', work_class: 'code', wall_s: 50, exit_code: 0, empty: false }),
    outcome({ job_id: 'RQ-HELD', lane: null, market_lane: null, work_class: null }),
  ];
}

function read(over: Partial<RouterOutcomeRead> = {}): RouterOutcomeRead {
  return {
    state: 'read', path: '/runs/metrics/jobs.jsonl', eval_state: 'missing',
    spend_state: 'missing', spend_truncated: false,
    market_state: 'missing', market_truncated: false,
    empty_tag_state: 'missing', empty_tag_truncated: false,
    merge_events_state: 'missing', merge_events_truncated: false,
    red_master_state: 'missing', red_master_truncated: false,
    revert_ledger_state: 'missing',
    authority_state: 'skipped',
    reward_state: 'missing', reward_truncated: false,
    launch_cost_state: 'missing', launch_cost_truncated: false,
    cross_review_state: 'missing', cross_review_truncated: false,
    review_signal_state: 'missing', review_signal_truncated: false,
    job_cost_state: 'missing', job_cost_truncated: false,
    outcomes: fixtureOutcomes(), malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    dupcheck_state: 'missing', dupcheck_truncated: false,
    ...over,
  };
}

const journalPath = (runsDir: string): string => join(runsDir, WEIGHT_REPLAY_JOURNAL_RELATIVE);

describe('buildWeightReplayRow', () => {
  it('folds outcomes into a deterministic router.weight-replay.v1 row', () => {
    const r = read();
    const row = buildWeightReplayRow(r, NOW);
    expect(row.schema).toBe(WEIGHT_REPLAY_SCHEMA);
    expect(row.at).toBe(new Date(NOW).toISOString());
    expect(row.evidence_sha).toMatch(/^[0-9a-f]{64}$/);
    // 20+5 merged + 1 pending + 1 held = 27 dataset jobs.
    expect(row.dataset.jobs).toBe(27);
    expect(row.dataset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.dataset.outcomes).toMatchObject({ merged: 25, pending: 1, held: 1 });
    // The (code, alpha) group clears the evidence floor; (docs, beta) refuses.
    expect(row.proposals.groups).toBe(2);
    expect(row.proposals.proposed).toBe(1);
    expect(row.proposals.refused).toBe(1);
    const codeAlpha = row.proposals.weight_table.find((w) => w.work_class === 'code' && w.lane === 'alpha');
    const docsBeta = row.proposals.weight_table.find((w) => w.work_class === 'docs' && w.lane === 'beta');
    expect(codeAlpha!.weight).toBeGreaterThan(0.5);
    expect(docsBeta!.weight).toBe(0.5);
    // Both policies replayed over the same dataset with honest metric reports.
    expect(row.policies.weights.name).toBe('weights');
    expect(row.policies.logged.name).toBe('logged');
    expect(row.policies.weights.coverage.jobs).toBe(27);
    expect(row.policies.logged.coverage.jobs).toBe(27);
    expect(row.policies.weights.mergeRate.n).toBeGreaterThan(0);
    expect(row.bootstrap.resamples).toBeGreaterThan(0);
    // Source states are recorded, truncated flags empty on a clean read.
    expect(row.sources['jobs']).toBe('read');
    expect(row.sources['job_cost']).toBe('missing');
    expect(row.sources['dupcheck']).toBe('missing');
    expect(row.truncated_sources).toEqual([]);
    // Determinism: same evidence + same clock -> byte-identical row.
    expect(buildWeightReplayRow(r, NOW)).toEqual(row);
    // A different clock changes only `at` — the dedup hash is time-free.
    const later = buildWeightReplayRow(r, NOW + 3_600_000);
    expect(later.evidence_sha).toBe(row.evidence_sha);
    expect(later.at).not.toBe(row.at);
  });

  it('moves the evidence hash when the outcome evidence moves', () => {
    const a = buildWeightReplayRow(read(), NOW);
    const grown = read({ outcomes: [...fixtureOutcomes(), outcome({ job_id: 'RQ-EXTRA', lane: 'alpha', work_class: 'code', merged: true })] });
    const b = buildWeightReplayRow(grown, NOW);
    expect(b.evidence_sha).not.toBe(a.evidence_sha);
    expect(b.dataset.jobs).toBe(28);
  });

  it('records a degraded side-ledger join in sources and truncated_sources', () => {
    const row = buildWeightReplayRow(read({
      job_cost_state: 'read', job_cost_truncated: true,
      spend_state: 'unreadable', spend_truncated: false,
      dupcheck_state: 'unreadable', dupcheck_truncated: true,
    }), NOW);
    expect(row.sources['job_cost']).toBe('read');
    expect(row.sources['spend']).toBe('unreadable');
    expect(row.sources['dupcheck']).toBe('unreadable');
    expect(row.truncated_sources).toEqual(['dupcheck', 'job_cost']);
  });
});

describe('parseWeightReplayRow / scanWeightReplayTail', () => {
  it('accepts a built row and rejects malformed evidence', () => {
    const row = buildWeightReplayRow(read(), NOW);
    expect(parseWeightReplayRow(JSON.parse(JSON.stringify(row)))).not.toBeNull();
    expect(parseWeightReplayRow({ schema: 'other.v1' })).toBeNull();
    const { evidence_sha: _drop, ...noSha } = row;
    expect(parseWeightReplayRow(noSha)).toBeNull();
    expect(parseWeightReplayRow({ ...row, at: 'not-a-date' })).toBeNull();
    expect(parseWeightReplayRow({ ...row, dataset: { ...row.dataset, jobs: -1 } })).toBeNull();
    expect(parseWeightReplayRow({
      ...row,
      policies: { ...row.policies, weights: { ...row.policies.weights, mergeRate: { value: 'x', n: 1 } } },
    })).toBeNull();
  });

  it('returns the newest valid row and counts newer garbage', () => {
    const older = buildWeightReplayRow(read(), NOW);
    const newer = buildWeightReplayRow(read({ outcomes: [...fixtureOutcomes(), outcome({ job_id: 'RQ-EXTRA', lane: 'alpha', work_class: 'code', merged: true })] }), NOW + 60_000);
    const text = [
      JSON.stringify(older),
      JSON.stringify(newer),
      '{"schema":"router.weight-replay.v1","at":',   // torn line, newer than the last valid row
      'not json at all',
      JSON.stringify({ schema: 'foreign.row' }),
      '',
    ].join('\n');
    const { row, invalidRows } = scanWeightReplayTail(text);
    expect(row!.evidence_sha).toBe(newer.evidence_sha);
    expect(invalidRows).toBe(3);
    expect(scanWeightReplayTail('garbage\nmore garbage').row).toBeNull();
  });
});

describe('syncWeightReplay', () => {
  it('reports unavailable when the jobs ledger was not read', async () => {
    const runs = makeTmp('weight-replay-');
    const result = await syncWeightReplay({
      runsDir: runs, now: () => NOW,
      readOutcomes: async () => read({ state: 'missing', outcomes: [] }),
    });
    expect(result.state).toBe('unavailable');
    expect(result.ledgerState).toBe('missing');
    expect(result.appended).toBe(0);
    // No journal file was created for an unavailable read.
    expect(() => readFileSync(journalPath(runs))).toThrow();
  });

  it('appends one row on a clean read, then dedups identical evidence', async () => {
    const runs = makeTmp('weight-replay-');
    const fixture = read();
    const first = await syncWeightReplay({
      runsDir: runs, now: () => NOW,
      readOutcomes: async () => fixture,
    });
    expect(first.state).toBe('ok');
    expect(first.appended).toBe(1);
    expect(first.datasetJobs).toBe(27);
    expect(first.evidenceSha).toMatch(/^[0-9a-f]{64}$/);

    const lines = readFileSync(journalPath(runs), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const stored = JSON.parse(lines[0]!);
    expect(stored.schema).toBe(WEIGHT_REPLAY_SCHEMA);
    expect(stored.evidence_sha).toBe(first.evidenceSha);

    // Same evidence, later clock: dedup hits, nothing appended.
    const second = await syncWeightReplay({
      runsDir: runs, now: () => NOW + 3_600_000,
      readOutcomes: async () => fixture,
    });
    expect(second.state).toBe('ok');
    expect(second.duplicate).toBe(true);
    expect(second.appended).toBe(0);
    expect(readFileSync(journalPath(runs), 'utf8').trim().split('\n')).toHaveLength(1);

    // Moved evidence: a new row records the new observation.
    const grown = read({ outcomes: [...fixtureOutcomes(), outcome({ job_id: 'RQ-EXTRA', lane: 'alpha', work_class: 'code', merged: true })] });
    const third = await syncWeightReplay({
      runsDir: runs, now: () => NOW + 7_200_000,
      readOutcomes: async () => grown,
    });
    expect(third.state).toBe('ok');
    expect(third.appended).toBe(1);
    expect(readFileSync(journalPath(runs), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('honors an injected journal tail for dedup without touching the filesystem', async () => {
    const runs = makeTmp('weight-replay-');
    const fixture = read();
    const row = buildWeightReplayRow(fixture, NOW);
    const existing = `${JSON.stringify(row)}\n`;
    const result = await syncWeightReplay({
      runsDir: runs, now: () => NOW + 60_000,
      readOutcomes: async () => fixture,
      journalText: existing,
    });
    expect(result.state).toBe('ok');
    expect(result.duplicate).toBe(true);
    expect(result.appended).toBe(0);
    // The injected tail skipped the real journal — no file was written.
    expect(() => readFileSync(journalPath(runs))).toThrow();
  });

  it('blocks the append when the journal cannot be read', async () => {
    const runs = makeTmp('weight-replay-');
    mkdirSync(join(runs, 'metrics', 'router-weight-replay.jsonl'), { recursive: true });
    const result = await syncWeightReplay({
      runsDir: runs, now: () => NOW,
      readOutcomes: async () => read(),
    });
    expect(result.state).toBe('ledger-blocked');
    expect(result.journalState).not.toBe('read');
    expect(result.journalState).not.toBe('missing');
    expect(result.appended).toBe(0);
    expect(result.datasetJobs).toBe(27);
  });

  it('reports error when the outcome read throws and skipped on abort', async () => {
    const runs = makeTmp('weight-replay-');
    const failed = await syncWeightReplay({
      runsDir: runs, now: () => NOW,
      readOutcomes: async () => { throw new Error('ledger exploded'); },
    });
    expect(failed.state).toBe('error');
    // The failure text the pass journal records — reported, not dropped.
    expect(failed.error).toContain('ledger exploded');
    const controller = new AbortController();
    controller.abort();
    const aborted = await syncWeightReplay({
      runsDir: runs, now: () => NOW, signal: controller.signal,
      readOutcomes: async () => read(),
    });
    expect(aborted.state).toBe('skipped');
    expect(aborted.appended).toBe(0);
  });
});

describe('readLatestWeightReplay', () => {
  it('reads the newest valid row from the journal tail', async () => {
    const runs = makeTmp('weight-replay-');
    const fixture = read();
    await syncWeightReplay({ runsDir: runs, now: () => NOW, readOutcomes: async () => fixture });
    const grown = read({ outcomes: [...fixtureOutcomes(), outcome({ job_id: 'RQ-EXTRA', lane: 'alpha', work_class: 'code', merged: true })] });
    await syncWeightReplay({ runsDir: runs, now: () => NOW + 60_000, readOutcomes: async () => grown });
    const latest = await readLatestWeightReplay({ runsDir: runs });
    expect(latest.state).toBe('read');
    expect(latest.row).not.toBeNull();
    expect(latest.row!.dataset.jobs).toBe(28);
    expect(latest.row!.policies.weights.coverage.jobs).toBe(28);
  });

  it('reports missing when no journal exists', async () => {
    const runs = makeTmp('weight-replay-');
    const latest = await readLatestWeightReplay({ runsDir: runs });
    expect(latest.state).toBe('missing');
    expect(latest.row).toBeNull();
  });
});

describe('phm fleet router-weights replay surface', () => {
  it('prints the recorded replay verdict beside the proposals in text and JSON', async () => {
    const runs = makeTmp('weight-replay-cli-');
    mkdirSync(join(runs, 'metrics'), { recursive: true });
    // A minimal jobs ledger the proposals fold can read: one merged job.
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ event: 'launch', job: 'RQ-1', repo: 'phantom', lane: 'alpha', tier: 'work', model: 'm1', ts: '2026-11-01T00:00:00Z' }),
      JSON.stringify({ event: 'finish', job: 'RQ-1', lane: 'alpha', wall_s: 60, exit_code: 0, empty: false, ts: '2026-11-01T00:01:00Z' }),
      JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-1', url: 'https://github.com/o/r/pull/1', mergedAt: '2026-11-01T01:00:00Z', ts: '2026-11-01T01:00:00Z' }),
      '',
    ].join('\n'));
    // Journal a replay row built over the same synthetic evidence.
    const row: WeightReplayRow = buildWeightReplayRow(read(), NOW);
    writeFileSync(journalPath(runs), `${JSON.stringify(row)}\n`);

    const logged: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { logged.push(args.join(' ')); };
    try {
      const code = await cmdFleetRouterWeights(['--runs-dir', runs]);
      expect(code).toBe(0);
      const text = logged.join('\n');
      expect(text).toContain('replay 2026-11-20T12:00:00.000Z:');
      expect(text).toContain('weights mergeRate=');
      expect(text).toContain('in-sample evidence_sha=');

      logged.length = 0;
      const jsonCode = await cmdFleetRouterWeights(['--runs-dir', runs, '--json']);
      expect(jsonCode).toBe(0);
      const report = JSON.parse(logged.join('\n'));
      expect(report.replay_state).toBe('read');
      expect(report.latest_replay.evidence_sha).toBe(row.evidence_sha);
      expect(report.latest_replay.policies.weights.name).toBe('weights');
    } finally {
      console.log = original;
    }
  });
});
