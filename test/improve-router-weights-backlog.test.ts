import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ROUTER_WEIGHTS_MAX_ITEMS,
  ROUTER_WEIGHTS_MIN_SHIFT,
  routerWeightBacklogItems,
  type RouterWeightsItemsOptions,
} from '../src/core/improve/router-weights-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl outcome row in the shape the recovery suite for
 * router.weight-proposals.v1 uses: lane/model/tier/work_class/phase
 * fields the outcome fold resolves — MERGED holds, CLOSED resolves
 * merged:false, VERIFIED leaves merged:null (unknown, never a failure).
 */
const event = (job: string, lane: string, workClass: string, phase: string | null): string =>
  J({ job, lane, model: 'synthetic-model', tier: 'work', work_class: workClass, ...(phase ? { phase } : {}) });
const mergedRows = (n: number, lane: string, workClass: string, prefix = 'm'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${lane}-${workClass}-${i}`, lane, workClass, 'MERGED'));
const closedRows = (n: number, lane: string, workClass: string, prefix = 'c'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${lane}-${workClass}-${i}`, lane, workClass, 'CLOSED'));
const unknownRows = (n: number, lane: string, workClass: string, prefix = 'u'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${lane}-${workClass}-${i}`, lane, workClass, 'VERIFIED'));

describe('routerWeightBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'router-weights-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }
  const ashlar = (): string => {
    const dir = join(home, 'ashlr');
    return dir;
  };
  const opts = (dir: string, extra: Partial<RouterWeightsItemsOptions> = {}): RouterWeightsItemsOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: ashlar(), authorityEvidence: [], ...extra,
  });

  it('emits one item per material proposal and validates it', async () => {
    const dir = await runsDir('runs-hit', [
      ...mergedRows(20, 'codex', 'judgment'),
      ...closedRows(20, 'claude', 'bulk'),
      // Below the fold's 20-known-outcome floor: refused, never an item.
      ...mergedRows(5, 'devin', 'standard', 'few'),
      // merged:null outcomes are unknown evidence, never a proposal group.
      ...unknownRows(20, 'cursor', 'judgment', 'unk'),
    ]);
    const items = await routerWeightBacklogItems(opts(dir));
    expect(items).toHaveLength(2);
    const up = items.find((i) => i.prompt.includes("'judgment'") && i.prompt.includes("'codex'"))!;
    const down = items.find((i) => i.prompt.includes("'bulk'") && i.prompt.includes("'claude'"))!;
    expect(up).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'router-weights' });
    expect(up!.id).toMatch(/^fleet-router-weights-[0-9a-f]{16}$/);
    expect(validBacklogItem(up)).not.toBeNull();
    expect(up!.title).toContain('judgment/codex');
    expect(up!.prompt).toContain('0.5');
    expect(up!.prompt).toContain('proposed');
    expect(up!.prompt).toContain('20 known outcomes');
    expect(up!.prompt).toContain('phm fleet router-weights');
    expect(up!.prompt).toContain('no weights.json');
    expect(up!.prompt).toContain('no-change');
    expect(down!.prompt).toContain('under-merges');
    expect(down!.title).toContain('below');
  });

  it('quotes the report\'s recorded evidence and the unknown-cohort resolution', async () => {
    const richMerged = (i: number): string => J({
      job: `ev-m-codex-judgment-${i}`, lane: 'codex', model: 'synthetic-model', tier: 'work',
      work_class: 'judgment', phase: 'MERGED', wall_s: 300 + i, ttm_s: 3600,
      tokens_total: 40000 + i * 100, diff_files: 3, diff_lines: 90, cost_usd: 0.4,
      acus: 1.2, ci_first_pass: i % 5 !== 0, usage_missing: 'devin-sessions-missing',
      repo: 'ashlrai/phantom', sublane: 'fable',
      // The dispatch-stamped experiment labels ride every row: the
      // group's arm composition joins the same cohort evidence.
      ab: 'TERRA-AB-1', arm: i % 2 === 0 ? 'treatment' : 'control',
    });
    const richClosed = (i: number): string => J({
      job: `ev-c-claude-bulk-${i}`, lane: 'claude', model: 'synthetic-model', tier: 'work',
      work_class: 'bulk', phase: 'CLOSED', wall_s: 500 + i, tokens_total: 60000,
      diff_files: 8, diff_lines: 200,
    });
    const dir = await runsDir('runs-evidence', [
      ...Array.from({ length: 20 }, (_, i) => richMerged(i)),
      ...Array.from({ length: 20 }, (_, i) => richClosed(i)),
      // The unknown cohort: one job explained by each recorded signal family.
      J({
        job: 'ev-u-crash', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment',
        phase: 'VERIFIED', exit_code: 1, failure_class: 'agent_exit_nonzero', empty: true, empty_class: 'error',
      }),
      J({ event: 'skipped_empty', reason: 'already_done', job: 'ev-u-skip', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment' }),
      J({ event: 'dispatch_deferred', reason: 'duplicate-request', job: 'ev-u-defer', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment' }),
      J({ event: 'outcome', state: 'DONE-NOOP', reason: 'already-merged', job: 'ev-u-noop', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment' }),
      // A transient launch_failed retry receipt tallies diagnostically
      // and stays unresolved — the requeued attempt's outcome is
      // still unrecorded.
      J({ event: 'launch_failed', reason: 'launch_timeout', class: 'retryable', action: 'retry', attempt: 1, job: 'ev-u-launch', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment' }),
      // A claim's recorded lane-override verdict tallies the same way:
      // the unexplained job was dispatched off-hint with the refused
      // lane's blocking codes beside it, still awaiting its verdict.
      J({ event: 'claim', job: 'ev-u-cursor-judgment-0', lane: 'cursor', lane_hint: 'codex', lane_override: 'resource_fit', lane_hint_blocked_by: ['quota_exhausted'] }),
      // A quota-exhausted handoff advisory and an autobackoff hold on
      // two more unexplained jobs: the advisory's lane/target and the
      // hold's lane/pattern ride the resolution line beside their
      // trigger tallies. The quota verdict is queue-side context and
      // stays unresolved; the hold explains its job's missing verdict.
      J({ job: 'ev-u-handoff', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment', phase: 'VERIFIED' }),
      J({ schema: 'session-failover.v1', event: 'session_handoff_advisory', advisory: true, job: 'ev-u-handoff', trigger: 'quota-exhausted', lane: 'cursor', target: 'codex' }),
      J({ job: 'ev-u-wall', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment', phase: 'VERIFIED' }),
      J({ event: 'autobackoff_hold', job: 'ev-u-wall', lane: 'cursor', pattern: 'claude_usage_limit', until: '2026-12-06T00:00:00Z', src: 'default' }),
      // Bare verified rows carry no recorded explanation: the unresolved remainder.
      ...unknownRows(3, 'cursor', 'judgment', 'ev-u'),
      // A batch member inside the known cohort: its batch_claim receipt
      // plus the session wrapper's batch_size rows ride the group
      // evidence as batched share and session-size dose. A merged job
      // that was also attempted through the session pool carries the
      // pool's lease-expiry verdict into the same group evidence.
      J({ job: 'RQ-BATCH-ev0001', event: 'launch', lane: 'codex', batch_size: 4 }),
      J({ event: 'batch_claim', job: 'ev-m-codex-judgment-0', batch: 'RQ-BATCH-ev0001' }),
      J({ schema: 'fleet.session-pool.v1', event: 'finish', job: 'sess-1:3', jobId: 'ev-m-codex-judgment-1', sessionId: 'sess-1', outcome: 'lease-expiry' }),
      // A merged job that burned a recorded launch attempt before
      // resolving carries the receipt into the same group evidence —
      // launch churn the held-merge tally otherwise hides.
      J({ event: 'launch_failed', reason: 'provider_unavailable', class: 'retryable', action: 'retry', attempt: 2, job: 'ev-m-codex-judgment-2', lane: 'codex', model: 'synthetic-model', tier: 'work', work_class: 'judgment' }),
      // A pooled job inside the unknown cohort whose standing verdict
      // is the pool's recorded `completed` — its terminal success
      // explains the missing merge verdict like a node `succeeded`.
      J({ job: 'ev-u-spool', lane: 'cursor', model: 'synthetic-model', tier: 'work', work_class: 'judgment', phase: 'VERIFIED' }),
      J({ schema: 'fleet.session-pool.v1', event: 'finish', job: 'sess-1:4', jobId: 'ev-u-spool', sessionId: 'sess-1', outcome: 'completed' }),
    ]);
    const items = await routerWeightBacklogItems(opts(dir));
    const up = items.find((i) => i.prompt.includes("'judgment'") && i.prompt.includes("'codex'"))!;
    expect(up).toBeDefined();
    // Every recorded per-group signal the report prints now rides the prompt.
    for (const signal of [
      'wall_s=', 'ttm_s=', 'tokens_total=', 'diff_files=', 'diff_lines=',
      'cost_usd=', 'acus=', 'ci_first_pass=', 'usage_missing=20', 'repos=',
      'models=20(synthetic-model:20)', 'tiers=20(work:20)', 'sublanes=20(fable:20)',
      'batch=1(sized:1,size_mean:4)',
      'session_pool=1(lease-expiry:1)',
      'launch_fail=1(reasons:provider_unavailable:1,classes:retryable:1,actions:retry:1,attempt_mean:2(1))',
      'experiment_arms=20(TERRA-AB-1/control:10,TERRA-AB-1/treatment:10)',
    ]) {
      expect(up!.prompt).toContain(signal);
    }
    // The set-level unknown-cohort resolution rides every item: the
    // explained families tally their recorded reasons, the bare
    // verified rows and the queue-side verdicts stay unresolved.
    expect(up!.prompt).toContain('unknown resolution:');
    expect(up!.prompt).toContain('nonzero_exit=1');
    expect(up!.prompt).toContain('skipped=1');
    expect(up!.prompt).toContain('deferred=1');
    expect(up!.prompt).toContain('noop=1');
    expect(up!.prompt).toContain('failure_classes=agent_exit_nonzero:1');
    expect(up!.prompt).toContain('empty_classes=error:1');
    expect(up!.prompt).toContain('skip_reasons=already_done:1');
    expect(up!.prompt).toContain('defer_reasons=duplicate-request:1');
    expect(up!.prompt).toContain('noop_reasons=already-merged:1');
    expect(up!.prompt).toContain('launch_failures=1');
    expect(up!.prompt).toContain('launch_fail_reasons=launch_timeout:1');
    expect(up!.prompt).toContain('launch_fail_classes=retryable:1');
    expect(up!.prompt).toContain('launch_fail_actions=retry:1');
    expect(up!.prompt).toContain('lane_overrides=1(resource_fit:1)');
    expect(up!.prompt).toContain('lane_blocked=1(quota_exhausted:1)');
    // The advisory's lane/target and the hold's lane/pattern ride
    // beside their trigger tallies; the quota verdict stays
    // unresolved so the remainder is the bare verified rows, the
    // launch retry and the advised job.
    expect(up!.prompt).toContain('handoff_triggers=quota-exhausted:1');
    expect(up!.prompt).toContain('handoff_lanes=cursor:1');
    expect(up!.prompt).toContain('handoff_targets=codex:1');
    expect(up!.prompt).toContain('provider_wall_triggers=usage-limit:1');
    expect(up!.prompt).toContain('provider_wall_lanes=cursor:1');
    expect(up!.prompt).toContain('provider_wall_patterns=claude_usage_limit:1');
    // The pool's completed verdict explains its job the same way a
    // node succeeded does; the verdict mix rides the resolution line.
    expect(up!.prompt).toContain('session_pool_completed=1');
    expect(up!.prompt).toContain('session_pool_verdicts=completed:1');
    expect(up!.prompt).toContain('unresolved=5');
    // The report's fleet-wide tallies ride every item too: usage_missing
    // capture-gap reasons and the repo labels across every folded
    // outcome (known, unknown and unclassified alike).
    expect(up!.prompt).toContain('usage coverage: missing=devin-sessions-missing:20');
    expect(up!.prompt).toContain('repo mix: ashlrai/phantom:20');
    // Every side ledger is absent in this hermetic run: their tallies
    // are withheld and the coverage clause names each unread ledger, so
    // an absent group never reads as "none recorded".
    for (const absent of [
      'merge_queue=', 'cross_reviews=', 'empty_tags=', 'market_reasons=', 'market_rejected=',
      'market_lane=', 'market_preferred=', 'market_overrides=',
    ]) {
      expect(up!.prompt).not.toContain(absent);
    }
    expect(up!.prompt).toContain('empty-tags ledger is missing');
    expect(up!.prompt).toContain('merge-events ledger is missing');
    expect(up!.prompt).toContain('cross-review ledger is missing');
    expect(up!.prompt).toContain('work-market ledger is missing');
    // The coverage clause names every degraded ledger the report does —
    // the review-signal ledger whose withheld review_loads tally
    // previously went unnamed, plus eval, spend, revert, reward and
    // launch-cost coverage an absent figure could be mistaken for
    // "none recorded" without.
    for (const degraded of [
      'lane-scores eval projection is missing',
      'api-spend ledger is missing',
      'revert-outcomes ledger is missing',
      'reward-signals ledger is missing',
      'launch-cost ledger is missing',
      'review-signals ledger is missing',
    ]) {
      expect(up!.prompt).toContain(degraded);
    }
    // authorityEvidence:[] is caller-asserted complete evidence — the
    // authority join reads 'read', so no authority clause appears.
    expect(up!.prompt).not.toContain('authority-recorded reverts');
  });

  it('quotes the market\'s lane-level routing intent inside the unknown-cohort resolution', async () => {
    // The newest route_decision's chosen_lane/preferred_lane/override
    // are the market's lane-level intent for each unexplained job — the
    // same diagnostic family as market_reasons/market_rejected, riding
    // the prompt only when the work-market ledger read.
    const dir = await runsDir('runs-market-intent', [
      ...mergedRows(20, 'codex', 'judgment'),
      ...unknownRows(3, 'cursor', 'judgment', 'mi'),
      // mi-cursor-judgment-3 ran on codex: its decision's codex pick agrees.
      J({ job: 'mi-cursor-judgment-3', lane: 'codex', model: 'synthetic-model', tier: 'work', work_class: 'judgment', phase: 'VERIFIED' }),
    ]);
    const decision = (job: string, chosen: string | null, preferred: string | null,
      overrideReason: string | null, codes: string[]): string => J({
      schema: 'work-market.v1', event: 'route_decision', job,
      chosen_lane: chosen, preferred_lane: preferred, work_class: 'judgment',
      override: overrideReason === null ? null : { reason: overrideReason },
      rejected_lanes: [], reason_codes: codes, ts: 3_000,
    });
    await writeFile(join(dir, 'metrics', 'work-market.jsonl'), [
      // Two jobs the market sent to beta that ran on cursor (diverge).
      decision('mi-cursor-judgment-0', 'beta', 'beta', 'resource_fit', ['preferred_lane']),
      decision('mi-cursor-judgment-1', 'beta', 'beta', null, ['preferred_lane']),
      // One the market sent to codex that ran there (agree).
      decision('mi-cursor-judgment-3', 'codex', 'codex', null, ['preferred_lane']),
      // One whose decision chose no lane but recorded a hint and an
      // override verdict — joins the hint/override tallies only.
      decision('mi-cursor-judgment-2', null, 'devin', 'unknown_preference', ['no_runnable_lane']),
    ].join('\n') + '\n');
    const items = await routerWeightBacklogItems(opts(dir));
    const up = items.find((i) => i.prompt.includes("'judgment'") && i.prompt.includes("'codex'"))!;
    expect(up).toBeDefined();
    expect(up!.prompt).toContain('market_lane=3(agree:1,diverge:2,lanes:beta:2,codex:1)');
    expect(up!.prompt).toContain('market_preferred=beta:2,codex:1,devin:1');
    expect(up!.prompt).toContain('market_overrides=2(resource_fit:1,unknown_preference:1)');
    expect(up!.prompt).toContain('market_reasons=preferred_lane:3,no_runnable_lane:1');
  });

  it('quotes the market\'s recorded lane view inside the group evidence', async () => {
    // The same newest route_decision's ranking_inputs entry for the
    // lane that ran is decision-time market evidence about the
    // executor — the prompt quotes the group's recorded views with
    // their own coverage counts exactly as the report renders them.
    const rows = mergedRows(20, 'codex', 'judgment');
    const dir = await runsDir('runs-market-view', rows);
    const view = (running: number, target: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      running, target, empty_rate: 0.2, yield_rate: 0.7, latency_s: 300,
      cost_class: 'included', posture: 'balanced', ...extra,
    });
    await writeFile(join(dir, 'metrics', 'work-market.jsonl'), [
      // Ten jobs read a half-utilized included lane, eight a saturated
      // metered one, two recorded no view for codex — market_view=18.
      ...rows.map((row, i) => {
        const job = JSON.parse(row).job as string;
        const ranking_inputs = i < 10 ? { codex: view(2, 4) }
          : i < 18 ? { codex: view(4, 4, { empty_rate: 0.4, yield_rate: 0.3, latency_s: 600, cost_class: 'metered', posture: 'preserve' }) }
          : { claude: view(1, 4) };
        return J({
          schema: 'work-market.v1', event: 'route_decision', job,
          chosen_lane: 'codex', preferred_lane: 'codex', work_class: 'judgment',
          override: null, rejected_lanes: [], reason_codes: ['preferred_lane'],
          ranking_inputs, ts: 3_000 + i,
        });
      }),
    ].join('\n') + '\n');
    const items = await routerWeightBacklogItems(opts(dir));
    const up = items.find((i) => i.prompt.includes("'judgment'") && i.prompt.includes("'codex'"))!;
    expect(up).toBeDefined();
    expect(up!.prompt).toContain('market_view=18(');
    expect(up!.prompt).toContain('postures:balanced:10,preserve:8');
    expect(up!.prompt).toContain('cost_classes:included:10,metered:8');
  });

  it('names each degraded ledger in the coverage clause and clears it when that ledger reads', async () => {
    const dir = await runsDir('runs-coverage', mergedRows(20, 'codex', 'judgment'));
    const items = await routerWeightBacklogItems(opts(dir));
    const up = items.find((i) => i.prompt.includes("'judgment'"))!;
    expect(up).toBeDefined();
    // Every side ledger is absent in this hermetic run: the coverage
    // clause names each degraded ledger — including the review-signal
    // ledger whose withheld review_loads tally previously went
    // unnamed — so an absent figure never reads as "none recorded".
    for (const degraded of [
      'lane-scores eval projection is missing',
      'api-spend ledger is missing',
      'work-market ledger is missing',
      'empty-tags ledger is missing',
      'merge-events ledger is missing',
      'revert-outcomes ledger is missing',
      'reward-signals ledger is missing',
      'launch-cost ledger is missing',
      'cross-review ledger is missing',
      'review-signals ledger is missing',
    ]) {
      expect(up!.prompt).toContain(degraded);
    }
    // An existing-but-empty review-signals ledger flips its state to
    // 'read': the coverage clause stops naming it while the withheld
    // review_loads tally stays gated on recorded observations — the
    // same null-gating the report applies.
    await mkdir(join(ashlar(), 'devin'), { recursive: true });
    await writeFile(join(ashlar(), 'devin', 'review-signals.jsonl'), '');
    const reread = await routerWeightBacklogItems(opts(dir));
    const again = reread.find((i) => i.prompt.includes("'judgment'"))!;
    expect(again).toBeDefined();
    expect(again!.prompt).not.toContain('review-signals ledger is missing');
    expect(again!.prompt).not.toContain('review_load joins cover only the newest bytes');
    expect(again!.prompt).not.toContain('review_loads=');
    // The other degraded ledgers are still named.
    expect(again!.prompt).toContain('api-spend ledger is missing');
    expect(again!.prompt).toContain('cross-review ledger is missing');
  });

  it('emits nothing below the materiality bar or for another repository', async () => {
    // 2 merged + 2 closed on one group: known=4 >= minSamples override,
    // held-merge rate exactly 0.5 → shift 0 → 'proposed' but not material.
    const flat = await runsDir('runs-flat', [
      ...mergedRows(2, 'codex', 'judgment', 'f-m'),
      ...closedRows(2, 'codex', 'judgment', 'f-c'),
    ]);
    expect(await routerWeightBacklogItems(opts(flat, { minSamples: 2 }))).toEqual([]);

    const dir = await runsDir('runs-repo', mergedRows(20, 'codex', 'judgment'));
    expect(await routerWeightBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await routerWeightBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits nothing for a missing or unreadable ledger', async () => {
    const empty = await runsDir('runs-empty');
    expect(await routerWeightBacklogItems(opts(empty))).toEqual([]);
    expect(await routerWeightBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    // A directory where the ledger should be is 'not-file', never 'read'.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await routerWeightBacklogItems(opts(notFile))).toEqual([]);
  });

  it('honours the materiality bar, item limit and stable ids', async () => {
    const dir = await runsDir('runs-many', [
      ...mergedRows(20, 'codex', 'judgment'),
      ...closedRows(20, 'claude', 'bulk'),
      ...closedRows(20, 'devin', 'standard'),
    ]);
    const o = opts(dir);
    const first = await routerWeightBacklogItems(o);
    const second = await routerWeightBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first.length).toBeGreaterThan(1);
    const limited = await routerWeightBacklogItems(opts(dir, { limit: 1 }));
    expect(limited).toHaveLength(1);
    // A raised materiality bar above the capped 0.1 shift emits nothing.
    expect(await routerWeightBacklogItems(opts(dir, { minShift: 0.2 }))).toEqual([]);
    expect(ROUTER_WEIGHTS_MIN_SHIFT).toBeGreaterThan(0);
    expect(ROUTER_WEIGHTS_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('appends router-weight items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), [
      ...mergedRows(20, 'codex', 'judgment'),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const weightItems = first.items.filter((i) => i.id.startsWith('fleet-router-weights-'));
    expect(weightItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(weightItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-router-weights-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-router-weights-'))).toHaveLength(1);
  });
});
