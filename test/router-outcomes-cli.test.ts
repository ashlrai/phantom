import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildRouterOutcomesReport,
  cmdRouterOutcomes,
  routerOutcomeLines,
  ROUTER_OUTCOMES_USAGE,
} from '../src/cli/router-outcomes.js';
import { cmdRouter } from '../src/cli/router.js';
import { readRouterOutcomes, type RouterOutcome, type RouterOutcomeRead } from '../src/core/router/outcomes.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runsDir(ledger?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'router-outcomes-cli-'));
  roots.push(root);
  if (ledger !== undefined) {
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'jobs.jsonl'), ledger);
  }
  return root;
}

function outcome(job_id: string, over: Partial<RouterOutcome> = {}): RouterOutcome {
  return {
    schema: 'router.outcome.v1', job_id, lane: 'alpha', model: 'm1', tier: 'work', work_class: null, repo: null, area: null, batch: null, batch_size: null,
    lane_hint: null, lane_override: null, claimed: false,
    sublane: null, ab: null, arm: null,
    merged: true, reverted: null, ci_first_pass: true, cost_usd: 1.5, pool_pct_used: null, wall_s: 600,
    tokens_total: null, acus: null, tokens_in: null, tokens_out: null,
    tokens_cache_read: null, tokens_cache_write: null,
    usage_source: null, usage_missing: null,
    ttm_s: null, queue_wait_s: null, ci_wall_s: null, publish_wait_s: null, empty: null, diff_files: null, diff_lines: null,
    exit_code: null, failure_class: null, empty_class: null, empty_tag: null,
    dupcheck_action: null, dupcheck_confidence: null, dupcheck_tag: null,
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
    dupcheck_state: 'missing', dupcheck_truncated: false,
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

type ReadOpts = Parameters<typeof readRouterOutcomes>[0];

/** A canned core read; opts are ignored. */
const canned = (result: RouterOutcomeRead): typeof readRouterOutcomes => async () => result;

/** Wraps a read implementation, capturing console output and the opts it receives. */
function harness(readImpl: typeof readRouterOutcomes) {
  const calls: ReadOpts[] = [];
  const readFn: typeof readRouterOutcomes = async (opts = {}) => {
    calls.push({ ...opts });
    return readImpl(opts);
  };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  return {
    calls, readFn,
    out: () => String(log.mock.calls.at(-1)?.[0] ?? ''),
    errs: () => err.mock.calls.map(c => String(c[0])).join('\n'),
  };
}

describe('phm router outcomes', () => {
  it('prints a router.outcomes.v1 report, newest first, and exits 0', async () => {
    const h = harness(canned(read({ outcomes: [outcome('A'), outcome('B'), outcome('C')] })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    const report = JSON.parse(h.out());
    expect(report).toMatchObject({
      schema: 'router.outcomes.v1', state: 'read', path: '/runs/metrics/jobs.jsonl',
      eval_state: 'missing', market_state: 'missing', market_truncated: false,
      total: 3, returned: 3, limit: 100,
      malformed_rows: 0, unattached_rows: 0, ambiguous_urls: 0, session_rows: 0,
    });
    expect(report.outcomes.map((o: RouterOutcome) => o.job_id)).toEqual(['C', 'B', 'A']);
  });

  it('bounds the page with --limit while total keeps the full count', async () => {
    const h = harness(canned(read({ outcomes: [outcome('A'), outcome('B'), outcome('C'), outcome('D'), outcome('E')] })));
    expect(await cmdRouterOutcomes(['--json', '--limit', '2'], h.readFn)).toBe(0);
    const report = JSON.parse(h.out());
    expect(report).toMatchObject({ total: 5, returned: 2, limit: 2 });
    expect(report.outcomes.map((o: RouterOutcome) => o.job_id)).toEqual(['E', 'D']);
  });

  it('passes --lane and --runs-dir through to the core read', async () => {
    const h = harness(canned(read({ outcomes: [outcome('A', { lane: 'alpha' })] })));
    expect(await cmdRouterOutcomes(['--json', '--lane', 'alpha', '--runs-dir', '/x'], h.readFn)).toBe(0);
    expect(h.calls).toEqual([{ runsDir: '/x', lane: 'alpha' }]);
    // Omitted flags stay absent rather than undefined-valued keys.
    const h2 = harness(canned(read()));
    await cmdRouterOutcomes(['--json'], h2.readFn);
    expect(h2.calls).toEqual([{}]);
  });

  it.each([
    { state: 'missing', code: 0 },
    { state: 'read', code: 0 },
    { state: 'unreadable', code: 1 },
    { state: 'not-file', code: 1 },
    { state: 'too-large', code: 1 },
  ] as const)('ledger state $state exits $code', async ({ state, code }) => {
    const h = harness(canned(read({ state })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(code);
    expect(JSON.parse(h.out()).state).toBe(state);
  });

  it('exits 1 when the ledger read itself fails', async () => {
    const h = harness(async () => { throw new Error('boom'); });
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(1);
    expect(h.errs()).toContain('Router outcomes unavailable: the run ledger could not be read. Fix:');
  });

  it.each([
    { args: ['--limit', '0'] },
    { args: ['--limit', '1001'] },
    { args: ['--limit', 'abc'] },
    { args: ['--limit', '1.5'] },
    { args: ['--runs-dir', 'relative/path'] },
    { args: ['--bogus'] },
    { args: ['--json', '--json'] },
    { args: ['--lane'] },
    { args: ['--lane', '--json'] },
  ])('rejects bad usage $args with exit 2 and never reads', async ({ args }) => {
    const h = harness(canned(read()));
    expect(await cmdRouterOutcomes(args, h.readFn)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.errs()).toContain(ROUTER_OUTCOMES_USAGE);
  });

  it('answers a --json usage failure with the typed report envelope', async () => {
    const h = harness(canned(read()));
    expect(await cmdRouterOutcomes(['--bogus', '--json'], h.readFn)).toBe(2);
    expect(h.calls).toEqual([]);
    expect(JSON.parse(h.out())).toEqual({
      schema: 'router.outcomes.v1', readOnly: true,
      error: ROUTER_OUTCOMES_USAGE.split('\n')[0],
    });
    expect(h.errs()).toContain(ROUTER_OUTCOMES_USAGE);
  });

  it('prints usage for --help without reading', async () => {
    const h = harness(canned(read()));
    expect(await cmdRouterOutcomes(['--help'], h.readFn)).toBe(0);
    expect(h.out()).toContain('Usage: ashlr router outcomes');
    expect(h.calls).toEqual([]);
  });

  it('renders text lines with unknown for null fields', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A', { merged: null, reverted: true, cost_usd: null, wall_s: null, passk: null, repo: 'ashlrai/phantom', task_outcome: 'done', lane_hint_blocked_by: ['quota_exhausted', 'saturated'], market_lane: 'beta', market_preferred: 'alpha', market_override: 'resource_fit', market_reasons: ['no_runnable_lane', 'global_admission'], market_rejected: [{ lane: 'alpha', reasons: ['quota_exhausted', 'held'] }, { lane: 'beta', reasons: null }], handoff_trigger: 'rate-limit', handoff_lane: 'codex-personal', handoff_target: null, provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401', provider_wall_lane: 'claude' }),
        outcome('B', { lane: null, model: null, tier: null, work_class: 'docs' }),
      ],
      malformed_rows: 3, unattached_rows: 1, ambiguous_urls: 2, session_rows: 4,
    }), 100);
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toBe('router outcomes state=read eval=missing spend=missing market=missing empty_tags=missing dupcheck=missing merge_events=missing red_master=missing revert_ledger=missing authority=missing reward=missing launch_cost=missing cross_review=missing review_signal=missing job_cost=missing jobs=2 shown=2 truncated=false malformed=3 unattached=1 ambiguous_urls=2 session_rows=4');
    expect(lines[1]).toBe(`ledger ${report.path}`);
    // One lane cell (A's recorded 'alpha') renders between the model and tier rows.
    expect(lines[3]).toBe('lane=alpha jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown ttm_s_mean=unknown empty=unknown mq_known=0');
    // One repo cell (A's recorded 'ashlrai/phantom') renders between the tier and outcome rows.
    expect(lines[5]).toBe('repo=ashlrai/phantom jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    // One class cell (B's recorded 'docs') renders after the repo lines.
    expect(lines[6]).toBe('work_class=docs jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // One provider-wall cell (A's recorded hold) renders before the outcome rows.
    expect(lines[7]).toBe('provider_wall_trigger=auth-failure provider_wall_pattern=claude_auth_401 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown lane_known=1');
    // One member-word cell (A's recorded 'done') renders after the other tally blocks.
    expect(lines[8]).toBe('task_outcome=done jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    // A's two recorded blocking codes each render a cell before the outcome rows.
    expect(lines[9]).toBe('blocked_by=quota_exhausted jobs=1 hinted=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    expect(lines[10]).toBe('blocked_by=saturated jobs=1 hinted=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    // A's two recorded route_decision reason codes each render a cell before the outcome rows.
    expect(lines[11]).toBe('market_reason=global_admission jobs=1 chosen=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    expect(lines[12]).toBe('market_reason=no_runnable_lane jobs=1 chosen=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    // One market-move cell (A's recorded alpha → beta decision, diverged
    // onto lane alpha) renders after the reason cells and before the outcome rows.
    expect(lines[13]).toBe('market_preferred=alpha market_lane=beta jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown overridden=1 landed=0 diverged=1 ran_anyway=0');
    // A's two recorded (lane, code) refusal pairs each render a cell after
    // the move cell — the beta entry's unrecorded reasons join none.
    expect(lines[14]).toBe('rejected_lane=alpha rejected_reason=held jobs=1 chosen=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    expect(lines[15]).toBe('rejected_lane=alpha rejected_reason=quota_exhausted jobs=1 chosen=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown');
    // Check and consume the coverage line before the remaining block assertions.
    expect(lines.splice(16, 1)).toEqual(['merge_signal=check_data_unavailable jobs=2 observations=0 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown']);
    // One wall-time cell (B's recorded 600s; A recorded none) renders after the market-rejected cells and before the outcome rows.
    expect(lines[16]).toBe('wall_band=secs_300_899 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // One cost cell (B's recorded 1.5 USD; A recorded none) renders after the other tally blocks and before the outcome rows.
    expect(lines[17]).toBe('cost_signal=cost_usd cost_band=usd_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=1.5');
    // One token-mix cell (A's recorded 'alpha'; B recorded no lane) renders after the cost cells and before the outcome rows.
    expect(lines[18]).toContain('mix_lane=alpha jobs=1');
    // One handoff cell (A's recorded rate-limit advisory) renders after the covers cells and before the outcome rows.
    expect(lines[19]).toBe('handoff_trigger=rate-limit handoff_lane=codex-personal handoff_target=unknown jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=unknown wall_s_mean=unknown empty=unknown landed=0 diverged=0');
    expect(lines[20]).toContain('B lane=unknown model=unknown tier=unknown work_class=docs repo=unknown lane_hint=unknown lane_override=unknown claimed=false sublane=unknown ab=unknown arm=unknown merged=true reverted=unknown');
    expect(lines[20]).toContain('task_outcome=unknown skipped=unknown skip_reason=unknown skip_code=unknown deferred=unknown defer_reason=unknown defer_repeat_of=unknown noop=unknown noop_reason=unknown noop_repeat_of=unknown lane_hint_blocked_by=unknown market_lane=unknown market_preferred=unknown market_override=unknown market_reasons=unknown market_rejected=unknown market_view=unknown queue_reroute_from=unknown queue_reroute_to=unknown queue_reroute_reasons=unknown queue_reroute_deadline_at=unknown handoff_trigger=unknown handoff_lane=unknown handoff_target=unknown provider_wall_trigger=unknown provider_wall_pattern=unknown provider_wall_lane=unknown pool_kind=unknown pool_mem_free_pct=unknown pool_swap_gb=unknown node_outcome=unknown node_id=unknown node_pack=unknown session_pool_outcome=unknown session_pool_id=unknown recovery_parent=unknown recovery_reason=unknown spawned_recovery=unknown spawned_recovery_child=unknown launch_cost_status=unknown launch_peak_processes=unknown launch_mean_cpu_pct=unknown launch_peak_cpu_pct=unknown dupcheck_action=unknown dupcheck_confidence=unknown dupcheck_tag=unknown merge_queue=unknown cross_review=unknown review_load=unknown red_master=unknown');
    expect(lines[21]).toContain('work_class=unknown repo=ashlrai/phantom lane_hint=unknown');
    expect(lines[21]).toContain('lane_hint_blocked_by=[quota_exhausted,saturated] market_lane=beta market_preferred=alpha market_override=resource_fit market_reasons=[no_runnable_lane,global_admission] market_rejected=[alpha:quota_exhausted+held;beta]');
    expect(lines[21]).toContain('handoff_trigger=rate-limit handoff_lane=codex-personal handoff_target=unknown');
    expect(lines[21]).toContain('provider_wall_trigger=auth-failure provider_wall_pattern=claude_auth_401 provider_wall_lane=claude');
  });

  it('renders merge_queue evidence and reports merge-events ledger health', async () => {
    const mq = {
      events: 5, blocked_reasons: ['required_checks', 'conflict'], conflicts: 1,
      check_failures: 2, required_check_failures: 1, checks_passed: 1, check_observations: 4,
      retries: 1, retry_failures: 0,
      recuts: 0, auto_merge: 'enabled' as const,
    };
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { merge_queue: mq })], merge_events_state: 'read', merge_events_truncated: true,
    }), 100);
    expect(report).toMatchObject({ merge_events_state: 'read', merge_events_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('merge_events=read');
    expect(lines).toContain('merge-event coverage: retained tail only; merge_queue joins cover the newest bytes');
    // The record's nine evidenced signal kinds each render a cell
    // before the outcome rows, observations summing the recorded
    // magnitudes (two blocker reasons, four check observations, two
    // failed observations).
    // The recorded blockers also fold into two merge_queue_reason cells.
    expect(lines.filter(l => l.startsWith('merge_queue_reason='))).toEqual([
      'merge_queue_reason=conflict jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown conflicts=1 check_failures=1 retries=1 recuts=0',
      'merge_queue_reason=required_checks jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown conflicts=1 check_failures=1 retries=1 recuts=0',
    ]);
    const s0 = lines.findIndex(l => l.startsWith('merge_signal='));
    expect(lines.slice(s0, s0 + 9)).toEqual([
      'merge_signal=auto_merge_enabled jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=blocked jobs=1 observations=2 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=check_failed jobs=1 observations=2 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=check_observed jobs=1 observations=4 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=checks_passed jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=conflict jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=required_check_failed jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=retried jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
      'merge_signal=unknown_requiredness_check_failed jobs=1 observations=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown',
    ]);
    expect(lines[s0 + 9]).toBe('wall_band=secs_300_899 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    expect(lines[s0 + 10]).toBe('cost_signal=cost_usd cost_band=usd_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=1.5');
    expect(lines[s0 + 14]).toContain('merge_queue=events:5,blocked:[required_checks,conflict],conflicts:1,check_failures:2,required_check_failures:1,checks_passed:1,check_observations:4,retries:1,retry_failures:0,recuts:0,auto_merge:enabled,optional_check_failures:unknown,pending_checks:unknown');

    const h = harness(canned(read({ outcomes: [outcome('A')], merge_events_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ merge_events_state: 'unreadable', merge_events_truncated: false });
  });

  it('surfaces truncated coverage in JSON and text without changing exit 0', async () => {
    const report = buildRouterOutcomesReport(read({ outcomes: [outcome('A')], truncated: true }), 100);
    expect(report.truncated).toBe(true);
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('truncated=true');
    expect(lines).toContain('coverage: retained tail only; older ledger rows were not read');

    const h = harness(canned(read({ outcomes: [outcome('A')], truncated: true })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ state: 'read', truncated: true, total: 1 });
  });

  it('surfaces spend ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A')], spend_state: 'read', spend_truncated: true,
    }), 100);
    expect(report).toMatchObject({ spend_state: 'read', spend_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('spend=read');
    expect(lines).toContain('spend coverage: truncated ledger, spend-derived job costs withheld');

    const h = harness(canned(read({ outcomes: [outcome('A')], spend_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ spend_state: 'unreadable', spend_truncated: false });
  });

  it('surfaces market ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { work_class: 'bulk' })], market_state: 'read', market_truncated: true,
    }), 100);
    expect(report).toMatchObject({ market_state: 'read', market_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('market=read');
    expect(lines).toContain('market coverage: retained tail only; work_class joins cover the newest bytes');

    const h = harness(canned(read({ outcomes: [outcome('A')], market_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ market_state: 'unreadable', market_truncated: false });
  });

  it('surfaces reward ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { pool_pct_used: 2.5 })], reward_state: 'read', reward_truncated: true,
    }), 100);
    expect(report).toMatchObject({ reward_state: 'read', reward_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('reward=read');
    expect(lines).toContain('reward coverage: retained tail only; reward-signal joins cover the newest bytes');
    // A's two recorded cost figures each render a cell before the outcome row.
    expect(lines[8]).toBe('cost_signal=cost_usd cost_band=usd_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=1.5');
    expect(lines[9]).toBe('cost_signal=pool_pct_used cost_band=pct_1_4 jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown figure_mean=2.5');
    expect(lines[11]).toContain('pool_pct_used=2.5');

    const h = harness(canned(read({ outcomes: [outcome('A')], reward_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ reward_state: 'unreadable', reward_truncated: false });
  });

  it('surfaces launch-cost ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', {
        launch_cost_status: 'measured', launch_peak_processes: 4,
        launch_mean_cpu_pct: 12.5, launch_peak_cpu_pct: 40,
      })],
      launch_cost_state: 'read', launch_cost_truncated: true,
    }), 100);
    expect(report).toMatchObject({ launch_cost_state: 'read', launch_cost_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('launch_cost=read');
    expect(lines).toContain('launch-cost coverage: retained tail only; launch_cost joins cover the newest bytes');
    const outcomeLine = lines.find((l) => l.startsWith('A '))!;
    expect(outcomeLine).toContain('launch_cost_status=measured');
    expect(outcomeLine).toContain('launch_peak_processes=4');
    expect(outcomeLine).toContain('launch_mean_cpu_pct=12.5');
    expect(outcomeLine).toContain('launch_peak_cpu_pct=40');

    const h = harness(canned(read({ outcomes: [outcome('A')], launch_cost_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ launch_cost_state: 'unreadable', launch_cost_truncated: false });
  });

  it('surfaces job-cost ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { modeled_cost_usd: 1.375 })],
      job_cost_state: 'read', job_cost_truncated: true,
    }), 100);
    expect(report).toMatchObject({ job_cost_state: 'read', job_cost_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('job_cost=read');
    expect(lines).toContain('job-cost coverage: retained tail only; modeled_cost_usd joins cover the newest bytes');
    expect(lines.find((l) => l.startsWith('A '))).toContain('modeled_cost_usd=1.375');

    const h = harness(canned(read({ outcomes: [outcome('A')], job_cost_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ job_cost_state: 'unreadable', job_cost_truncated: false });
  });

  it('surfaces empty-tag ledger health and cut-tail coverage in JSON and text', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [outcome('A', { empty_tag: 'already_done' })], empty_tag_state: 'read', empty_tag_truncated: true,
    }), 100);
    expect(report).toMatchObject({ empty_tag_state: 'read', empty_tag_truncated: true });
    const lines = routerOutcomeLines(report);
    expect(lines[0]).toContain('empty_tags=read');
    expect(lines).toContain('empty-tag coverage: retained tail only; empty_tag joins cover the newest bytes');
    expect(lines[6]).toContain('empty_tag=already_done');

    const h = harness(canned(read({ outcomes: [outcome('A')], empty_tag_state: 'unreadable' })));
    expect(await cmdRouterOutcomes(['--json'], h.readFn)).toBe(0);
    expect(JSON.parse(h.out())).toMatchObject({ empty_tag_state: 'unreadable', empty_tag_truncated: false });
  });

  it('folds a real ledger end-to-end through cmdRouter and cmdRouterOutcomes', async () => {
    const root = runsDir([
      '{"job":"J1","event":"enqueue","ts":"2026-10-31T23:00:00Z"}',
      '{"job":"J1","event":"launch","lane":"alpha","ts":"2026-10-31T23:30:00Z"}',
      '{"job":"J1","event":"ci_start","ts":"2026-10-31T23:45:00Z"}',
      '{"job":"J1","event":"ci_complete","ts":"2026-10-31T23:55:00Z"}',
      '{"job":"J1","lane":"alpha","model":"m1","tier":"work","phase":"MERGED","ts":"2026-11-01T00:00:00Z","mergedAt":"2026-11-01T01:00:00Z","cost_usd":1.25,"wall_s":900,"tokens_total":123456,"ttm_s":5400,"ci_first_pass":true}',
      '{"job":"J2","lane":"beta","model":"m2","phase":"CLOSED","ts":"2026-11-02T00:00:00Z"}',
      // A batch session: infrastructure rows never mint outcomes, while the
      // member's own claim/task_outcome rows fold under its job id.
      '{"job":"RQ-BATCH-e2e0001","event":"launch","lane":"alpha","wall_s":800,"tokens_total":40000}',
      '{"job":"RQ-BATCH-e2e0001","event":"finish","lane":"alpha","wall_s":800,"pr_url":"https://github.com/o/r/pull/42"}',
      '{"job":"M1","event":"batch_claim","batch":"RQ-BATCH-e2e0001","lane":"alpha","tier":"work"}',
      '{"job":"M1","event":"task_outcome","batch":"RQ-BATCH-e2e0001","lane":"alpha","outcome":"failed"}',
      'not json',
    ].join('\n'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Dispatch through the parent command proves the verb is wired.
    expect(await cmdRouter(['outcomes', '--runs-dir', root, '--json'])).toBe(0);
    const report = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(report).toMatchObject({
      schema: 'router.outcomes.v1', state: 'read', total: 3, returned: 3,
      malformed_rows: 1, session_rows: 2, eval_state: 'missing',
    });
    // Newest first: M1 (appended last) leads, then J2, then J1.
    expect(report.outcomes.map((o: RouterOutcome) => o.job_id)).toEqual(['M1', 'J2', 'J1']);
    expect(report.outcomes[0]).toMatchObject({ lane: 'alpha', merged: null, task_outcome: 'failed', wall_s: null, tokens_total: null });
    expect(report.outcomes[2]).toMatchObject({ lane: 'alpha', model: 'm1', merged: true, cost_usd: 1.25, wall_s: 900, tokens_total: 123456, ttm_s: 5400, queue_wait_s: 1800, ci_wall_s: 600, publish_wait_s: null, ci_first_pass: true, passk: null, task_outcome: null });
    expect(report.outcomes[1]).toMatchObject({ lane: 'beta', merged: false, cost_usd: null });

    const laneFiltered = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdRouterOutcomes(['--runs-dir', root, '--lane', 'alpha', '--json'])).toBe(0);
    const filtered = JSON.parse(String(laneFiltered.mock.calls.at(-1)![0]));
    expect(filtered.total).toBe(2);
    expect(filtered.outcomes.map((o: RouterOutcome) => o.job_id)).toEqual(['M1', 'J1']);
  });

  it('tallies the recorded batch area label into the areas block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { area: 'src/core/improve', task_outcome: 'done', empty: true, merged: true, reverted: false }),
        outcome('A2', { area: 'src/core/improve', task_outcome: 'failed', merged: false }),
        outcome('B1', { area: 'docs/guide', task_outcome: 'skipped', merged: null }),
        // Unbatched work records no area and joins no cell.
        outcome('S1', { area: null, task_outcome: 'done' }),
      ],
    }), 100);
    expect(report.areas).toEqual([
      {
        area: 'src/core/improve', jobs: 2, resolved: 2, held: 1, reverted: 0,
        merge_rate: 0.5, ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        task_known: 2, task_done: 1, task_skipped: 0, task_failed: 1,
        task_deferred: 0, task_unreported: 0,
      },
      {
        area: 'docs/guide', jobs: 1, resolved: 0, held: 0, reverted: 0,
        merge_rate: null, ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        task_known: 1, task_done: 0, task_skipped: 1, task_failed: 0,
        task_deferred: 0, task_unreported: 0,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('area=src/core/improve jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) task_outcome=done:1,skipped:0,failed:1,deferred:0,unreported:0 (2 known)');
    expect(lines).toContain('area=docs/guide jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown task_outcome=done:0,skipped:1,failed:0,deferred:0,unreported:0 (1 known)');
    // The area cells render after the other tally blocks and before the outcome rows.
    const areaIdx = lines.findIndex(l => l.startsWith('area='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(areaIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(areaIdx);
  });

  it('tallies the recorded provider-wall holds into the provider_walls block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude', merged: true, reverted: false, empty: true }),
        outcome('A2', { provider_wall_trigger: 'usage-limit', provider_wall_pattern: 'claude_usage_limit', provider_wall_lane: 'claude', merged: false }),
        outcome('B1', { provider_wall_trigger: 'auth-failure', provider_wall_pattern: 'claude_auth_401', merged: null, empty: null }),
        // No recorded hold joins no cell.
        outcome('S1', { provider_wall_pattern: null }),
      ],
    }), 100);
    expect(report.provider_walls).toEqual([
      {
        trigger: 'usage-limit', pattern: 'claude_usage_limit', jobs: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1, lane_known: 2,
      },
      {
        trigger: 'auth-failure', pattern: 'claude_auth_401', jobs: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null, lane_known: 0,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('provider_wall_trigger=usage-limit provider_wall_pattern=claude_usage_limit jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) lane_known=2');
    expect(lines).toContain('provider_wall_trigger=auth-failure provider_wall_pattern=claude_auth_401 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown lane_known=0');
    // The wall cells render after the other tally blocks and before the outcome rows.
    const wallIdx = lines.findIndex(l => l.startsWith('provider_wall_trigger='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(wallIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(wallIdx);
  });

  it('tallies the recorded keep-queued verdicts into the defers block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J0', merged: true, reverted: false, empty: true }),
        outcome('A2', { deferred: true, defer_reason: 'duplicate-request', defer_repeat_of: 'J9', merged: false }),
        outcome('B1', { deferred: true, defer_reason: 'files_and_tests_exist', defer_repeat_of: null, merged: false, empty: null }),
        // A superseded hold and missing evidence join no cell.
        outcome('S1', { deferred: false, defer_reason: 'recut-in-flight' }),
        outcome('S2', { deferred: null }),
      ],
    }), 100);
    expect(report.defers).toEqual([
      {
        reason: 'duplicate-request', jobs: 2, covered: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        reason: 'files_and_tests_exist', jobs: 1, covered: 0,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('defer_reason=duplicate-request jobs=2 covered=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('defer_reason=files_and_tests_exist jobs=1 covered=0 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // The defer cells render after the other tally blocks and before the outcome rows.
    const deferIdx = lines.findIndex(l => l.startsWith('defer_reason='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(deferIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(deferIdx);
  });

  it('tallies the standing skip-gate decline into the skip_declines block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: true, reverted: false, empty: true }),
        outcome('A2', { skipped: true, skip_reason: 'task_empty_repeat_24h', merged: false }),
        // A gate-code-only decline keys as code:<n>; a superseded decline joins no cell.
        outcome('B1', { skipped: true, skip_reason: null, skip_code: 14, merged: null }),
        outcome('B2', { skipped: false, skip_reason: null, skip_code: null, merged: true }),
      ],
    }), 100);
    expect(report.skip_declines).toEqual([
      {
        reason: 'task_empty_repeat_24h', jobs: 2, resolved: 2, held: 1, reverted: 0,
        merge_rate: 0.5, ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        reason: 'code:14', jobs: 1, resolved: 0, held: 0, reverted: 0,
        merge_rate: null, ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('skip_reason=task_empty_repeat_24h jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('skip_reason=code:14 jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // The decline cells render after the other tally blocks and before the outcome rows.
    const declineIdx = lines.findIndex(l => l.startsWith('skip_reason='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('A1 '));
    expect(declineIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(declineIdx);
  });

  it('tallies the recorded member words into the task_outcomes block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { task_outcome: 'done', merged: true, reverted: false, empty: true }),
        outcome('A2', { task_outcome: 'done', merged: false }),
        // A failed member that merged on its solo retry still tallies
        // under failed — the word is the session's verdict.
        outcome('B1', { task_outcome: 'failed', merged: true, reverted: false, empty: null }),
        outcome('B2', { task_outcome: 'unreported', merged: null, empty: null }),
        // Solo work records no word and joins no cell.
        outcome('S1', { task_outcome: null }),
      ],
    }), 100);
    expect(report.task_outcomes).toEqual([
      {
        task_outcome: 'done', jobs: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        task_outcome: 'failed', jobs: 1,
        resolved: 1, held: 1, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
      {
        task_outcome: 'unreported', jobs: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('task_outcome=done jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('task_outcome=failed jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    expect(lines).toContain('task_outcome=unreported jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // The word cells render after the other tally blocks and before the outcome rows.
    const wordIdx = lines.findIndex(l => l.startsWith('task_outcome='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(wordIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(wordIdx);
  });

  it('tallies the recorded lane-hint blocking codes into the hint_blocks block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { lane_hint: 'claude', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted', 'saturated'], merged: true, reverted: false, empty: true }),
        outcome('A2', { lane_hint: 'claude', lane_override: 'preferred_lane_fallback', lane_hint_blocked_by: ['quota_exhausted'], merged: false }),
        outcome('B1', { lane_hint_blocked_by: ['held'], merged: null, empty: null }),
        // A recorded empty list and missing evidence join no cell.
        outcome('S1', { lane_hint_blocked_by: [] }),
        outcome('S2', { lane_hint_blocked_by: null }),
      ],
    }), 100);
    expect(report.hint_blocks).toEqual([
      {
        code: 'quota_exhausted', jobs: 2, hinted: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        code: 'held', jobs: 1, hinted: 0,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
      {
        code: 'saturated', jobs: 1, hinted: 1,
        resolved: 1, held: 1, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('blocked_by=quota_exhausted jobs=2 hinted=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('blocked_by=held jobs=1 hinted=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    expect(lines).toContain('blocked_by=saturated jobs=1 hinted=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    // The blocking-code cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('blocked_by='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded recovery spawn links into the recoveries block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('C1', { recovery_parent: 'P1', recovery_reason: 'claude_exit_1_empty_repeated', merged: true, reverted: false, empty: true }),
        outcome('P1', { merged: false, reverted: null }),
        outcome('C2', { recovery_parent: 'P2', recovery_reason: 'claude_exit_1_empty_repeated', merged: false }),
        outcome('P2', { merged: true, reverted: null }),
        // A recorded link with no usable cause tallies under unlabeled.
        outcome('C3', { recovery_parent: 'P9', recovery_reason: null, merged: null, empty: null }),
        // Solo work records no link and joins no cell.
        outcome('S1', { recovery_parent: null }),
      ],
    }), 100);
    expect(report.recoveries).toEqual([
      {
        reason: 'claude_exit_1_empty_repeated', jobs: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        parents_known: 2, parent_resolved: 2, parent_held: 1, parent_reverted: 0,
        parent_merge_rate: 0.5,
      },
      {
        reason: 'unlabeled', jobs: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        parents_known: 0, parent_resolved: 0, parent_held: 0, parent_reverted: 0,
        parent_merge_rate: null,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('recovery_reason=claude_exit_1_empty_repeated jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) parents_known=2 parent_resolved=2 parent_held=1 parent_reverted=0 parent_merge_rate=0.5');
    expect(lines).toContain('recovery_reason=unlabeled jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown parents_known=0 parent_resolved=0 parent_held=0 parent_reverted=0 parent_merge_rate=unknown');
    // The recovery cells render after the other tally blocks and before the outcome rows.
    const recoveryIdx = lines.findIndex(l => l.startsWith('recovery_reason='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(recoveryIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(recoveryIdx);
  });

  it('tallies the recorded node-runner verdicts into the nodes block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('N1', { node_outcome: 'succeeded', node_id: 'node-a', node_pack: 'shell-check', merged: true, reverted: false, empty: true }),
        outcome('N2', { node_outcome: 'fenced', node_id: 'node-a', node_pack: 'omlx-chat', merged: false }),
        outcome('N3', { node_outcome: 'failed', node_id: 'node-b', node_pack: 'shell-check', merged: null, empty: null }),
        // A verdict with no usable node label buckets under unlabeled.
        outcome('N4', { node_outcome: 'failed', node_id: null, node_pack: null, merged: null, empty: null }),
        // No recorded verdict joins no cell.
        outcome('S1', { node_outcome: null }),
      ],
    }), 100);
    expect(report.nodes).toEqual([
      {
        node_id: 'node-a', jobs: 2, succeeded: 1, fenced: 1, failed: 0,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        pack_known: 2,
      },
      {
        node_id: 'node-b', jobs: 1, succeeded: 0, fenced: 0, failed: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        pack_known: 1,
      },
      {
        node_id: 'unlabeled', jobs: 1, succeeded: 0, fenced: 0, failed: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        pack_known: 0,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('node_id=node-a jobs=2 succeeded=1 fenced=1 failed=0 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) pack_known=2');
    expect(lines).toContain('node_id=node-b jobs=1 succeeded=0 fenced=0 failed=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown pack_known=1');
    expect(lines).toContain('node_id=unlabeled jobs=1 succeeded=0 fenced=0 failed=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown pack_known=0');
    // The node cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('node_id='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded diff measurement into the diff_sizes block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('D1', { diff_files: 2, diff_lines: 40, merged: true, reverted: false, empty: false }),
        outcome('D2', { diff_files: 3, diff_lines: 40, merged: false, empty: true }),
        outcome('D3', { diff_files: 5, diff_lines: 2400, merged: null, empty: null }),
        // Files recorded while the line total stayed null — untracked
        // files made it unknowable — buckets under unmeasured.
        outcome('D4', { diff_files: 3, diff_lines: null, merged: true }),
        // No recorded diff measurement joins no cell.
        outcome('S1', { diff_files: null, diff_lines: null }),
      ],
    }), 100);
    expect(report.diff_sizes).toEqual([
      {
        band: 'lines_1_99', jobs: 2, resolved: 2, held: 1, reverted: 0,
        merge_rate: 0.5, ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 2, empty: 1, empty_rate: 0.5,
        files_known: 2, diff_files_mean: 2.5,
      },
      {
        band: 'lines_2000_plus', jobs: 1, resolved: 0, held: 0, reverted: 0,
        merge_rate: null, ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        files_known: 1, diff_files_mean: 5,
      },
      {
        band: 'unmeasured', jobs: 1, resolved: 1, held: 1, reverted: 0,
        merge_rate: 1, ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        files_known: 1, diff_files_mean: 3,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('diff_band=lines_1_99 jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=0.5 (2 known) diff_files_mean=2.5 (2 known)');
    expect(lines).toContain('diff_band=lines_2000_plus jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown diff_files_mean=5 (1 known)');
    expect(lines).toContain('diff_band=unmeasured jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown diff_files_mean=3 (1 known)');
    // The diff-size cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('diff_band='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded cross-model review verdicts into the cross_reviews block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('R1', { cross_review: { outcome: 'approve', at: '2026-11-21T00:00:00Z', reasons: ['correct-and-scoped'] }, merged: true, reverted: false, empty: true }),
        outcome('R2', { cross_review: { outcome: 'approve', at: null, reasons: null }, merged: true, reverted: true, empty: null }),
        outcome('R3', { cross_review: { outcome: 'reject', at: '2026-11-21T00:00:00Z', reasons: ['missing-tests', 'incorrect-logic'] }, merged: false, empty: null }),
        outcome('R4', { cross_review: { outcome: 'skipped', at: '2026-11-21T00:00:00Z', reasons: [] }, merged: null, empty: null }),
        // No recorded verdict joins no cell.
        outcome('S1', { cross_review: null }),
      ],
    }), 100);
    expect(report.cross_reviews).toEqual([
      {
        verdict: 'approve', jobs: 2, resolved: 2, held: 1, reverted: 1, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        at_known: 1,
      },
      {
        verdict: 'reject', jobs: 1, resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        at_known: 1,
      },
      {
        verdict: 'skipped', jobs: 1, resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        at_known: 1,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('cross_review=approve jobs=2 resolved=2 held=1 reverted=1 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) at_known=1');
    expect(lines).toContain('cross_review=reject jobs=1 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown at_known=1');
    expect(lines).toContain('cross_review=skipped jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown at_known=1');
    // The reason-code block tallies each recorded (verdict, code) pair:
    // R1's approval code, R3's two rejection codes; R2's unrecorded
    // list and R4's recorded empty list join no cell.
    expect(report.cross_review_reasons).toEqual([
      {
        verdict: 'approve', code: 'correct-and-scoped', jobs: 1,
        resolved: 1, held: 1, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        at_known: 1,
      },
      {
        verdict: 'reject', code: 'incorrect-logic', jobs: 1,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        at_known: 1,
      },
      {
        verdict: 'reject', code: 'missing-tests', jobs: 1,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        at_known: 1,
      },
    ]);
    expect(lines).toContain('cross_review=approve cross_review_reason=correct-and-scoped jobs=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) at_known=1');
    expect(lines).toContain('cross_review=reject cross_review_reason=incorrect-logic jobs=1 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown at_known=1');
    // The verdict cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('cross_review='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded route_decision reason codes into the market_reasons block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        // The market honored the hint and the work merged.
        outcome('M1', { market_lane: 'alpha', market_preferred: 'alpha', market_reasons: ['preferred_lane'], merged: true, reverted: false, empty: false }),
        // A capacity pick over the hint that closed unmerged.
        outcome('M2', { market_lane: 'beta', market_preferred: 'alpha', market_override: 'resource_fit', market_reasons: ['healthy_capacity', 'resource_fit'], merged: false, empty: true }),
        // A hysteresis hold that merged, citing two causes.
        outcome('M3', { market_lane: 'alpha', market_preferred: 'alpha', market_reasons: ['hysteresis_minimum_residency', 'preferred_lane'], merged: true, reverted: false }),
        // The market routed nowhere — no chosen lane recorded.
        outcome('M4', { market_lane: null, market_preferred: 'alpha', market_reasons: ['no_runnable_lane'], merged: null, empty: null }),
        // A recorded empty list and an unrecorded verdict join no cell.
        outcome('S1', { market_reasons: [] }),
        outcome('S2', { market_reasons: null }),
      ],
    }), 100);
    expect(report.market_reasons).toEqual([
      {
        code: 'preferred_lane', jobs: 2, chosen: 2,
        resolved: 2, held: 2, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 0, empty_rate: 0,
      },
      {
        code: 'healthy_capacity', jobs: 1, chosen: 1,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        code: 'hysteresis_minimum_residency', jobs: 1, chosen: 1,
        resolved: 1, held: 1, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
      {
        code: 'no_runnable_lane', jobs: 1, chosen: 0,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
      {
        code: 'resource_fit', jobs: 1, chosen: 1,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('market_reason=preferred_lane jobs=2 chosen=2 resolved=2 held=2 reverted=0 merge_rate=1 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=0 (1 known)');
    expect(lines).toContain('market_reason=no_runnable_lane jobs=1 chosen=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // The reason-code cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('market_reason='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded market routing moves into the market_moves block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('M1', {
          market_preferred: 'claude', market_lane: 'codex', market_override: 'resource_fit',
          market_reasons: ['preferred_lane'], lane: 'codex', merged: true, reverted: false, empty: true,
        }),
        outcome('M2', {
          market_preferred: 'claude', market_lane: 'codex',
          market_reasons: ['healthy_capacity'], lane: 'alpha', merged: false, empty: null,
        }),
        outcome('M3', {
          market_preferred: 'claude', market_lane: null,
          market_reasons: ['no_runnable_lane'], lane: 'beta', merged: null, empty: null,
        }),
        // No recorded decision joins no cell.
        outcome('S1', { market_reasons: null }),
      ],
    }), 100);
    expect(report.market_moves).toEqual([
      {
        market_preferred: 'claude', market_lane: 'codex', jobs: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
        overridden: 1, landed: 1, diverged: 1, ran_anyway: 0,
      },
      {
        market_preferred: 'claude', market_lane: null, jobs: 1,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        overridden: 0, landed: 0, diverged: 0, ran_anyway: 1,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('market_preferred=claude market_lane=codex jobs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known) overridden=1 landed=1 diverged=1 ran_anyway=0');
    expect(lines).toContain('market_preferred=claude market_lane=unknown jobs=1 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown overridden=0 landed=0 diverged=0 ran_anyway=1');
    // The move cells render after the other tally blocks and before the outcome rows.
    const moveIdx = lines.findIndex(l => l.startsWith('market_preferred='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(moveIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(moveIdx);
  });

  it('tallies the recorded per-lane rejections into the market_rejected block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        // Refused from claude on quota_exhausted and saturated; the
        // market still chose codex and the work merged.
        outcome('M1', {
          market_lane: 'codex',
          market_rejected: [{ lane: 'claude', reasons: ['quota_exhausted', 'saturated'] }],
          lane: 'codex', merged: true, reverted: false, empty: true,
        }),
        // Refused from claude on quota_exhausted and from beta on
        // lower_rank; the market routed nowhere and the work closed.
        outcome('M2', {
          market_lane: null,
          market_rejected: [
            { lane: 'claude', reasons: ['quota_exhausted'] },
            { lane: 'beta', reasons: ['lower_rank'] },
          ],
          lane: 'alpha', merged: false, empty: null,
        }),
        // A refusal whose reasons stayed unrecorded and a job with no
        // decision at all join no cell.
        outcome('S1', { market_rejected: [{ lane: 'gamma', reasons: null }] }),
        outcome('S2', { market_rejected: null }),
      ],
    }), 100);
    expect(report.market_rejected).toEqual([
      {
        lane: 'claude', code: 'quota_exhausted', jobs: 2, chosen: 1,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        lane: 'beta', code: 'lower_rank', jobs: 1, chosen: 0,
        resolved: 1, held: 0, reverted: 0, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
      {
        lane: 'claude', code: 'saturated', jobs: 1, chosen: 1,
        resolved: 1, held: 1, reverted: 0, merge_rate: 1,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('rejected_lane=claude rejected_reason=quota_exhausted jobs=2 chosen=1 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('rejected_lane=beta rejected_reason=lower_rank jobs=1 chosen=0 resolved=1 held=0 reverted=0 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    expect(lines).toContain('rejected_lane=claude rejected_reason=saturated jobs=1 chosen=1 resolved=1 held=1 reverted=0 merge_rate=1 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    // The rejection cells render after the other tally blocks and before the outcome rows.
    const rejectIdx = lines.findIndex(l => l.startsWith('rejected_lane='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(rejectIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(rejectIdx);
  });

  it('tallies the recorded pass^k scores into the passk_bands block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('P1', { passk: 0.9, model: 'm2', merged: true, reverted: null }),
        outcome('P2', { passk: 0.8, model: 'm3', merged: false, reverted: null }),
        outcome('P3', { passk: 0.1, lane: 'beta', merged: true, reverted: true }),
        // No recorded score joins no cell.
        outcome('S1', { passk: null }),
      ],
    }), 100);
    expect(report.passk_bands).toEqual([
      {
        band: 'score_0_0_25', jobs: 1, pairs: 1,
        resolved: 1, held: 0, reverted: 1, merge_rate: 0,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        passk_mean: 0.1,
      },
      {
        band: 'score_0_75_1_00', jobs: 2, pairs: 2,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
        passk_mean: 0.85,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('passk_band=score_0_0_25 jobs=1 pairs=1 resolved=1 held=0 reverted=1 merge_rate=0 ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown passk_mean=0.1');
    expect(lines).toContain('passk_band=score_0_75_1_00 jobs=2 pairs=2 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown passk_mean=0.85');
    // The score-band cells render after the other tally blocks and before the outcome rows.
    const blockIdx = lines.findIndex(l => l.startsWith('passk_band='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(blockIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(blockIdx);
  });

  it('tallies the recorded usage capture gaps into the usage_gaps block', async () => {
    const report = buildRouterOutcomesReport(read({
      outcomes: [
        outcome('A1', { usage_missing: 'tokens-line-not-in-log', merged: true, reverted: false, empty: true }),
        outcome('A2', { usage_missing: 'tokens-line-not-in-log', merged: false, tokens_total: 900 }),
        outcome('B1', { usage_missing: 'devin-session-db-missing', merged: null, acus: null }),
        // A captured finish and a lane with no gap evidence join no cell.
        outcome('S1', { usage_missing: null, usage_source: 'claude-result-json', tokens_total: 5000 }),
        outcome('S2', { usage_missing: null }),
      ],
    }), 100);
    expect(report.usage_gaps).toEqual([
      {
        reason: 'tokens-line-not-in-log', jobs: 2, usage_known: 1,
        resolved: 2, held: 1, reverted: 0, merge_rate: 0.5,
        ci_first_pass_known: 2, ci_first_pass_rate: 1,
        cost_known: 2, cost_usd_mean: 1.5, wall_known: 2, wall_s_mean: 600,
        empty_known: 1, empty: 1, empty_rate: 1,
      },
      {
        reason: 'devin-session-db-missing', jobs: 1, usage_known: 0,
        resolved: 0, held: 0, reverted: 0, merge_rate: null,
        ci_first_pass_known: 1, ci_first_pass_rate: 1,
        cost_known: 1, cost_usd_mean: 1.5, wall_known: 1, wall_s_mean: 600,
        empty_known: 0, empty: 0, empty_rate: null,
      },
    ]);
    const lines = routerOutcomeLines(report);
    expect(lines).toContain('usage_gap=tokens-line-not-in-log jobs=2 usage_known=1 resolved=2 held=1 reverted=0 merge_rate=0.5 ci_first_pass=1 (2 known) cost_usd_mean=1.5 wall_s_mean=600 empty=1 (1 known)');
    expect(lines).toContain('usage_gap=devin-session-db-missing jobs=1 usage_known=0 resolved=0 held=0 reverted=0 merge_rate=unknown ci_first_pass=1 (1 known) cost_usd_mean=1.5 wall_s_mean=600 empty=unknown');
    // The gap cells render after the other tally blocks and before the outcome rows.
    const gapIdx = lines.findIndex(l => l.startsWith('usage_gap='));
    const outcomeIdx = lines.findIndex(l => l.startsWith('S1 '));
    expect(gapIdx).toBeGreaterThan(-1);
    expect(outcomeIdx).toBeGreaterThan(gapIdx);
  });

  it('reports a missing ledger as state=missing with exit 0', async () => {
    const h = harness(readRouterOutcomes);
    expect(await cmdRouterOutcomes(['--json', '--runs-dir', runsDir()], h.readFn)).toBe(0);
    const report = JSON.parse(h.out());
    expect(report).toMatchObject({ state: 'missing', total: 0, returned: 0, outcomes: [] });
  });

  it('can return recorded work classes for waiting jobs without inventing outcomes', async () => {
    const root = runsDir();
    mkdirSync(join(root, 'metrics'));
    writeFileSync(join(root, 'metrics', 'work-market.jsonl'), [
      '{"schema":"work-market.v1","event":"route_decision","job":"waiting","ts":1,"work_class":"repair"}',
      '{"schema":"work-market.v1","event":"route_decision","job":"waiting","ts":2,"work_class":"feature"}',
      '{"schema":"work-market.v1","event":"route_decision","job":"unknown","ts":2,"work_class":"Unknown"}',
      '{"schema":"work-market.v1","event":"route_decision","job":"waiting","ts":4102444800,"work_class":"repair"}',
    ].join('\n'));
    const onRecordedWorkClasses = vi.fn();
    const report = await readRouterOutcomes({ runsDir: root, ashlarDir: root, authorityEvidence: null, onRecordedWorkClasses });
    expect(onRecordedWorkClasses).toHaveBeenCalledWith(new Map([['waiting', 'feature']]));
    expect(report).toMatchObject({ state: 'missing', outcomes: [] });
  });
});
