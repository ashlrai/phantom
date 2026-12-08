import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildRouterOutcomesReport,
  routerOutcomeLines,
} from '../src/cli/router-outcomes.js';
import {
  foldRedMasterEvents,
  readRouterOutcomes,
  type RouterOutcome,
  type RouterOutcomeRead,
} from '../src/core/router/outcomes.js';
import {
  RED_MASTER_OUTCOMES_MAX_CELLS,
  foldRedMasterOutcomes,
} from '../src/core/router/red-master-outcomes.js';
import { buildRouterWeightProposalReport, proposeRouterWeights } from '../src/core/router/weight-proposals.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: 'code', repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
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
    session_pool_outcome: null, session_pool_id: null,
    recovery_parent: null, recovery_reason: null,
    spawned_recovery: null, spawned_recovery_child: null,
    merge_queue: null, cross_review: null, review_load: null, red_master: null,
    launch_cost_status: null, launch_peak_processes: null, launch_mean_cpu_pct: null, launch_peak_cpu_pct: null,
    modeled_cost_usd: null,
    task_hash: null, prompt_hash: null, base_sha: null, rebase_hash: null,
    publish_class: null, publish_inferred: null,
    passk: null,
    ...over,
  } as RouterOutcome;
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
    authority_state: 'missing',
    reward_state: 'missing', reward_truncated: false,
    launch_cost_state: 'missing', launch_cost_truncated: false,
    cross_review_state: 'missing', cross_review_truncated: false,
    review_signal_state: 'missing', review_signal_truncated: false,
    job_cost_state: 'missing', job_cost_truncated: false,
    outcomes: [], malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0, truncated: false,
    ...over,
  } as RouterOutcomeRead;
}

/** One contract-valid red-master row; ET stamps are the writer's own format. */
function incident(over: {
  detected?: string; sha?: string | null; culpritPr?: number | null;
  fixPr?: number | null; fixed?: string | null; minutes?: number | null;
} = {}): string {
  return JSON.stringify({
    detected_et: over.detected ?? '2026-11-01 05:30:00 EST',
    culprit_sha: over.sha === undefined ? 'abc1234' : over.sha,
    culprit_pr: over.culpritPr === undefined ? 100 : over.culpritPr,
    fix_pr: over.fixPr === undefined ? null : over.fixPr,
    fixed_et: over.fixed === undefined ? null : over.fixed,
    minutes_to_fix: over.minutes === undefined ? null : over.minutes,
  });
}

// 2026-11-01 05:30:00 EST == 2026-11-01T10:30:00.000Z; 06:30 EDT == 10:30Z too.
const DETECTED_ISO = '2026-11-01T10:30:00.000Z';
const FIXED_ISO = '2026-11-01T12:30:00.000Z';

describe('foldRedMasterEvents', () => {
  it('claims each culprit PR under both hub labels with its newest incident', () => {
    const folded = foldRedMasterEvents([
      // PR 100 broke twice: an older resolved incident and a newer
      // unresolved re-break — the re-break is the current state.
      incident({ detected: '2026-10-30 08:00:00 EST', fixPr: 90, fixed: '2026-10-30 09:00:00 EST', minutes: 60 }),
      incident({ detected: '2026-11-01 05:30:00 EST' }),
      // PR 101 resolved inside the window.
      incident({ detected: '2026-11-01 06:30:00 EDT', culpritPr: 101, fixPr: 102, fixed: '2026-11-01 07:30:00 EDT', minutes: 60 }),
      // A PR-less row and a malformed line never fold.
      incident({ culpritPr: null }),
      'not json',
    ].join('\n'));
    expect(folded.get('ashlrai/phantom#100')).toEqual({
      detected_at: DETECTED_ISO, culprit_sha: 'abc1234',
      fix_pr: null, fixed_at: null, minutes_to_fix: null,
    });
    expect(folded.get('ashlrai/ashlr-hub#100')).toEqual(folded.get('ashlrai/phantom#100'));
    expect(folded.get('ashlrai/phantom#101')).toEqual({
      detected_at: DETECTED_ISO, culprit_sha: 'abc1234',
      fix_pr: 102, fixed_at: '2026-11-01T11:30:00.000Z', minutes_to_fix: 60,
    });
    expect(folded.get('ashlrai/ashlr-hub#101')).toEqual(folded.get('ashlrai/phantom#101'));
    expect(folded.size).toBe(4);
  });

  it('lets the last row per incident key stand so a later fix resolves it', () => {
    const folded = foldRedMasterEvents([
      incident({ detected: '2026-11-01 05:30:00 EST' }),
      incident({ detected: '2026-11-01 05:30:00 EST', fixPr: 105, fixed: '2026-11-01 06:30:00 EST', minutes: 60 }),
    ].join('\n'));
    expect(folded.get('ashlrai/phantom#100')).toEqual({
      detected_at: DETECTED_ISO, culprit_sha: 'abc1234',
      fix_pr: 105, fixed_at: '2026-11-01T11:30:00.000Z', minutes_to_fix: 60,
    });
  });

  it('breaks a same-instant incident tie toward the later-appended row', () => {
    const folded = foldRedMasterEvents([
      incident({ detected: '2026-11-01 05:30:00 EST', sha: 'aaa1111' }),
      incident({ detected: '2026-11-01 05:30:00 EST', sha: 'bbb2222', fixPr: 106, fixed: '2026-11-01 06:30:00 EST', minutes: 30 }),
    ].join('\n'));
    // Different culprit shas are different incident keys; the tie goes
    // to the later append, so the resolved row stands.
    expect(folded.get('ashlrai/phantom#100')).toMatchObject({ culprit_sha: 'bbb2222', fix_pr: 106 });
  });

  it('skips rows that fail the writer contract', () => {
    const folded = foldRedMasterEvents([
      incident({ detected: 'not a stamp' }),
      incident({ detected: '2026-11-01 05:30:00 PST' }),
      incident({ detected: '2026-13-01 05:30:00 EST' }),
      // fixed_et set without minutes_to_fix splits the fix triple.
      incident({ fixed: '2026-11-01 06:30:00 EST' }),
      // minutes_to_fix set without fixed_et splits it the other way.
      incident({ minutes: 45 }),
      incident({ sha: 'not-hex!' }),
      incident({ culpritPr: 0 }),
      incident({ fixPr: -3, fixed: '2026-11-01 06:30:00 EST', minutes: 60 }),
      '{"detected_et":',
      'null',
      '',
    ].join('\n'));
    expect(folded.size).toBe(0);
  });

  it('bounds the fold to the report start: late detections drop, late fixes read unresolved', () => {
    const through = Date.parse('2026-11-01T11:00:00.000Z');
    const folded = foldRedMasterEvents([
      // Detected before the cutoff, fixed after it: at report time the
      // incident stood unresolved — the whole fix triple stays null.
      incident({ detected: '2026-11-01 05:30:00 EST', fixPr: 107, fixed: '2026-11-01 07:30:00 EST', minutes: 120 }),
      // Detected after the cutoff entirely: never joins.
      incident({ detected: '2026-11-01 08:00:00 EST', culpritPr: 101 }),
      // Detected and fixed before the cutoff: resolved evidence.
      incident({ detected: '2026-11-01 04:00:00 EST', culpritPr: 102, fixPr: 103, fixed: '2026-11-01 04:30:00 EST', minutes: 30 }),
    ].join('\n'), through);
    expect(folded.get('ashlrai/phantom#100')).toEqual({
      detected_at: DETECTED_ISO, culprit_sha: 'abc1234',
      fix_pr: null, fixed_at: null, minutes_to_fix: null,
    });
    expect(folded.has('ashlrai/phantom#101')).toBe(false);
    expect(folded.get('ashlrai/phantom#102')).toEqual({
      detected_at: '2026-11-01T09:00:00.000Z', culprit_sha: 'abc1234',
      fix_pr: 103, fixed_at: '2026-11-01T09:30:00.000Z', minutes_to_fix: 30,
    });
  });
});

describe('readRouterOutcomes red_master join', () => {
  function runsDir(name: string, jobs: string[], redMaster?: string): string {
    const root = mkdtempSync(join(tmpdir(), `router-red-master-${name}-`));
    roots.push(root);
    mkdirSync(join(root, 'metrics'), { recursive: true });
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), jobs.join('\n'));
    if (redMaster !== undefined) writeFileSync(join(root, 'metrics', 'red-master.jsonl'), redMaster);
    return root;
  }

  const mergedRow = (job: string, pr: number | null, lane = 'alpha'): string[] => [
    `{"job":"${job}","event":"claim","lane":"${lane}","repo":"phantom","ts":"2026-11-01T00:00:00Z"}`,
    pr === null
      ? `{"job":"${job}","lane":"${lane}","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z"}`
      : `{"job":"${job}","lane":"${lane}","phase":"MERGED","ts":"2026-11-01T01:00:00Z","mergedAt":"2026-11-01T02:00:00Z","pr_url":"https://github.com/ashlrai/phantom/pull/${pr}","cost_usd":1.5,"wall_s":600}`,
  ];

  it('joins the standing PR\'s newest incident onto the outcome end-to-end', async () => {
    const root = runsDir('join', [
      ...mergedRow('J1', 100),
      // J2 claimed the pre-rename repo label: the dual-key rule still joins.
      '{"job":"J2","event":"claim","lane":"alpha","repo":"phantom","ts":"2026-11-01T00:10:00Z"}',
      '{"job":"J2","lane":"alpha","phase":"MERGED","ts":"2026-11-01T01:10:00Z","mergedAt":"2026-11-01T02:10:00Z","pr_url":"https://github.com/ashlrai/ashlr-hub/pull/101","cost_usd":1.5,"wall_s":600}',
      // J3 merged with no PR claim: red_master stays null, never guessed.
      ...mergedRow('J3', null),
      // J4 merged a PR the journal never named.
      ...mergedRow('J4', 999),
    ].flat(), [
      incident({ detected: '2026-11-01 05:30:00 EST', culpritPr: 100, fixPr: 110, fixed: '2026-11-01 06:30:00 EST', minutes: 60 }),
      incident({ detected: '2026-11-01 06:00:00 EST', culpritPr: 101 }),
    ].join('\n'));
    const readResult = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(readResult.red_master_state).toBe('read');
    expect(readResult.red_master_truncated).toBe(false);
    const byId = new Map(readResult.outcomes.map((o) => [o.job_id, o]));
    expect(byId.get('J1')?.red_master).toEqual({
      detected_at: DETECTED_ISO, culprit_sha: 'abc1234',
      fix_pr: 110, fixed_at: '2026-11-01T11:30:00.000Z', minutes_to_fix: 60,
    });
    expect(byId.get('J2')?.red_master).toEqual({
      detected_at: '2026-11-01T11:00:00.000Z', culprit_sha: 'abc1234',
      fix_pr: null, fixed_at: null, minutes_to_fix: null,
    });
    expect(byId.get('J3')?.red_master).toBeNull();
    expect(byId.get('J4')?.red_master).toBeNull();
    // The merge verdict itself is untouched: a recorded culprit is
    // post-merge evidence, never a retraction of the held merge.
    expect(byId.get('J1')?.merged).toBe(true);

    const report = buildRouterOutcomesReport(readResult, 100);
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('red_master=read');
    expect(lines.find((l) => l.startsWith('J1 '))).toContain(
      'red_master=detected@2026-11-01T10:30:00.000Z,sha:abc1234,fix:#110,fixed@2026-11-01T11:30:00.000Z,minutes:60');
    expect(lines.find((l) => l.startsWith('J2 '))).toContain('red_master=detected@2026-11-01T11:00:00.000Z');
    expect(lines.find((l) => l.startsWith('J3 '))).toContain('red_master=unknown');
  });

  it('reports missing state and null evidence when the journal is absent', async () => {
    const root = runsDir('missing', mergedRow('J1', 100));
    const readResult = await readRouterOutcomes({ runsDir: root, authorityEvidence: null });
    expect(readResult.red_master_state).toBe('missing');
    expect(readResult.red_master_truncated).toBe(false);
    expect(readResult.outcomes.every((o) => o.red_master === null)).toBe(true);
    const report = buildRouterOutcomesReport(readResult, 100);
    expect(report.red_master_state).toBe('missing');
    expect(routerOutcomeLines(report)[0]).toContain('red_master=missing');
  });
});

describe('red-master weight evidence', () => {
  it('tallies known-cohort incidents and unknown-cohort culprits without touching the weight', () => {
    const known = Array.from({ length: 4 }, (_, i) => outcome(`k${i}`, {
      // Two resolved incidents (60 and 120 minutes), one unresolved,
      // one clean merge — the group evidence shows the breakage mix.
      red_master: i === 0 ? { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: 110, fixed_at: FIXED_ISO, minutes_to_fix: 60 }
        : i === 1 ? { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: 111, fixed_at: FIXED_ISO, minutes_to_fix: 120 }
        : i === 2 ? { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null }
        : null,
    }));
    const unknown = [
      outcome('u0', { merged: null, red_master: { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null } }),
      outcome('u1', { merged: null, red_master: { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: 112, fixed_at: FIXED_ISO, minutes_to_fix: 30 } }),
      outcome('u2', { merged: null }),
    ];
    const set = proposeRouterWeights([...known, ...unknown]);
    expect(set.unknown_red_masters).toBe(2);
    const group = set.proposals.find((p) => p.work_class === 'code' && p.lane === 'alpha');
    expect(group?.evidence).toMatchObject({
      red_master_known: 3,
      red_master_unresolved: 1,
      red_master_minutes_to_fix_mean: 90,
    });
    // Advisory context only: the held-merge figures and proposal math
    // are exactly what the same outcomes produced without the join.
    expect(group?.known_n).toBe(4);
  });

  it('nulls the unknown-cohort tally when the red-master ledger was not read', () => {
    const outcomes = [outcome('u0', { merged: null, red_master: null })];
    const report = buildRouterWeightProposalReport(read({
      red_master_state: 'missing',
      outcomes,
    }), '2026-11-02T00:00:00.000Z');
    expect(report.red_master_state).toBe('missing');
    expect(report.unknown_red_masters).toBeNull();
    const unread = buildRouterWeightProposalReport(read({
      red_master_state: 'read',
      outcomes: [outcome('u0', {
        merged: null,
        red_master: { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null },
      })],
    }), '2026-11-02T00:00:00.000Z');
    expect(unread.red_master_state).toBe('read');
    expect(unread.unknown_red_masters).toBe(1);
  });
});

describe('foldRedMasterOutcomes', () => {
  const unresolved = { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null };
  const fixed = { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: 110, fixed_at: FIXED_ISO, minutes_to_fix: 60 };

  it('returns no cells for an empty set or outcomes with no recorded incident', () => {
    expect(foldRedMasterOutcomes([])).toEqual([]);
    expect(foldRedMasterOutcomes([
      outcome('A', { red_master: null }),
      outcome('B', { red_master: null, merged: null }),
    ])).toEqual([]);
  });

  it('tallies jobs, merge figures and recorded means per incident state', () => {
    const cells = foldRedMasterOutcomes([
      // fixed cohort: every member carries the recorded fix span.
      outcome('A', { red_master: { ...fixed, minutes_to_fix: 60 }, merged: true, ci_first_pass: true, cost_usd: 1.5, wall_s: 600, empty: false }),
      outcome('B', { red_master: { ...fixed, minutes_to_fix: 120 }, merged: true, reverted: true, ci_first_pass: false, cost_usd: 3, wall_s: 900, empty: true }),
      outcome('C', { red_master: { ...fixed, minutes_to_fix: 60 }, merged: false, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      // unresolved cohort: the standing record carries no fix span.
      outcome('D', { red_master: unresolved, merged: true, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('E', { red_master: unresolved, merged: null, ci_first_pass: true, cost_usd: 0.5, wall_s: 300, empty: true }),
      // A clean merge joins no cell — missing evidence is not an incident.
      outcome('F', { red_master: null }),
    ]);
    expect(cells).toHaveLength(2);
    // Largest cell first: fixed (3) before unresolved (2).
    const fixedCell = cells[0]!;
    expect(fixedCell).toMatchObject({
      state: 'fixed', jobs: 3,
      resolved: 3, held: 1, reverted: 1, merge_rate: 0.333333,
      ci_first_pass_known: 2, ci_first_pass_rate: 0.5,
      cost_known: 2, cost_usd_mean: 2.25,
      wall_known: 2, wall_s_mean: 750,
      empty_known: 2, empty: 1, empty_rate: 0.5,
      minutes_to_fix_known: 3, minutes_to_fix_mean: 80,
    });
    const unresolvedCell = cells[1]!;
    expect(unresolvedCell).toMatchObject({
      state: 'unresolved', jobs: 2,
      resolved: 1, held: 1, reverted: 0, merge_rate: 1,
      ci_first_pass_known: 1, ci_first_pass_rate: 1,
      cost_known: 1, cost_usd_mean: 0.5,
      wall_known: 1, wall_s_mean: 300,
      empty_known: 1, empty: 1, empty_rate: 1,
      minutes_to_fix_known: 0, minutes_to_fix_mean: null,
    });
  });

  it('keeps every rate and mean null when nothing recorded them', () => {
    const cells = foldRedMasterOutcomes([
      outcome('A', { red_master: unresolved, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
      outcome('B', { red_master: unresolved, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      state: 'unresolved', jobs: 2,
      resolved: 0, held: 0, reverted: 0, merge_rate: null,
      ci_first_pass_known: 0, ci_first_pass_rate: null,
      cost_known: 0, cost_usd_mean: null,
      wall_known: 0, wall_s_mean: null,
      empty_known: 0, empty: 0, empty_rate: null,
      minutes_to_fix_known: 0, minutes_to_fix_mean: null,
    });
  });

  it('orders cells by jobs then state deterministically and never exceeds the cap', () => {
    const cells = foldRedMasterOutcomes([
      outcome('A', { red_master: unresolved }),
      outcome('B', { red_master: fixed }),
      outcome('C', { red_master: unresolved }),
      outcome('D', { red_master: fixed }),
      outcome('E', { red_master: fixed }),
    ]);
    // Equal jobs on neither side here: fixed (3) sorts before
    // unresolved (2); a same-size tie would order fixed first.
    expect(cells.map((c) => c.state)).toEqual(['fixed', 'unresolved']);
    expect(cells.length).toBeLessThanOrEqual(RED_MASTER_OUTCOMES_MAX_CELLS);
  });
});

describe('router outcomes red_masters block', () => {
  const unresolved = { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: null, fixed_at: null, minutes_to_fix: null };
  const fixed = { detected_at: DETECTED_ISO, culprit_sha: 'abc1234', fix_pr: 110, fixed_at: FIXED_ISO, minutes_to_fix: 60 };

  it('reports incident-state cohorts folded over the whole retained window, not the --limit page', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { red_master: fixed, merged: true }),
        outcome('B', { red_master: unresolved, merged: false }),
        outcome('C', { red_master: null }),
      ],
    }), 1);
    expect(report.returned).toBe(1);
    expect(report.red_masters).toHaveLength(2);
    expect(report.red_masters.find((c) => c.state === 'fixed')).toMatchObject({ jobs: 1, held: 1, merge_rate: 1, minutes_to_fix_mean: 60 });
    expect(report.red_masters.find((c) => c.state === 'unresolved')).toMatchObject({ jobs: 1, held: 0, merge_rate: 0, minutes_to_fix_mean: null });
  });

  it('renders one text line per incident state before the outcome rows', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { red_master: fixed, merged: true, ci_first_pass: true, cost_usd: 2, wall_s: 300, empty: false }),
        outcome('B', { red_master: unresolved, merged: null, ci_first_pass: null, cost_usd: null, wall_s: null, empty: null }),
        outcome('C', { red_master: null }),
      ],
    }), 100);
    const lines = routerOutcomeLines(report);
    const stateLines = lines.filter((l) => l.startsWith('red_master_state='));
    expect(stateLines).toEqual([
      'red_master_state=fixed jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=2 wall_s_mean=300 empty=0 (1 known) minutes_to_fix=60 (1 known)',
      'red_master_state=unresolved jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=unknown cost_usd_mean=unknown wall_s_mean=unknown empty=unknown minutes_to_fix=unknown',
    ]);
    // State lines precede the per-job outcome rows.
    const afterStates = lines.slice(lines.indexOf(stateLines[1]!) + 1);
    expect(afterStates.some((l) => l.includes('merged='))).toBe(true);
  });

  it('stays empty when no retained outcome carried a recorded incident', () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { red_master: null }), outcome('B', { red_master: null })],
    }), 100);
    expect(report.red_masters).toEqual([]);
    expect(routerOutcomeLines(report).some((l) => l.startsWith('red_master_state='))).toBe(false);
  });
});
