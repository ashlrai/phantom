import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  baseJobIds, DRAIN_IN_FLIGHT, dispatchedJobIds, FIX_MAIN_IN_FLIGHT, readReadyTargetInflight,
} from '../src/core/fleet/ready-target-inflight.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
// RQ-FIX-MAIN-9 and RQ-DRAIN-phantom-777-abc1234 are the ready target rows;
// RQ-T-9 is an ordinary job the gate never touches.
const READY = 'RQ-FIX-MAIN-9\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-FIX-MAIN-9.md\n'
  + 'RQ-DRAIN-phantom-777-abc1234\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-DRAIN-phantom-777-abc1234.md\n'
  + 'RQ-T-9\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-9.md\n';
const ROOT = '/runs';
const LINE = (job: string) => join(ROOT, 'queue', 'run', `${job}.line`);
const RC = (job: string) => join(ROOT, 'queue', 'run', `${job}.rc`);
const PUBLISH = (job: string) => join(ROOT, `${job}.publish`);
const BASE = (job: string) => join(ROOT, `${job}.base`);

/** Injected filesystem: `files` answers readText, absent paths read null. */
const io = (files: Record<string, string> = {}) => ({
  readText: async (path: string) => files[path] ?? null,
});

describe('baseJobIds', () => {
  it('folds .base basenames like dispatchd\'s glob and ignores other entries', () => {
    const ids = baseJobIds(['RQ-A.base', 'RQ-B.base.meta', 'RQ-C.publish', 'x.base', '.base', 'notes.txt']);
    expect(ids).toEqual(new Set(['RQ-A', 'x']));
  });
});

describe('dispatchedJobIds', () => {
  it('folds .dispatched basenames like dispatchd\'s glob and ignores other entries', () => {
    const ids = dispatchedJobIds(['RQ-A.dispatched', 'RQ-B.rc', 'RQ-C.dispatched.bak', '.dispatched']);
    expect(ids).toEqual(new Set(['RQ-A']));
  });
});

describe('readReadyTargetInflight', () => {
  it('returns undefined without ready text', async () => {
    await expect(readReadyTargetInflight(ROOT, null, null, ['RQ-A.base'], [], { io: io() }))
      .resolves.toBeUndefined();
  });

  it('returns an empty map when no ready row is a fix-main or drain job', async () => {
    const ready = 'RQ-T-9\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-9.md\n';
    // No in-flight probing is owed — both listings may be absent.
    await expect(readReadyTargetInflight(ROOT, ready, null, null, null, { io: io() }))
      .resolves.toEqual(new Map());
  });

  it('returns undefined when target rows exist but neither listing is observable', async () => {
    await expect(readReadyTargetInflight(ROOT, READY, null, null, null, { io: io() }))
      .resolves.toBeUndefined();
  });

  it('marks a fix-main row while a same-repo fix-main job holds a .base record', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-FIX-MAIN-1.base', 'RQ-OTHER-2.base'], ['RQ-OTHER-2.dispatched'], {
        io: io({ [LINE('RQ-FIX-MAIN-1')]: 'RQ-FIX-MAIN-1\tphantom\tclaude\twork\t/p.md',
                 [LINE('RQ-OTHER-2')]: 'RQ-OTHER-2\tother\tdevin\tmid\t/p.md' }),
      });
    expect(waits).toEqual(new Map([['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT]]));
  });

  it('marks a drain row while a same-(repo, pr) drain job holds a .dispatched mark', async () => {
    // The in-flight sibling carries a different head sha — drain_target keys
    // on (repo, pr), so the ready row still waits.
    const waits = await readReadyTargetInflight(ROOT, READY, null, [],
      ['RQ-DRAIN-phantom-777-fedcba9.dispatched'], {
        io: io({ [LINE('RQ-DRAIN-phantom-777-fedcba9')]: 'RQ-DRAIN-phantom-777-fedcba9\tphantom\tdevin\tmid\t/p.md' }),
      });
    expect(waits).toEqual(new Map([['RQ-DRAIN-phantom-777-abc1234', DRAIN_IN_FLIGHT]]));
  });

  it('reads the in-flight repo from the .base record when .line is absent', async () => {
    // base() needs four whitespace fields; b[1] is the repo cell.
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-FIX-MAIN-1.base'], [], {
        io: io({ [BASE('RQ-FIX-MAIN-1')]: '2026-11-26T11:00:00 phantom /wt/RQ-FIX-MAIN-1 claude' }),
      });
    expect(waits).toEqual(new Map([['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT]]));
  });

  it('drops in-flight jobs carrying an .rc exit status or a RESULT publish line', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-FIX-MAIN-1.base', 'RQ-FIX-MAIN-2.base', 'RQ-FIX-MAIN-3.base'],
      ['RQ-DRAIN-phantom-777-fedcba9.dispatched'], {
        io: io({
          [LINE('RQ-FIX-MAIN-1')]: 'RQ-FIX-MAIN-1\tphantom\tclaude\twork\t/p.md',
          [RC('RQ-FIX-MAIN-1')]: '0',
          [LINE('RQ-FIX-MAIN-2')]: 'RQ-FIX-MAIN-2\tphantom\tclaude\twork\t/p.md',
          [PUBLISH('RQ-FIX-MAIN-2')]: 'noise\nRESULT PR https://github.com/x/y/pull/1\n',
          [LINE('RQ-FIX-MAIN-3')]: 'RQ-FIX-MAIN-3\tphantom\tclaude\twork\t/p.md',
          [RC('RQ-FIX-MAIN-3')]: 'garbage',
          [LINE('RQ-DRAIN-phantom-777-fedcba9')]: 'RQ-DRAIN-phantom-777-fedcba9\tphantom\tdevin\tmid\t/p.md',
          [PUBLISH('RQ-DRAIN-phantom-777-fedcba9')]: 'RESULT EMPTY nothing to do\n',
        }),
      });
    // RQ-FIX-MAIN-3 survives: 'garbage' is no valid _rc like dispatchd's
    // fullmatch; the drain sibling's RESULT EMPTY receipt drops it too.
    expect(waits).toEqual(new Map([['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT]]));
  });

  it('subtracts .reaping jobs like dispatchd\'s alive -= reaping', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-FIX-MAIN-1.base'], ['RQ-FIX-MAIN-1.reaping'], {
        io: io({ [LINE('RQ-FIX-MAIN-1')]: 'RQ-FIX-MAIN-1\tphantom\tclaude\twork\t/p.md' }),
      });
    expect(waits).toEqual(new Map());
  });

  it('ignores in-flight jobs that are not fix-main or drain shaped', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-OTHER-1.base', 'RQ-LAND-9.base'], [], {
        io: io({
          [LINE('RQ-OTHER-1')]: 'RQ-OTHER-1\tphantom\tdevin\twork\t/p.md',
          [LINE('RQ-LAND-9')]: 'RQ-LAND-9\tphantom\tdevin\twork\t/p.md',
        }),
      });
    expect(waits).toEqual(new Map());
  });

  it('does not match a fix-main sibling on a different repo or a drain on a different (repo, pr)', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null,
      ['RQ-FIX-MAIN-1.base', 'RQ-DRAIN-other-777-aaaaaaa.base',
        'RQ-DRAIN-phantom-778-bbbbbbb.base'], [], {
        io: io({
          [LINE('RQ-FIX-MAIN-1')]: 'RQ-FIX-MAIN-1\tother\tclaude\twork\t/p.md',
          [LINE('RQ-DRAIN-other-777-aaaaaaa')]: 'RQ-DRAIN-other-777-aaaaaaa\tother\tdevin\tmid\t/p.md',
          [LINE('RQ-DRAIN-phantom-778-bbbbbbb')]: 'RQ-DRAIN-phantom-778-bbbbbbb\tphantom\tdevin\tmid\t/p.md',
        }),
      });
    expect(waits).toEqual(new Map());
  });

  it('lets a -CR1 drain sibling hold the same (repo, pr) target', async () => {
    const waits = await readReadyTargetInflight(ROOT, READY, null, [],
      ['RQ-DRAIN-phantom-777-fedcba9-CR1.dispatched'], {
        io: io({ [LINE('RQ-DRAIN-phantom-777-fedcba9-CR1')]: 'RQ-DRAIN-phantom-777-fedcba9-CR1\tphantom\tdevin\tmid\t/p.md' }),
      });
    expect(waits).toEqual(new Map([['RQ-DRAIN-phantom-777-abc1234', DRAIN_IN_FLIGHT]]));
  });
});

describe('targetWaitCode through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const waits = new Map<string, string>([
    ['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT],
    ['RQ-DRAIN-phantom-777-abc1234', DRAIN_IN_FLIGHT],
  ]);
  // targetWaits is the eighteenth parseReadyMarketRows parameter.
  const rowFor = (targetWaits: ReadonlyMap<string, string> | null = waits) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, null,
      null, null, null, null, null, null, null, targetWaits).rows;

  it('populates targetWaitCode from the waits map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.targetWaitCode).toBe(FIX_MAIN_IN_FLIGHT);
    expect(rows[1]!.targetWaitCode).toBe(DRAIN_IN_FLIGHT);
    expect(rows[2]!.targetWaitCode ?? null).toBeNull();
  });

  it('emits the wait code instead of deferred_after_selection on every lane', () => {
    const [row] = rowFor().slice(0, 1);
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([FIX_MAIN_IN_FLIGHT]);
    const devin = marketLaneView('devin', 0, 2, false, ctx);
    expect(derivedRowCodes(rowFor()[1]!, 'devin', devin)).toEqual([DRAIN_IN_FLIGHT]);
  });

  it('keeps genuine market rejections beside the wait code', () => {
    const [row] = rowFor();
    // codex-local serves only fast/mid tiers: a work-tier claude-hinted row
    // is rejected there, and the deferral verdict still reports beside it.
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain(FIX_MAIN_IN_FLIGHT);
    expect(codes).toContain('tier_unavailable');
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('runs after the dead-supply codes and supersedes the empty-gate verdict', () => {
    // dispatchd drops RESULT/batched rows before the in-flight checks, so a
    // row carrying both verdicts reads the dead code; the in-flight defer
    // precedes the market and every post-choose gate.
    const [deadRow] = parseReadyMarketRows(READY, null, null, null, null, null,
      new Map([['RQ-FIX-MAIN-9', 'result_pr']]), null, null, null, null, null,
      null, null, null, null, null, waits).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(deadRow!, 'claude', view)).toEqual(['result_pr']);
    const [emptyRow] = parseReadyMarketRows(READY, null, null, null, null,
      new Map([['RQ-FIX-MAIN-9', 'skipped_empty']]), null, null, null, null,
      null, null, null, null, null, null, null, waits).rows;
    expect(derivedRowCodes(emptyRow!, 'claude', view)).toEqual([FIX_MAIN_IN_FLIGHT]);
  });

  it('leaves rows unchanged when no wait evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.targetWaitCode ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same targetWaitCode field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null,
      null, null, null, null, null, null, null, null, null, null, null, waits);
    expect(row !== null && row !== 'invalid' ? row.targetWaitCode : null).toBe(FIX_MAIN_IN_FLIGHT);
  });
});

describe('targetWaitCode through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the deferral instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES),
      row('RQ-FIX-MAIN-9', 'claude') + '\n', {
        slots: '{}',
        targetWaits: new Map([['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT]]),
        nowMs: NOW_MS,
      });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[FIX_MAIN_IN_FLIGHT]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked).toEqual({ [FIX_MAIN_IN_FLIGHT]: 1 });
    expect(personal.feedable).toBe(0);
  });

  it('records disk_guarded when a live disk mark precedes the wait verdict', () => {
    // dispatchd consults the disk reuse-only mark before the fix_main/drain
    // checks, so a guarded row records the observed disk gate — counted
    // once, never beside the masked wait code.
    const report = currentUnfed(statusWith(LANES),
      row('RQ-FIX-MAIN-9', 'claude') + '\n', {
        slots: '{}',
        targetWaits: new Map([['RQ-FIX-MAIN-9', FIX_MAIN_IN_FLIGHT]]),
        nowMs: NOW_MS,
      }, new Set(['RQ-FIX-MAIN-9']),
      { freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked).toEqual({ disk_guarded: 1 });
    expect(claude.feedable).toBe(0);
  });
});
