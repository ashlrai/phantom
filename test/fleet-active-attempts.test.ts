import { describe, expect, it } from 'vitest';
import { ACTIVE_ATTEMPT, activeLaunchJobs } from '../src/core/fleet/active-attempts.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);

describe('activeLaunchJobs', () => {
  it('folds launch and launch_dedupe claim receipts into active attempts', () => {
    const jobs = activeLaunchJobs([
      line({ event: 'claim', job: 'RQ-A', lane: 'claude' }),
      line({ event: 'launch', job: 'RQ-B', lane: 'devin' }),
      line({ event: 'claim', job: 'RQ-C', lane: 'claude', launch_dedupe: true }),
      line({ event: 'outcome', job: 'RQ-D', state: 'MERGED' }),
      line({ event: 'enqueue', job: 'RQ-E' }),
    ].join('\n'));
    // A plain claim carries no launch_dedupe flag, so it reserves nothing —
    // dispatchd adds only the dedupe-marked claim and the launch receipt.
    expect(jobs.has('RQ-A')).toBe(false);
    expect(jobs.has('RQ-B')).toBe(true);
    expect(jobs.has('RQ-C')).toBe(true);
    expect(jobs.has('RQ-D')).toBe(false);
    expect(jobs.has('RQ-E')).toBe(false);
  });

  it('releases an attempt on finish or launch_terminal', () => {
    const jobs = activeLaunchJobs([
      line({ event: 'launch', job: 'RQ-A' }),
      line({ event: 'finish', job: 'RQ-A', empty: false }),
      line({ event: 'claim', job: 'RQ-B', launch_dedupe: true }),
      line({ event: 'launch_terminal', job: 'RQ-B', reason: 'spawn-failed' }),
      line({ event: 'launch', job: 'RQ-C' }),
      line({ event: 'launch_terminal', job: 'RQ-C', reason: 'launcher-exited' }),
    ].join('\n'));
    expect(jobs.size).toBe(0);
  });

  it('keeps append order: a re-launch after finish reads active again', () => {
    const jobs = activeLaunchJobs([
      line({ event: 'launch', job: 'RQ-A' }),
      line({ event: 'finish', job: 'RQ-A' }),
      line({ event: 'claim', job: 'RQ-A', launch_dedupe: true }),
    ].join('\n'));
    expect(jobs.has('RQ-A')).toBe(true);
  });

  it('skips malformed lines, non-record rows and non-string or empty jobs', () => {
    const jobs = activeLaunchJobs([
      'not json',
      '42',
      '"launch"',
      line({ event: 'launch' }),
      line({ event: 'launch', job: '' }),
      line({ event: 'launch', job: 7 }),
      line({ event: 'launch', job: 'RQ-A' }),
    ].join('\n'));
    expect([...jobs]).toEqual(['RQ-A']);
  });

  it('ignores launch_dedupe values that are not exactly true', () => {
    const jobs = activeLaunchJobs([
      line({ event: 'claim', job: 'RQ-A', launch_dedupe: 'true' }),
      line({ event: 'claim', job: 'RQ-B', launch_dedupe: 1 }),
      line({ event: 'claim', job: 'RQ-C', launch_dedupe: true }),
    ].join('\n'));
    expect(jobs.has('RQ-A')).toBe(false);
    expect(jobs.has('RQ-B')).toBe(false);
    expect(jobs.has('RQ-C')).toBe(true);
  });
});

describe('activeAttempt through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const active = new Set(['RQ-T-1']);
  const rowFor = (set: ReadonlySet<string> | null = active) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, set).rows;

  it('populates activeAttempt from the set and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.activeAttempt).toBe(true);
    expect(rows[1]!.activeAttempt ?? null).toBeNull();
    expect(rows[2]!.activeAttempt ?? null).toBeNull();
  });

  it('replaces deferred_after_selection on every lane view', () => {
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([ACTIVE_ATTEMPT]);
    const personal = marketLaneView('codex-personal', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'codex-personal', personal)).toEqual([ACTIVE_ATTEMPT]);
  });

  it('keeps genuine market rejections — the row was never chosen there', () => {
    const [row] = rowFor();
    // codex-local serves only fast/mid tiers: a work-tier claude-hinted row
    // is rejected there, and dispatchd consults ACTIVE_LAUNCHES before the
    // market — the rejections report beside the deferral.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).toContain(ACTIVE_ATTEMPT);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('supersedes dead-supply, empty-gate, pacing and worktree verdicts', () => {
    // dispatchd checks ACTIVE_LAUNCHES before retired/recut/duplicate and
    // before the market — a row deferred as active-attempt never reaches
    // the dead-supply drops, the empty gate or any post-choose gate this
    // tick, so the in-flight verdict wins over all of them.
    const [deadRow] = parseReadyMarketRows(READY, null, null, null, null, null,
      new Map([['RQ-T-1', 'retired']]), null, active).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(deadRow!, 'claude', view)).toEqual([ACTIVE_ATTEMPT]);
    const [skipRow] = parseReadyMarketRows(READY, null, null, null, null,
      new Map([['RQ-T-1', 'task_empty_repeat_24h']]), null, null, active).rows;
    expect(derivedRowCodes(skipRow!, 'claude', view)).toEqual([ACTIVE_ATTEMPT]);
    const [wtRow] = parseReadyMarketRows(READY, null, null, null, null, null,
      null, new Map([['RQ-T-1', 'worktree_pending_reap']]), active).rows;
    expect(derivedRowCodes(wtRow!, 'claude', view)).toEqual([ACTIVE_ATTEMPT]);
    const pacingCtx = marketContext({
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: NOW_MS / 1000 + 3.5 * 86400 } }),
      nowMs: NOW_MS,
    })!;
    const pacingView = marketLaneView('claude', 0, 2, false, pacingCtx);
    expect(derivedRowCodes(wtRow!, 'claude', pacingView)).toEqual([ACTIVE_ATTEMPT]);
  });

  it('leaves rows unchanged when no active-attempt evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.activeAttempt ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same activeAttempt field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, active);
    expect(row !== null && row !== 'invalid' ? row.activeAttempt : null).toBe(true);
  });
});

describe('active_attempt through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the deferral instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      activeAttempts: new Set(['RQ-A']),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[ACTIVE_ATTEMPT]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    // The same row waiting elsewhere on codex-personal records the same
    // verdict — and never counts as feedable there.
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked[ACTIVE_ATTEMPT]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
