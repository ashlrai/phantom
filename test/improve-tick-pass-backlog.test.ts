import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { foldTickPass, tickPassBacklogItems, TICK_PASS_RECURRING } from '../src/core/improve/tick-pass-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-tick-pass-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-30T12:00:00Z');
const iso = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();

/** A persisted DaemonTick-shaped row: only ts/autoMerge/remoteHandoff/directionMode/directionReason are consumed. */
const tick = (hoursAgo: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ts: iso(hoursAgo),
  itemsConsidered: 3,
  proposalsCreated: 0,
  spentUsd: 0,
  reason: 'ok',
  ...extra,
});

const autoMerge = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  attempted: 4, judged: 2, merged: 1, ...extra,
});
const handoff = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  checked: 5, merged: 1, closed: 0, open: 3, unknown: 1, ...extra,
});

/** Write daemon.json under a scratch ASHLR root and return the rootDir option. */
const writeState = (rootName: string, state: unknown): string => {
  const root = path.join(home, rootName);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon.json'), typeof state === 'string' ? state : `${JSON.stringify(state)}\n`);
  return root;
};

describe('daemon tick pass fold', () => {
  it('counts each autoMerge counter family separately and ignores clean passes', () => {
    const rows = [
      tick(9, { autoMerge: autoMerge({ judgeCapped: 2, judgePerPass: 6, ttlRejected: 1 }) }),
      tick(8, { autoMerge: autoMerge({ verifyBeforeJudgeCapped: 3, verifyBeforeJudgePerPass: 4, invalidRejected: 2 }) }),
      tick(7, { autoMerge: autoMerge() }), // clean pass: no positive adverse counter
      tick(6, { autoMerge: 'corrupt' }),    // off-contract summary: not evidence
      tick(5, {}),                          // absent summary: clean or unrun, never zero-evidence
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.ticks).toBe(5);
    expect(fold.autoMergeObserved).toBe(3);
    const byKind = new Map(fold.cells.map((c) => [c.kind, c]));
    expect(byKind.get('judge-capped')).toMatchObject({ ticks: 1, total: 2, context: 6 });
    expect(byKind.get('verify-capped')).toMatchObject({ ticks: 1, total: 3, context: 4 });
    expect(byKind.get('ttl-rejected')).toMatchObject({ ticks: 1, total: 1 });
    expect(byKind.get('invalid-rejected')).toMatchObject({ ticks: 1, total: 2 });
    expect(fold.cells).toHaveLength(4);
  });

  it('counts remoteHandoff unknowns with the checked context summed across hit ticks', () => {
    const rows = [
      tick(9, { remoteHandoff: handoff({ checked: 5, unknown: 2 }) }),
      tick(8, { remoteHandoff: handoff({ checked: 7, unknown: 0 }) }), // clean: no cell
      tick(7, { remoteHandoff: handoff({ checked: 4, unknown: 1 }) }),
      tick(6, {}), // absent summary
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.handoffObserved).toBe(3);
    const cell = fold.cells.find((c) => c.kind === 'handoff-unknown')!;
    expect(cell).toMatchObject({ ticks: 2, total: 3, contextTotal: 9 });
  });

  it('cells degraded inbox reads on the handoff path and keeps stop-reason samples', () => {
    const degraded = (stopReasons: string[]) => ({
      checked: 0, merged: 0, closed: 0, open: 0, unknown: 0,
      sourceQuality: { sourceState: 'degraded', complete: false, stopReasons },
    });
    const rows = [
      tick(9, { remoteHandoff: degraded(['io-error']) }),
      tick(8, { remoteHandoff: degraded(['io-error', 'invalid-file']) }),
      tick(7, { remoteHandoff: degraded(['file-limit']) }),
      // A healthy verdict with all-zero counters is a clean read, not a cell.
      tick(6, { remoteHandoff: { checked: 0, merged: 0, closed: 0, open: 0, unknown: 0, sourceQuality: { sourceState: 'healthy', complete: true, stopReasons: [] } } }),
      tick(5, { remoteHandoff: { checked: 0, merged: 0, closed: 0, open: 0, unknown: 0 } }),
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.handoffObserved).toBe(5);
    const cell = fold.cells.find((c) => c.kind === 'handoff-degraded')!;
    expect(cell).toMatchObject({ ticks: 3, total: 3 });
    expect(cell.reasons).toEqual(['io-error', 'io-error, invalid-file', 'file-limit']);
    expect(fold.cells.filter((c) => c.kind === 'handoff-degraded')).toHaveLength(1);
  });

  it('cells per-check autoMerge skip holds, skipping names a scalar cell already owns', () => {
    const rows = [
      tick(9, {
        autoMerge: autoMerge({
          attempted: 0, judged: 0, merged: 0,
          skippedChecks: [
            { check: 'red-team', count: 2, reason: 'red-team check failed closed: boom' },
            { check: 'verify-before-judge-cap', count: 4 },   // owned by verify-capped
            { check: 'ephemeral-regression-goal', count: 3 }, // owned by invalid-rejected
            { check: 'readiness-preflight', count: 1 },
            { check: '', count: 9 },                          // malformed: ignored
            { check: 'spec-contract', count: 0 },              // zero count: ignored
            'garbage',
          ],
          verifyBeforeJudgeCapped: 4,
          invalidRejected: 3,
        }),
      }),
      tick(8, {
        autoMerge: autoMerge({
          attempted: 0, judged: 0, merged: 0,
          skippedChecks: [{ check: 'red-team', count: 1, reason: 'red-team check failed closed: boom' }],
        }),
      }),
      tick(7, {
        autoMerge: autoMerge({
          attempted: 0, judged: 0, merged: 0,
          skippedChecks: [{ check: 'decision-source', count: 2, reason: 'decisions ledger source is degraded or incomplete' }],
        }),
      }),
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.autoMergeObserved).toBe(3);
    const gateCells = fold.cells.filter((c) => c.kind === 'gate-skip');
    expect(gateCells.map((c) => c.mode).sort()).toEqual(['decision-source', 'readiness-preflight', 'red-team']);
    const redTeam = gateCells.find((c) => c.mode === 'red-team')!;
    expect(redTeam).toMatchObject({ ticks: 2, total: 3 });
    expect(redTeam.reasons).toEqual(['red-team check failed closed: boom']);
    // The excluded names produced no gate-skip cells — their scalar cells own that evidence.
    expect(fold.cells.filter((c) => c.kind === 'gate-skip' && (c.mode ?? '').endsWith('-cap'))).toHaveLength(0);
    expect(fold.cells.filter((c) => c.mode === 'ephemeral-regression-goal')).toHaveLength(0);
    // The scalar cells for the same ticks still fire from the counters.
    expect(fold.cells.find((c) => c.kind === 'verify-capped')).toMatchObject({ ticks: 1, total: 4 });
    expect(fold.cells.find((c) => c.kind === 'invalid-rejected')).toMatchObject({ ticks: 1, total: 3 });
  });

  it('groups restricted direction modes separately and keeps reason samples', () => {
    const rows = [
      tick(9, { directionMode: 'pause', directionReason: 'daemon daily budget is exhausted' }),
      tick(8, { directionMode: 'pause', directionReason: 'daemon daily budget is exhausted' }),
      tick(7, { directionMode: 'verify-only', directionReason: '3 pending proposal(s) need verification or review' }),
      tick(6, { directionMode: 'local-only', directionReason: 'cloud/frontier resources are constrained or unknown while local capacity is available' }),
      tick(5, { directionMode: 'backlog-build', directionReason: '4 backlog item(s) are available and no hard stop is active' }),
      tick(4, { directionMode: 'auto-merge-ready', directionReason: '2 recent outcome record(s) have verified allowed evidence' }),
      tick(3, { directionReason: 'no mode recorded' }), // reason without a restricted mode: not a cell
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.directionObserved).toBe(4);
    const modes = fold.cells.filter((c) => c.kind === 'direction').map((c) => c.mode);
    expect(modes.sort()).toEqual(['local-only', 'pause', 'verify-only']);
    const pause = fold.cells.find((c) => c.mode === 'pause')!;
    expect(pause.ticks).toBe(2);
    expect(pause.reasons).toEqual(['daemon daily budget is exhausted']);
  });

  it('drops ticks outside the window, with bad timestamps, or stamped in the future', () => {
    const rows = [
      tick(24 * 8, { autoMerge: autoMerge({ judgeCapped: 9 }) }),
      { ts: 'not-a-date', autoMerge: autoMerge({ judgeCapped: 9 }) },
      { autoMerge: autoMerge({ judgeCapped: 9 }) },
      tick(-2, { autoMerge: autoMerge({ judgeCapped: 9 }) }),
      tick(10, { autoMerge: autoMerge({ judgeCapped: 9 }) }),
      'garbage',
      null,
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.ticks).toBe(1);
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]).toMatchObject({ kind: 'judge-capped', ticks: 1, total: 9 });
    expect(fold.skippedTicks).toBe(6);
  });

  it('excludes dry-run simulation ticks before any tally', () => {
    const rows = [
      tick(9, { dryRun: true, autoMerge: autoMerge({ judgeCapped: 5, ttlRejected: 2 }) }),
      tick(8, { dryRun: true, directionMode: 'pause', directionReason: 'simulated hold' }),
      tick(7, { autoMerge: autoMerge({ judgeCapped: 1 }) }),
      tick(6, { dryRun: false, autoMerge: autoMerge({ judgeCapped: 1 }) }), // explicit false is a live tick
    ];
    const fold = foldTickPass(rows, NOW);
    expect(fold.ticks).toBe(2);
    expect(fold.dryRunTicks).toBe(2);
    expect(fold.autoMergeObserved).toBe(2);
    expect(fold.directionObserved).toBe(0);
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]).toMatchObject({ kind: 'judge-capped', ticks: 2, total: 2 });
  });
});

describe('tickPassBacklogItems', () => {
  it('turns a recurring judge-cap saturation into a valid priority-3 backlog item', async () => {
    const rows = Array.from({ length: TICK_PASS_RECURRING + 1 }, (_, i) =>
      tick(50 - i, { autoMerge: autoMerge({ judgeCapped: 2, judgePerPass: 6, merged: 1 }) }));
    const rootDir = writeState('.ashlr-a', { running: false, ticks: rows });
    const items = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^tick-pass-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'daemon-tick' });
    expect(item.title).toContain('judge-per-pass cap');
    expect(item.prompt).toContain('judgeCapped');
    expect(item.prompt).toContain('daemon.json');
    expect(item.prompt).toContain('phm daemon status');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('per-pass budget of 6');
  });

  it('emits one item per recurring cell kind and per restricted direction mode', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => tick(60 - i, { autoMerge: autoMerge({ judgeCapped: 1, judgePerPass: 6 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(50 - i, { autoMerge: autoMerge({ ttlRejected: 2 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(40 - i, { remoteHandoff: handoff({ checked: 4, unknown: 1 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(30 - i, { directionMode: 'pause', directionReason: 'guard health has 2 blocking issue(s)' })),
      ...Array.from({ length: 3 }, (_, i) => tick(20 - i, { directionMode: 'local-only', directionReason: 'daemon spend is near its configured daily cap' })),
    ];
    const rootDir = writeState('.ashlr-b', { ticks: rows });
    const items = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(5);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes('judge-per-pass cap'))).toBe(true);
    expect(titles.some((t) => t.includes('TTL-rejecting'))).toBe(true);
    expect(titles.some((t) => t.includes('reading unknown'))).toBe(true);
    expect(titles.some((t) => t.includes("'pause'"))).toBe(true);
    expect(titles.some((t) => t.includes("'local-only'"))).toBe(true);
    const direction = items.find((i) => i.title.includes("'pause'"))!;
    expect(direction.prompt).toContain('guard health has 2 blocking issue(s)');
    expect(direction.prompt).toContain('resource strategy');
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits items for recurring per-check gate holds and degraded inbox reads', async () => {
    const degraded = {
      checked: 0, merged: 0, closed: 0, open: 0, unknown: 0,
      sourceQuality: { sourceState: 'degraded', complete: false, stopReasons: ['io-error'] },
    };
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => tick(60 - i, {
        autoMerge: autoMerge({
          attempted: 0, judged: 0, merged: 0,
          skippedChecks: [{ check: 'red-team', count: 2, reason: 'red-team check failed closed: timeout' }],
        }),
      })),
      ...Array.from({ length: 3 }, (_, i) => tick(50 - i, { remoteHandoff: degraded })),
      ...Array.from({ length: 3 }, (_, i) => tick(40 - i, {
        autoMerge: autoMerge({
          attempted: 0, judged: 0, merged: 0,
          skippedChecks: [{ check: 'verify-before-judge-cap', count: 5 }],
          verifyBeforeJudgeCapped: 5,
        }),
      })),
    ];
    const rootDir = writeState('.ashlr-k', { ticks: rows });
    const items = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    // gate-skip(red-team) + handoff-degraded + verify-capped — the
    // '*-cap' skip name folds into the scalar verify-capped cell, never
    // a second gate-skip item for the same evidence.
    expect(items).toHaveLength(3);
    const gate = items.find((i) => i.title.includes("'red-team'"))!;
    expect(gate).toBeDefined();
    expect(validBacklogItem(gate)).not.toBeNull();
    expect(gate.prompt).toContain('red-team check failed closed: timeout');
    expect(gate.prompt).toContain('skippedChecks');
    const degradedItem = items.find((i) => i.title.includes('degraded inbox'))!;
    expect(degradedItem).toBeDefined();
    expect(degradedItem.prompt).toContain('io-error');
    expect(degradedItem.prompt).toContain('sourceQuality');
    // The '*-cap' skip name produced no gate-skip item — the scalar
    // verify-capped cell owns that evidence (its title names the cap).
    expect(items.some((i) => i.title.includes("at 'verify-before-judge-cap'"))).toBe(false);
    expect(items.some((i) => i.title.includes('verify-before-judge cap'))).toBe(true);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits nothing below the recurring bar or when only clean passes record', async () => {
    const below = writeState('.ashlr-c', {
      ticks: [
        ...Array.from({ length: TICK_PASS_RECURRING - 1 }, (_, i) => tick(50 - i, { autoMerge: autoMerge({ judgeCapped: 5 }) })),
        tick(10, { autoMerge: autoMerge(), remoteHandoff: handoff({ unknown: 0 }), directionMode: 'backlog-build' }),
      ],
    });
    expect(await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir: below, now: NOW })).toEqual([]);
    const clean = writeState('.ashlr-d', {
      ticks: Array.from({ length: 10 }, (_, i) => tick(50 - i, { autoMerge: autoMerge(), directionMode: 'backlog-build' })),
    });
    expect(await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir: clean, now: NOW })).toEqual([]);
  });

  it('emits nothing for stale history, a missing file, malformed JSON or a non-array ticks', async () => {
    const stale = writeState('.ashlr-e', {
      ticks: Array.from({ length: 5 }, (_, i) => tick(24 * 9 - i, { autoMerge: autoMerge({ judgeCapped: 9 }) })),
    });
    expect(await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir: stale, now: NOW })).toEqual([]);
    expect(await tickPassBacklogItems({
      repo: 'ashlrai/phantom', rootDir: path.join(home, 'no-such-root'), now: NOW,
    })).toEqual([]);
    const malformed = writeState('.ashlr-f', '{not json');
    expect(await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir: malformed, now: NOW })).toEqual([]);
    const noTicks = writeState('.ashlr-g', { running: true, ticks: 'corrupt' });
    expect(await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir: noTicks, now: NOW })).toEqual([]);
  });

  it('emits nothing for another repository — the daemon is this install\'s machinery', async () => {
    const rows = Array.from({ length: TICK_PASS_RECURRING + 1 }, (_, i) =>
      tick(50 - i, { autoMerge: autoMerge({ judgeCapped: 2, judgePerPass: 6 }) }));
    const rootDir = writeState('.ashlr-h', { ticks: rows });
    expect(await tickPassBacklogItems({ repo: 'ashlrai/other', rootDir, now: NOW })).toEqual([]);
    expect(await tickPassBacklogItems({ repo: 'phantom', rootDir, now: NOW })).not.toEqual([]);
  });

  it('scrubs secret-shaped text out of recorded direction reasons before it reaches a prompt', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const rows = Array.from({ length: 3 }, (_, i) =>
      tick(50 - i, { directionMode: 'pause', directionReason: `strategy failed with ${token}` }));
    const rootDir = writeState('.ashlr-i', { ticks: rows });
    const items = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => tick(60 - i, { autoMerge: autoMerge({ judgeCapped: 1, judgePerPass: 6 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(55 - i, { autoMerge: autoMerge({ ttlRejected: 1 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(50 - i, { directionMode: 'verify-only', directionReason: '2 recent outcome record(s) failed verification' })),
    ];
    const rootDir = writeState('.ashlr-j', { ticks: rows });
    const first = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    const second = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(first).toHaveLength(3);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const one = await tickPassBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(first[0]!.id);
  });

  it('appends tick-pass items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the fold at the real clock, so fixture ticks
    // stamp relative to it — the 7-day window is the fold's own.
    const recent = (hoursAgo: number): string => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const rows = Array.from({ length: TICK_PASS_RECURRING + 1 }, (_, i) => ({
      ts: recent(50 - i),
      reason: 'ok',
      autoMerge: { attempted: 4, judged: 2, judgeCapped: 1, judgePerPass: 6, merged: 1 },
    }));
    const root = path.join(home, '.ashlr');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'daemon.json'), `${JSON.stringify({ running: true, ticks: rows })}\n`);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const pass = first.items.filter((i) => i.id.startsWith('tick-pass-'));
    expect(pass).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(pass)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('tick-pass-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('tick-pass-'))).toHaveLength(1);
  });
});
