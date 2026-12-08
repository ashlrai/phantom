import { describe, expect, it } from 'vitest';
import { readReadyWorktrees, WORKTREE_PENDING_REAP } from '../src/core/fleet/ready-worktree.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';
const RQ = '- READY RQ-T-9 (x):\n';
const HOME = '/h';
const PROJECTS = `${HOME}/Projects/ashlrai`;
const WT = `${PROJECTS}/wt`;

/** Injected filesystem: `dirs` answers isDirectory, `files` answers readText. */
const io = (dirs: readonly string[], files: Record<string, string> = {}) => ({
  isDirectory: async (path: string) => dirs.includes(path),
  readText: async (path: string) => files[path] ?? null,
});
const onHost = (dirs: readonly string[] = [], files: Record<string, string> = {}) =>
  ({ home: HOME, io: io([PROJECTS, ...dirs], files) });

describe('readReadyWorktrees', () => {
  it('returns undefined without ready text and off the dispatchd host', async () => {
    await expect(readReadyWorktrees('/runs', null, RQ, onHost([`${WT}/RQ-T-1`]))).resolves.toBeUndefined();
    // No ~/Projects/ashlrai checkout root: the wt/ marks are unobservable,
    // so the gate stays unmodelled like readReadyAdmission's probes.
    await expect(readReadyWorktrees('/runs', READY, RQ,
      { home: HOME, io: io([]) })).resolves.toBeUndefined();
  });

  it('returns an empty map on the dispatchd host with no worktree marks', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ, onHost());
    expect(worktrees?.size).toBe(0);
  });

  it('marks a job whose finished worktree still awaits reap', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`, `${WT}/RQ-T-3`]));
    expect(worktrees?.get('RQ-T-1')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.get('RQ-T-3')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.has('RQ-T-2')).toBe(false);
    expect(worktrees?.size).toBe(2);
  });

  it('exempts queue/keep.txt members — dispatchd\'s one-shot supervisor pass', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`, `${WT}/RQ-T-2`], { '/runs/queue/keep.txt': 'RQ-T-1\nRQ-T-9\n' }));
    // RQ-T-1 is kept: exempt even with a worktree present. RQ-T-9 in the
    // list has no ready row, so it contributes nothing.
    expect(worktrees?.has('RQ-T-1')).toBe(false);
    expect(worktrees?.get('RQ-T-2')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.size).toBe(1);
  });

  it('reads an absent or unreadable keep.txt as empty, like dispatchd\'s rd()', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`]));
    expect(worktrees?.get('RQ-T-1')).toBe(WORKTREE_PENDING_REAP);
  });

  it('exempts a kept-for-supervisor publish receipt', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`, `${WT}/RQ-T-2`], {
        '/runs/RQ-T-1.publish': 'attempt 1\nRESULT PUBLISH-ABORT secret shape\n',
        '/runs/RQ-T-2.publish': 'noise\nRESULT FAIL no work\nmore\n',
      }));
    // Any RESULT line that is not RESULT PR/RESULT EMPTY marks work the
    // supervisor still owns — the worktree is kept, not awaiting reap.
    expect(worktrees?.has('RQ-T-1')).toBe(false);
    expect(worktrees?.has('RQ-T-2')).toBe(false);
    expect(worktrees?.size).toBe(0);
  });

  it('keeps RESULT PR and RESULT EMPTY receipts deferred', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`, `${WT}/RQ-T-2`, `${WT}/RQ-T-3`], {
        '/runs/RQ-T-1.publish': 'RESULT PR https://github.com/x/y/pull/8\n',
        '/runs/RQ-T-2.publish': 'RESULT EMPTY no changes\n',
        '/runs/RQ-T-3.publish': 'RESULT PR https://github.com/x/y/pull/9\nRESULT FAIL retried\n',
      }));
    // RESULT PR/EMPTY receipts are not supervisor exemptions — the
    // worktree still awaits reap (PR rows are dead supply anyway; the
    // EMPTY receipt only exempts nothing here). RQ-T-3's LAST RESULT line
    // is FAIL, which IS a supervisor receipt — dispatchd reads r[-1].
    expect(worktrees?.get('RQ-T-1')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.get('RQ-T-2')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.has('RQ-T-3')).toBe(false);
    expect(worktrees?.size).toBe(2);
  });

  it('defers a worktree-marked job with no publish receipt', async () => {
    const worktrees = await readReadyWorktrees('/runs', READY, RQ,
      onHost([`${WT}/RQ-T-1`]));
    expect(worktrees?.get('RQ-T-1')).toBe(WORKTREE_PENDING_REAP);
  });

  it('probes only market-valid ready rows', async () => {
    const ready = 'RQ-T-1\tphantom\tclaude\tbogus-tier\t/runs/queue/prompts/RQ-T-1.md\n'
      + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n';
    const probed: string[] = [];
    const worktrees = await readReadyWorktrees('/runs', ready, RQ, {
      home: HOME,
      io: {
        isDirectory: async (path: string) => {
          if (path === PROJECTS) return true;
          probed.push(path);
          return path === `${WT}/RQ-T-2`;
        },
        readText: async () => null,
      },
    });
    // RQ-T-1's tier rejects it before the market — dispatchd never reaches
    // the worktree check for it, so its wt/ dir is never probed.
    expect(probed).toEqual([`${WT}/RQ-T-2`]);
    expect(worktrees?.get('RQ-T-2')).toBe(WORKTREE_PENDING_REAP);
    expect(worktrees?.has('RQ-T-1')).toBe(false);
  });
});

describe('worktreeCode through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const worktrees = new Map([['RQ-T-1', WORKTREE_PENDING_REAP]]);
  const rowFor = (map: ReadonlyMap<string, string> | null = worktrees) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, map).rows;

  it('populates worktreeCode from the worktrees map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.worktreeCode).toBe(WORKTREE_PENDING_REAP);
    expect(rows[1]!.worktreeCode ?? null).toBeNull();
  });

  it('replaces deferred_after_selection on every lane view', () => {
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([WORKTREE_PENDING_REAP]);
    const personal = marketLaneView('codex-personal', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'codex-personal', personal)).toEqual([WORKTREE_PENDING_REAP]);
  });

  it('keeps genuine market rejections — the row was never chosen there', () => {
    const [row] = rowFor();
    // codex-local serves only fast/mid tiers: a work-tier claude-hinted row
    // is rejected there, and dispatchd consults the worktree mark only
    // after a lane is chosen — the rejections report alone.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).not.toContain(WORKTREE_PENDING_REAP);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('keeps quota_pacing when the pacing gate already deferred the row', () => {
    // Half the weekly window remains: elapsed 0.5 paces routine work to 60%.
    const pacingCtx = marketContext({
      slots: '{}',
      budget: JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: NOW_MS / 1000 + 3.5 * 86400 } }),
      nowMs: NOW_MS,
    })!;
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, pacingCtx);
    // dispatchd checks pacing before the worktree mark: the row keeps
    // quota_pacing, never reaching the worktree verdict.
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['quota_pacing']);
  });

  it('keeps dead-supply and empty-gate verdicts ahead of the worktree mark', () => {
    const [deadRow] = parseReadyMarketRows(READY, null, null, null, null, null,
      new Map([['RQ-T-1', 'retired']]), worktrees).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(deadRow!, 'claude', view)).toEqual(['retired']);
    const [skipRow] = parseReadyMarketRows(READY, null, null, null, null,
      new Map([['RQ-T-1', 'task_empty_repeat_24h']]), null, worktrees).rows;
    // The recorded empty-gate decline is the job's terminal truth once the
    // worktree clears — it keeps precedence over the transient mark.
    expect(derivedRowCodes(skipRow!, 'claude', view)).toEqual(['task_empty_repeat_24h']);
  });

  it('leaves rows unchanged when no worktree evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.worktreeCode ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same worktreeCode field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, worktrees);
    expect(row !== null && row !== 'invalid' ? row.worktreeCode : null).toBe(WORKTREE_PENDING_REAP);
  });
});

describe('worktree_pending_reap through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the deferral instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      worktrees: new Map([['RQ-A', WORKTREE_PENDING_REAP]]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[WORKTREE_PENDING_REAP]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    // The same row waiting elsewhere on codex-personal records the same
    // verdict — and never counts as feedable there.
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked[WORKTREE_PENDING_REAP]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
