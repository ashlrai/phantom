import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { dispatchFunnelBacklogItems, foldDispatchFunnel, DISPATCH_FUNNEL_RECURRING } from '../src/core/improve/dispatch-funnel-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-dispatch-funnel-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-30T12:00:00Z');
const iso = (hoursAgo: number): string => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();

/** A persisted DaemonTick-shaped row: only ts/proposalProduction/drain are consumed. */
const tick = (hoursAgo: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ts: iso(hoursAgo),
  itemsConsidered: 3,
  proposalsCreated: 0,
  spentUsd: 0,
  reason: 'ok',
  ...extra,
});

const production = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  selected: 3, claimed: 3, dispatched: 2, skipped: 1, errors: 0, proposalsCreated: 1,
  noProposalDispatches: 1, ...extra,
});
const reasons = (...entries: Array<[string, number]>): Array<{ reason: string; count: number }> =>
  entries.map(([reason, count]) => ({ reason, count }));
const drain = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  mode: 'diagnostic-reslices', available: 4, selected: 2, limit: 2, ...extra,
});

/** Write daemon.json under a scratch ASHLR root and return the rootDir option. */
const writeState = (rootName: string, state: unknown): string => {
  const root = path.join(home, rootName);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'daemon.json'), typeof state === 'string' ? state : `${JSON.stringify(state)}\n`);
  return root;
};

describe('daemon dispatch-funnel fold', () => {
  it('counts dispatch errors and groups reasons by class prefix', () => {
    const rows = [
      tick(9, { proposalProduction: production({ errors: 2, reasons: reasons(['task-error', 2], ['engine-failed: exit 1', 1], ['dispatched', 2]) }) }),
      tick(8, { proposalProduction: production({ reasons: reasons(['engine-failed: timeout', 1], ['local-fleet-daily-cap', 1], ['proposal-created', 1]) }) }),
      tick(7, { proposalProduction: production({ reasons: reasons(['engine-failed', 1]) }) }),
      tick(6, { proposalProduction: 'corrupt' }),   // off-contract summary: not evidence
      tick(5, {}),                                   // absent summary: the pass settled nothing, never zero-evidence
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    expect(fold.ticks).toBe(5);
    expect(fold.productionObserved).toBe(3);
    const byKind = new Map(fold.cells.map((c) => [`${c.kind}:${c.mode ?? ''}`, c]));
    expect(byKind.get('dispatch-errors:')).toMatchObject({ ticks: 1, total: 2, peak: 2 });
    // 'engine-failed: exit 1', 'engine-failed: timeout' and bare 'engine-failed' group under the class prefix.
    expect(byKind.get('reason:engine-failed')).toMatchObject({ ticks: 3, total: 3, peak: 1 });
    expect(byKind.get('reason:engine-failed')!.reasons).toEqual(['engine-failed: exit 1', 'engine-failed: timeout', 'engine-failed']);
    expect(byKind.get('reason:local-fleet-daily-cap')).toMatchObject({ ticks: 1, total: 1 });
    // Success vocabulary never emits: 'dispatched', 'proposal-created', 'task-error' (carried by the errors cell).
    expect(byKind.has('reason:dispatched')).toBe(false);
    expect(byKind.has('reason:proposal-created')).toBe(false);
    expect(byKind.has('reason:task-error')).toBe(false);
    expect(fold.cells).toHaveLength(3);
  });

  it('keeps the unexplained skip buckets and scrubs reason samples', () => {
    const token = `ghp_${'b'.repeat(36)}`;
    const rows = [
      tick(9, { proposalProduction: production({ reasons: reasons(['skipped', 1], [`queue-lease-lost with ${token}`, 1]) }) }),
      tick(8, { proposalProduction: production({ reasons: reasons(['skipped', 2]) }) }),
      tick(7, { proposalProduction: production({ reasons: reasons(['unknown', 1]) }) }),
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    const skipped = fold.cells.find((c) => c.mode === 'skipped')!;
    expect(skipped).toMatchObject({ kind: 'reason', ticks: 2, total: 3 });
    const lease = fold.cells.find((c) => c.mode === 'queue-lease-lost with [REDACTED]')!;
    expect(lease.reasons[0]).not.toContain(token);
    expect(lease.reasons[0]).toContain('[REDACTED]');
    expect(fold.cells.find((c) => c.mode === 'unknown')).toMatchObject({ ticks: 1, total: 1 });
  });

  it('folds drain stalled and capped flags per mode with available and limit context', () => {
    const rows = [
      tick(9, { drain: drain({ stalled: true, selected: 0, available: 5, limit: 2 }) }),
      tick(8, { drain: drain({ stalled: true, selected: 0, available: 3, limit: 2 }) }),
      tick(7, { drain: drain({ capped: true, available: 9, selected: 2, limit: 2 }) }),
      tick(6, { drain: drain() }), // clean drain: selected work under the cap
      tick(5, { drain: { mode: 'diagnostic-reslices', available: 4, selected: 0, fairnessDeferred: true } }), // fairness yield: no stalled flag
      tick(4, { drain: 'corrupt' }),
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    expect(fold.drainObserved).toBe(5);
    const stalled = fold.cells.find((c) => c.kind === 'drain-stalled')!;
    expect(stalled).toMatchObject({ mode: 'diagnostic-reslices', ticks: 2, total: 2, contextTotal: 8, context: 2 });
    const capped = fold.cells.find((c) => c.kind === 'drain-capped')!;
    expect(capped).toMatchObject({ mode: 'diagnostic-reslices', ticks: 1, total: 1, contextTotal: 9, context: 2 });
    expect(fold.cells).toHaveLength(2);
  });

  it('records both drain flags when a tick carries stalled and capped together', () => {
    const rows = [
      tick(9, { drain: drain({ stalled: true, capped: true, selected: 0, available: 4, limit: 0 }) }),
      tick(8, { drain: drain({ stalled: true, capped: true, selected: 0, available: 6, limit: 0 }) }),
      tick(7, { drain: drain({ stalled: true, capped: true, selected: 0, available: 2, limit: 0 }) }),
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    expect(fold.cells.find((c) => c.kind === 'drain-stalled')).toMatchObject({ ticks: 3 });
    expect(fold.cells.find((c) => c.kind === 'drain-capped')).toMatchObject({ ticks: 3 });
  });

  it('drops ticks outside the window, with bad timestamps, or stamped in the future', () => {
    const rows = [
      tick(24 * 8, { proposalProduction: production({ errors: 9 }) }),
      { ts: 'not-a-date', proposalProduction: production({ errors: 9 }) },
      { proposalProduction: production({ errors: 9 }) },
      tick(-2, { proposalProduction: production({ errors: 9 }) }),
      tick(10, { proposalProduction: production({ errors: 9 }) }),
      'garbage',
      null,
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    expect(fold.ticks).toBe(1);
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]).toMatchObject({ kind: 'dispatch-errors', ticks: 1, total: 9 });
    expect(fold.skippedTicks).toBe(6);
  });

  it('excludes dry-run simulation ticks before any tally', () => {
    const rows = [
      tick(9, { dryRun: true, proposalProduction: production({ errors: 4, reasons: reasons(['engine-failed', 4]) }) }),
      tick(8, { dryRun: true, drain: drain({ stalled: true, selected: 0, available: 5 }) }),
      tick(7, { proposalProduction: production({ errors: 1 }) }),
      tick(6, { dryRun: false, proposalProduction: production({ errors: 1 }) }), // explicit false is a live tick
    ];
    const fold = foldDispatchFunnel(rows, NOW);
    expect(fold.ticks).toBe(2);
    expect(fold.dryRunTicks).toBe(2);
    expect(fold.productionObserved).toBe(2);
    expect(fold.drainObserved).toBe(0);
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]).toMatchObject({ kind: 'dispatch-errors', ticks: 2, total: 2 });
  });
});

describe('dispatchFunnelBacklogItems', () => {
  it('turns a recurring dispatch-error streak into a valid priority-3 backlog item', async () => {
    const rows = Array.from({ length: DISPATCH_FUNNEL_RECURRING + 1 }, (_, i) =>
      tick(50 - i, { proposalProduction: production({ errors: 2, dispatched: 1, reasons: reasons(['task-error', 2]) }) }));
    const rootDir = writeState('.ashlr-a', { running: false, ticks: rows });
    const items = await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^dispatch-funnel-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'daemon-tick' });
    expect(item.title).toContain('erroring outside per-item handling');
    expect(item.prompt).toContain('errors');
    expect(item.prompt).toContain('daemon.json');
    expect(item.prompt).toContain('proposalProductionSummary');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('up to 2 in a single tick');
  });

  it('emits one item per recurring reason key and per drain flag', async () => {
    const rows = [
      ...Array.from({ length: 3 }, (_, i) => tick(60 - i, { proposalProduction: production({ reasons: reasons(['local-fleet-daily-cap', 1]) }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(50 - i, { proposalProduction: production({ reasons: reasons(['engine-failed: exit 1', 1], ['engine-failed: timeout', 1]) }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(40 - i, { drain: drain({ stalled: true, selected: 0, available: 4 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(30 - i, { drain: drain({ capped: true, available: 8 }) })),
    ];
    const rootDir = writeState('.ashlr-b', { ticks: rows });
    const items = await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(items).toHaveLength(4);
    const titles = items.map((i) => i.title);
    expect(titles.some((t) => t.includes("'local-fleet-daily-cap'"))).toBe(true);
    expect(titles.some((t) => t.includes("'engine-failed'"))).toBe(true);
    expect(titles.some((t) => t.includes('stalling'))).toBe(true);
    expect(titles.some((t) => t.includes('lane cap'))).toBe(true);
    const engine = items.find((i) => i.title.includes("'engine-failed'"))!;
    expect(engine.prompt).toContain('engine-failed: exit 1');
    expect(engine.prompt).toContain('engine-failed: timeout');
    expect(engine.prompt).toContain('up to 1 in a single tick');
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits nothing below the recurring bar or when only clean funnels record', async () => {
    const below = writeState('.ashlr-c', {
      ticks: [
        ...Array.from({ length: DISPATCH_FUNNEL_RECURRING - 1 }, (_, i) =>
          tick(50 - i, { proposalProduction: production({ errors: 5, reasons: reasons(['throttled', 3]) }) })),
        tick(10, { proposalProduction: production({ reasons: reasons(['dispatched', 4]) }), drain: drain() }),
      ],
    });
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir: below, now: NOW })).toEqual([]);
    const clean = writeState('.ashlr-d', {
      ticks: Array.from({ length: 10 }, (_, i) =>
        tick(50 - i, { proposalProduction: production({ reasons: reasons(['dispatched', 3], ['proposal-created', 1]) }) })),
    });
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir: clean, now: NOW })).toEqual([]);
  });

  it('emits nothing for stale history, a missing file, malformed JSON or a non-array ticks', async () => {
    const stale = writeState('.ashlr-e', {
      ticks: Array.from({ length: 5 }, (_, i) =>
        tick(24 * 9 - i, { proposalProduction: production({ errors: 9 }) })),
    });
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir: stale, now: NOW })).toEqual([]);
    expect(await dispatchFunnelBacklogItems({
      repo: 'ashlrai/phantom', rootDir: path.join(home, 'no-such-root'), now: NOW,
    })).toEqual([]);
    const malformed = writeState('.ashlr-f', '{not json');
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir: malformed, now: NOW })).toEqual([]);
    const noTicks = writeState('.ashlr-g', { running: true, ticks: 'corrupt' });
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir: noTicks, now: NOW })).toEqual([]);
  });

  it('emits nothing for another repository — the daemon is this install\'s machinery', async () => {
    const rows = Array.from({ length: DISPATCH_FUNNEL_RECURRING + 1 }, (_, i) =>
      tick(50 - i, { proposalProduction: production({ errors: 2 }) }));
    const rootDir = writeState('.ashlr-h', { ticks: rows });
    expect(await dispatchFunnelBacklogItems({ repo: 'ashlrai/other', rootDir, now: NOW })).toEqual([]);
    expect(await dispatchFunnelBacklogItems({ repo: 'phantom', rootDir, now: NOW })).not.toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...Array.from({ length: 4 }, (_, i) => tick(60 - i, { proposalProduction: production({ errors: 1 }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(55 - i, { proposalProduction: production({ reasons: reasons(['throttled', 1]) }) })),
      ...Array.from({ length: 3 }, (_, i) => tick(50 - i, { drain: drain({ stalled: true, selected: 0 }) })),
    ];
    const rootDir = writeState('.ashlr-i', { ticks: rows });
    const first = await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    const second = await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW });
    expect(first).toHaveLength(3);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const one = await dispatchFunnelBacklogItems({ repo: 'ashlrai/phantom', rootDir, now: NOW, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(first[0]!.id);
  });

  it('appends dispatch-funnel items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the fold at the real clock, so fixture ticks
    // stamp relative to it — the 7-day window is the fold's own.
    const recent = (hoursAgo: number): string => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    const rows = Array.from({ length: DISPATCH_FUNNEL_RECURRING + 1 }, (_, i) => ({
      ts: recent(50 - i),
      reason: 'ok',
      proposalProduction: {
        selected: 2, claimed: 2, dispatched: 1, skipped: 1, errors: 1, proposalsCreated: 0,
        noProposalDispatches: 1, reasons: [{ reason: 'task-error', count: 1 }],
      },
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
    const funnel = first.items.filter((i) => i.id.startsWith('dispatch-funnel-'));
    expect(funnel).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(funnel)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('dispatch-funnel-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('dispatch-funnel-'))).toHaveLength(1);
  });
});
