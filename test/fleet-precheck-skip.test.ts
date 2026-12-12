import { describe, expect, it } from 'vitest';
import { precheckGateSkips } from '../src/core/fleet/empty-retry.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const iso = (msAgo: number) => new Date(NOW_MS - msAgo).toISOString();

const READY = 'RQ-DONE-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-DONE-1.md\n'
  + 'RQ-DUP-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-DUP-2.md\n'
  + 'RQ-OPEN-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-OPEN-1.md\n';

describe('precheckGateSkips', () => {
  const decline = (over: Record<string, unknown> = {}) => JSON.stringify({
    event: 'skipped_empty', job: 'RQ-T-1', repo: 'phantom', lane: 'claude',
    code: 11, ts: iso(600_000), ...over,
  });
  const ledger = (...rows: string[]) => rows.join('\n') + '\n';

  it('returns an empty set for a missing ledger and ignores unrelated rows', () => {
    expect(precheckGateSkips(null).size).toBe(0);
    expect(precheckGateSkips(ledger(
      'not json',
      JSON.stringify({ event: 'claim', job: 'RQ-T-1' }),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-T-1', reason: 'task_empty_repeat_24h' }),
      JSON.stringify({ event: 'precheck_parked', job: 'RQ-T-1', code: 13 }),
    )).size).toBe(0);
  });

  it('records coded skipped_empty and precheck_skip declines per job', () => {
    const skips = precheckGateSkips(ledger(
      decline(),
      decline({ job: 'RQ-T-2', code: 14 }),
      decline({ job: 'RQ-T-3', precheck_code: 12, code: undefined }),
      JSON.stringify({ event: 'precheck_skip', job: 'RQ-T-4', repo: 'phantom', lane: 'claude', code: 10, ts: iso(500_000) }),
      JSON.stringify({ event: 'precheck_skip', job: 'RQ-T-5', repo: 'phantom', lane: 'claude', ts: iso(400_000) }),
    ));
    for (const job of ['RQ-T-1', 'RQ-T-2', 'RQ-T-3', 'RQ-T-4', 'RQ-T-5']) {
      expect(skips.has(job), job).toBe(true);
    }
    expect(skips.size).toBe(5);
  });

  it('ignores reason-flavor skips, string codes, unsafe ids and foreign producers', () => {
    const skips = precheckGateSkips(ledger(
      decline({ reason: 'task_empty_repeat_24h', code: undefined }),
      decline({ code: '11' }),
      decline({ job: 'bad id!' }),
      decline({ schema: 'fleet.session-pool.v1' }),
      decline({ schema: 'phm-node-runner.v1' }),
    ));
    expect(skips.size).toBe(0);
  });

  it('lets applied:false veto an earlier verdict on either skip-gate spelling', () => {
    const vetoed = precheckGateSkips(ledger(decline(), decline({ applied: false })));
    expect(vetoed.size).toBe(0);
    const vetoedSkip = precheckGateSkips(ledger(
      decline(),
      JSON.stringify({ event: 'precheck_skip', job: 'RQ-T-1', applied: false, ts: iso(500_000) }),
    ));
    expect(vetoedSkip.size).toBe(0);
    // A dry-run reason-flavor row vetoes too — the job launched either way.
    const vetoedReason = precheckGateSkips(ledger(
      decline(),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-T-1', reason: 'task_empty_repeat_24h', applied: false, ts: iso(500_000) }),
    ));
    expect(vetoedReason.size).toBe(0);
    const rearmed = precheckGateSkips(ledger(decline(), decline({ applied: false }), decline()));
    expect(rearmed.has('RQ-T-1')).toBe(true);
  });

  it('supersedes on dispatch and resolution events', () => {
    for (const event of ['claim', 'batch_claim', 'launch', 'finish', 'launch_terminal', 'publish', 'published', 'task_outcome']) {
      const skips = precheckGateSkips(ledger(decline(), JSON.stringify({ event, job: 'RQ-T-1', ts: iso(500_000) })));
      expect(skips.size, event).toBe(0);
    }
    for (const over of [{ launched: true }, { state: 'MERGED' }, {}]) {
      const skips = precheckGateSkips(ledger(
        decline(), JSON.stringify({ event: 'outcome', job: 'RQ-T-1', ts: iso(500_000), ...over })));
      expect(skips.size, JSON.stringify(over)).toBe(0);
    }
  });

  it('keeps the verdict across DONE-NOOP outcomes and uncoded skips', () => {
    // dispatchd's DONE-NOOP outcome rows carry launched:false — refused,
    // not resolved — so they never supersede the coded decline.
    const declined = precheckGateSkips(ledger(
      decline(),
      JSON.stringify({ event: 'outcome', state: 'DONE-NOOP', job: 'RQ-T-1', launched: false, ts: iso(500_000) })));
    expect(declined.has('RQ-T-1')).toBe(true);
    // A newer reason-flavor skip is the empty gate's verdict — it neither
    // joins this fold nor erases the coded one (derivedRowCodes reports
    // the empty-gate reason first when both stand).
    const shadowed = precheckGateSkips(ledger(
      decline(),
      JSON.stringify({ event: 'skipped_empty', job: 'RQ-T-1', reason: 'task_empty_repeat_24h', ts: iso(500_000) })));
    expect(shadowed.has('RQ-T-1')).toBe(true);
  });

  it('reads the job id across the ledger dialect keys', () => {
    const skips = precheckGateSkips(ledger(
      JSON.stringify({ type: 'skipped_empty', job_id: 'RQ-T-9', code: 14, ts: iso(500_000) })));
    expect(skips.has('RQ-T-9')).toBe(true);
  });
});

describe('precheck_skip through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const skips = new Set(['RQ-DONE-1', 'RQ-DUP-2']);
  const rowsFor = (set: ReadonlySet<string> | null = skips) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, null, null, set).rows;

  it('populates precheckSkip and leaves clean rows null', () => {
    const rows = rowsFor();
    expect(rows.find(r => r.id === 'RQ-DONE-1')!.precheckSkip).toBe(true);
    expect(rows.find(r => r.id === 'RQ-DUP-2')!.precheckSkip).toBe(true);
    expect(rows.find(r => r.id === 'RQ-OPEN-1')!.precheckSkip ?? null).toBeNull();
  });

  it('emits precheck_skip instead of deferred_after_selection on every lane', () => {
    const row = rowsFor().find(r => r.id === 'RQ-DONE-1')!;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row, 'claude', view)).toEqual(['precheck_skip']);
    const personal = marketLaneView('codex-personal', 0, 2, false, ctx);
    expect(derivedRowCodes(row, 'codex-personal', personal)).toEqual(['precheck_skip']);
  });

  it('keeps genuine market rejections beside the decline', () => {
    const row = rowsFor().find(r => r.id === 'RQ-DUP-2')!;
    // cursor is not a builtin lane in this ctx: it rejects the row on
    // eligibility, and the coded decline still reports beside it.
    const view = marketLaneView('cursor', 0, 2, false, ctx);
    const codes = derivedRowCodes(row, 'cursor', view);
    expect(codes[codes.length - 1]).toBe('precheck_skip');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('yields to the empty gate and the earlier per-row verdicts like dispatchd', () => {
    // dispatchd evaluates the empty gate before precheck: when both
    // verdicts stand the earlier gate's reason reports.
    const both = parseReadyMarketRows(READY, null, null, null, null,
      new Map([['RQ-DONE-1', 'task_empty_repeat_24h']]), null, null,
      null, null, null, null, null, skips).rows
      .find(r => r.id === 'RQ-DONE-1')!;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(both, 'claude', view)).toEqual(['task_empty_repeat_24h']);
    // An in-flight attempt still reports active_attempt — dispatchd's
    // ACTIVE_LAUNCHES check precedes the coded decline.
    const flying = parseReadyMarketRows(READY, null, null, null, null, null, null, null,
      new Set(['RQ-DONE-1']), null, null, null, null, skips).rows
      .find(r => r.id === 'RQ-DONE-1')!;
    expect(derivedRowCodes(flying, 'claude', view)).toEqual(['active_attempt']);
  });

  it('supersedes every post-choose transient defer like the empty gate', () => {
    // dispatchd consults own-job in-flight, quota pacing, the finished-
    // worktree mark, launch_hold and the precheck park only after the market
    // chooses a lane. A coded DONE-NOOP decline is the job's terminal supply
    // verdict, so it reports over all of them — the same precedence the
    // empty gate's earlier verdict already has (fleet-launch-hold.test.ts).
    const gated = (job: string, skip: ReadonlySet<string>) => parseReadyMarketRows(
      READY, null, null, null, null, null, null,
      new Map([[job, 'worktree_pending_reap']]),
      null, null, null, null, null,
      skip,
      new Map([[job, 'launch_retry_wait']]),
      new Map([[job, 'claude']]),
      null, null,
      new Map([[job, 'job_in_flight']]),
    ).rows.find(r => r.id === job)!;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    // Control: the same evidences on a clean row resolve to the first
    // post-choose defer dispatchd consults — own-job in-flight — proving
    // each gate's evidence is wired and would otherwise fire.
    expect(derivedRowCodes(gated('RQ-OPEN-1', new Set<string>()), 'claude', view)).toEqual(['job_in_flight']);
    // With the decline standing it is the terminal verdict instead.
    expect(derivedRowCodes(gated('RQ-DONE-1', skips), 'claude', view)).toEqual(['precheck_skip']);
    // Quota pacing is ctx-derived rather than row evidence; it yields too.
    const pacingCtx = marketContext({
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: NOW_MS / 1000 + 3.5 * 86400 } }),
      nowMs: NOW_MS,
    })!;
    const pacingView = marketLaneView('claude', 0, 2, false, pacingCtx);
    const paced = parseReadyMarketRows(READY, null, null, null, null, null, null,
      null, null, null, null, null, null, skips, null, null, null, null, null).rows;
    expect(derivedRowCodes(paced.find(r => r.id === 'RQ-OPEN-1')!, 'claude', pacingView)).toEqual(['quota_pacing']);
    expect(derivedRowCodes(paced.find(r => r.id === 'RQ-DONE-1')!, 'claude', pacingView)).toEqual(['precheck_skip']);
  });

  it('leaves rows unchanged when no decline evidence is supplied', () => {
    const [row] = parseReadyMarketRows(READY, null).rows;
    expect(row!.precheckSkip ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same precheckSkip field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, null, null, null, null, skips);
    expect(row !== null && row !== 'invalid' ? row.precheckSkip : null).toBe(true);
  });
});

describe('precheck_skip through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the coded decline instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      precheckSkips: new Set(['RQ-A']),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.['precheck_skip']).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked['precheck_skip']).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
