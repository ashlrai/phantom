import { describe, expect, it } from 'vitest';
import {
  PARENT_ACTIVE, readReadyRecoveryWaits, reapingJobIds,
} from '../src/core/fleet/ready-recovery-wait.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
// RQ-P-CR1 is the undone recovery child of RQ-P; RQ-Q-CR1's recovery is
// done; RQ-T-9 is an ordinary job with no recovery relations.
const READY = 'RQ-P-CR1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-P-CR1.md\n'
  + 'RQ-Q-CR1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-Q-CR1.md\n'
  + 'RQ-T-9\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-9.md\n';
const RECOVERIES = JSON.stringify({
  'RQ-P': { job: 'RQ-P-CR1', done: false },
  'RQ-Q': { job: 'RQ-Q-CR1', done: true },
});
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
const REC_FILE = { '/runs/queue/claude-recoveries.json': RECOVERIES };
// Off the dispatchd host but with the runs-root recoveries file readable:
// the wt/<parent> leg is unobservable while the ledger/.reaping legs still fold.
const offHostRec = { home: HOME, io: io([], REC_FILE) };

describe('reapingJobIds', () => {
  it('folds .reaping markers like dispatchd\'s glob and ignores other entries', () => {
    const ids = reapingJobIds(['RQ-P.reaping', 'RQ-T-9.batched', 'notes.txt', '.reaping', 'x.reaping.bak']);
    expect(ids).toEqual(new Set(['RQ-P']));
  });
});

describe('readReadyRecoveryWaits', () => {
  it('returns undefined without ready text', async () => {
    await expect(readReadyRecoveryWaits('/runs', null, null, ['RQ-P.reaping'], new Set(['RQ-P']), onHost())).resolves.toBeUndefined();
  });

  it('returns an empty set when the recoveries file is absent or malformed', async () => {
    // dispatchd reads a missing file as {} — no children, gate inert.
    await expect(readReadyRecoveryWaits('/runs', READY, null, ['RQ-P.reaping'], new Set(['RQ-P']), onHost())).resolves.toEqual(new Set());
    await expect(readReadyRecoveryWaits('/runs', READY, null, ['RQ-P.reaping'], new Set(['RQ-P']),
      onHost([], { '/runs/queue/claude-recoveries.json': 'not json' }))).resolves.toEqual(new Set());
  });

  it('returns an empty set when no ready row is an undone recovery child', async () => {
    const ready = 'RQ-T-9\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-9.md\n';
    await expect(readReadyRecoveryWaits('/runs', ready, null, ['RQ-P.reaping'], new Set(['RQ-P']), onHost())).resolves.toEqual(new Set());
  });

  it('returns undefined when undone children exist but no leg is observable', async () => {
    // No queue/run listing, no ledger fold, no dispatchd-host checkout:
    // the parent union cannot be evaluated at all — unmodelled, never a
    // fabricated all-clear.
    await expect(readReadyRecoveryWaits('/runs', READY, null, null, undefined, offHostRec))
      .resolves.toBeUndefined();
    await expect(readReadyRecoveryWaits('/runs', READY, null, null, null, offHostRec))
      .resolves.toBeUndefined();
  });

  it('marks a child whose parent holds a .reaping marker', async () => {
    const waits = await readReadyRecoveryWaits('/runs', READY, null,
      ['RQ-P.reaping', 'RQ-T-9.batched'], undefined, offHostRec);
    expect(waits).toEqual(new Set(['RQ-P-CR1']));
  });

  it('marks a child whose parent is in ACTIVE_LAUNCHES', async () => {
    const waits = await readReadyRecoveryWaits('/runs', READY, null, null,
      new Set(['RQ-P']), offHostRec);
    expect(waits).toEqual(new Set(['RQ-P-CR1']));
  });

  it('marks a child whose parent still holds a wt/<parent> dir on the dispatchd host', async () => {
    const waits = await readReadyRecoveryWaits('/runs', READY, null, null, undefined,
      onHost([`${WT}/RQ-P`], REC_FILE));
    expect(waits).toEqual(new Set(['RQ-P-CR1']));
  });

  it('leaves children whose parent matches no modelled leg clean', async () => {
    const waits = await readReadyRecoveryWaits('/runs', READY, null,
      ['RQ-T-9.reaping'], new Set(['RQ-T-9']), onHost([], REC_FILE));
    // RQ-P is inactive on every observable leg; RQ-Q-CR1's recovery is
    // done so it never reaches this gate; RQ-T-9 is no child.
    expect(waits).toEqual(new Set());
  });

  it('never marks a done recovery child, even while its parent is active', async () => {
    // dispatchd drops recoveries[parent]['done'] children before the
    // parent-active check — the replay records recovery_done for them in
    // the dead-supply fold, so the wait verdict must not also claim them.
    const waits = await readReadyRecoveryWaits('/runs', READY, null,
      ['RQ-Q.reaping'], new Set(['RQ-Q']), onHost([], REC_FILE));
    expect(waits).toEqual(new Set());
  });

  it('evaluates the observable legs when only some are available', async () => {
    // queue/run unlistable and no checkout root, but the ledger fold is
    // readable: the ACTIVE_LAUNCHES leg alone still decides.
    const waits = await readReadyRecoveryWaits('/runs', READY, null, null,
      new Set(['RQ-P']), offHostRec);
    expect(waits).toEqual(new Set(['RQ-P-CR1']));
    const none = await readReadyRecoveryWaits('/runs', READY, null, null,
      new Set(['RQ-T-9']), offHostRec);
    expect(none).toEqual(new Set());
  });

  it('ignores an empty-string parent like dispatchd\'s `parent and` guard', async () => {
    // A "" recoveries key would make WTROOT itself the wt probe target;
    // dispatchd's truthiness guard skips it, so the child must not wait.
    const waits = await readReadyRecoveryWaits('/runs', READY, null, null, undefined,
      onHost([WT], { '/runs/queue/claude-recoveries.json': JSON.stringify({
        '': { job: 'RQ-P-CR1', done: false },
      }) }));
    expect(waits).toEqual(new Set());
  });
});

describe('parentActive through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const waits = new Set(['RQ-P-CR1']);
  const rowFor = (recoveryWaits: ReadonlySet<string> | null = waits) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null, null, recoveryWaits).rows;

  it('populates parentActive from the waits set and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.parentActive).toBe(true);
    expect(rows[1]!.parentActive ?? null).toBeNull();
    expect(rows[2]!.parentActive ?? null).toBeNull();
  });

  it('emits parent_active instead of deferred_after_selection on every lane', () => {
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([PARENT_ACTIVE]);
    const devin = marketLaneView('devin', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'devin', devin)).toEqual([PARENT_ACTIVE]);
  });

  it('reports parent_active beside genuine market rejections', () => {
    const [row] = rowFor();
    // codex-local serves only fast/mid tiers: a work-tier claude-hinted row
    // is rejected there, and the deferral verdict still reports beside it.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain(PARENT_ACTIVE);
    expect(codes).toContain('tier_unavailable');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('runs after the recovery dead codes and before ACTIVE_LAUNCHES', () => {
    // dispatchd drops done children before the parent-active check, so a
    // row carrying both verdicts reads the dead code; and the deferral
    // precedes the ACTIVE_LAUNCHES check on the child itself.
    const [doneRow] = parseReadyMarketRows(READY, null, null, null, null, null,
      new Map([['RQ-P-CR1', 'recovery_done']]), null, null, null, null, waits).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(doneRow!, 'claude', view)).toEqual(['recovery_done']);
    const [claimed] = parseReadyMarketRows(READY, null, null, null, null, null, null,
      null, new Set(['RQ-P-CR1']), null, null, waits).rows;
    expect(derivedRowCodes(claimed!, 'claude', view)).toEqual([PARENT_ACTIVE]);
  });

  it('keeps repo_paused ahead of every later gate', () => {
    const [row] = parseReadyMarketRows(READY, null, null, null, null, null, null,
      null, null, null, new Set(['RQ-P-CR1']), waits).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['repo_paused']);
  });

  it('leaves rows unchanged when no wait evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.parentActive ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same parentActive field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null,
      null, null, null, null, null, waits);
    expect(row !== null && row !== 'invalid' ? row.parentActive : null).toBe(true);
  });
});

describe('parent_active through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the deferral instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A-CR1', 'claude') + '\n', {
      slots: '{}',
      recoveryWaits: new Set(['RQ-A-CR1']),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[PARENT_ACTIVE]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked[PARENT_ACTIVE]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
