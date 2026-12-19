import { afterEach, describe, expect, it, vi } from 'vitest';
import { LANE_BACKENDS, rankLanes, selfHeldSkips, type LaneResourceSnapshot } from '../src/core/fleet/lane-rank.js';
import { projectPoolBudgets, type BudgetPool } from '../src/core/fleet/pool-budget.js';
import { cmdRouter, ROUTER_RANK_USAGE } from '../src/cli/router.js';
import { readFile, stat } from 'node:fs/promises';
import { readPoolBudgets } from '../src/core/fleet/pool-budget-store.js';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn(), stat: vi.fn() }));
vi.mock('../src/core/fleet/pool-budget-store.js', () => ({ readPoolBudgets: vi.fn() }));
const now = '2026-10-30T12:00:00.000Z';
const soon = '2026-10-30T13:00:00.000Z';
const later = '2026-10-31T12:00:00.000Z';
const slots = { 'grok-build': 2, 'codex-personal': 1 };
function snapshot(resets: (string | null)[] = [later, soon]): LaneResourceSnapshot {
  const pools: BudgetPool[] = ['grok-build', 'codex-personal'];
  return { budgets: projectPoolBudgets(pools.map((pool, i) => ({ pool, bucket: 'weeklyPct', remaining: 50,
    resetAt: resets[i]!, timestamp: now, source: 'cli' })), new Date(now)),
  routes: Object.fromEntries(pools.map(pool => [pool, { backend: LANE_BACKENDS[pool], tier: 'frontier', reason: 'test' }])) };
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });
describe('lane ranking', () => {
  it('spends nearest reset first without mutating either input', () => {
    const input = snapshot(); const before = structuredClone(input);
    expect(rankLanes('frontier', input, Object.freeze(slots)).map(l => l.pool)).toEqual(['codex-personal', 'grok-build']);
    expect(input).toEqual(before);
  });
  it.each([[null, soon], [later, later], [null, null]])('orders unknown resets last and ties deterministically: %s / %s', (a, b) => {
    expect(rankLanes('frontier', snapshot([a, b]), slots)[0]?.pool).toBe('codex-personal');
  });
  it('skips a self-held lane and names it in selfHeldSkips', () => {
    const reason = 'lane codex-personal holds every launch (3 in 60 min)';
    const input = { ...snapshot(), selfHeld: { 'codex-personal': reason } };
    expect(rankLanes('frontier', input, slots).map(l => l.pool)).toEqual(['grok-build']);
    expect(selfHeldSkips(input.selfHeld)).toEqual([{ pool: 'codex-personal', reason }]);
  });
  it.each([0, -1, NaN, Infinity, 1.5, null, undefined])('excludes unavailable or invalid slots: %s', count => {
    expect(rankLanes('frontier', snapshot(), { 'grok-build': count })).toEqual([]);
  });
  it('prefers an eligible lane over one forecast to exhaust within an hour', () => {
    const input = snapshot();
    input.budgets.pools['codex-personal'].buckets.weeklyPct!.projectedExhaustion = '2026-10-30T12:30:00.000Z';
    const ranked = rankLanes('frontier', input, slots);
    expect(ranked.map(l => l.pool)).toEqual(['grok-build', 'codex-personal']);
    expect(ranked[1]).toMatchObject({ spillRecommended: true, projectedExhaustion: '2026-10-30T12:30:00.000Z' });
  });
  it.each([
    [2, 5, 2],
    [5, 2, 2],
    [2.5, 5, 2],
    [0.5, 5, null],
    [null, 5, null],
  ])('bounds local slots by measured capacity %s and dispatcher slots %s', (remaining, freeSlots, expected) => {
    const input: LaneResourceSnapshot = {
      budgets: projectPoolBudgets(remaining === null ? [] : [{
        pool: 'local-omlx', bucket: 'capacity', remaining, timestamp: now, resetAt: null, source: 'cli',
      }], new Date(now)),
      routes: { 'local-omlx': { backend: 'local-coder', tier: 'local', reason: 'test' } },
    };
    expect(rankLanes('local', input, { 'local-omlx': freeSlots }).map(l => l.availableSlots))
      .toEqual(expected === null ? [] : [expected]);
  });
  it('excludes a lane when any observed bucket is older than two hours', () => {
    const input = snapshot();
    const buckets = input.budgets.pools['codex-personal'].buckets;
    buckets.credits = { ...buckets.weeklyPct!, timestamp: '2026-10-30T10:00:00.000Z' };
    expect(rankLanes('frontier', input, slots).map(l => l.pool)).toEqual(['codex-personal', 'grok-build']);
    buckets.credits.timestamp = '2026-10-30T09:59:59.999Z';
    expect(rankLanes('frontier', input, slots).map(l => l.pool)).toEqual(['grok-build']);
  });
  it('honors a manual reading through its declared reset and ignores stale or post-reset forecasts', () => {
    const input = snapshot();
    const bucket = input.budgets.pools['codex-personal'].buckets.weeklyPct!;
    bucket.source = 'manual';
    bucket.timestamp = '2026-10-30T09:00:00.000Z';
    bucket.projectedExhaustion = '2026-10-30T12:30:00.000Z';
    expect(rankLanes('frontier', input, slots)[0]).toMatchObject({ pool: 'codex-personal', spillRecommended: false });
    bucket.resetAt = null;
    expect(rankLanes('frontier', input, slots).map(l => l.pool)).toEqual(['grok-build']);
    bucket.resetAt = soon;
    bucket.timestamp = now;
    bucket.projectedExhaustion = later;
    expect(rankLanes('frontier', input, slots)[0]).toMatchObject({ pool: 'codex-personal', spillRecommended: false });
  });
  it('excludes exhausted, held, unknown and reset-pending budgets', () => {
    for (const state of ['exhausted', 'held', 'unknown', 'reset-pending'] as const) {
      const input = snapshot(); const view = input.budgets.pools['grok-build'];
      if (state === 'held') view.mode = 'held';
      else if (state === 'exhausted') view.buckets.weeklyPct!.remaining = 0;
      else view.buckets.weeklyPct!.state = state;
      expect(rankLanes('frontier', input, { 'grok-build': 1 })).toEqual([]);
    }
  });
  it('refuses unknown routes, tier downgrades, fallback backends and unavailable sources', () => {
    const input = snapshot(); expect(rankLanes('mid', input, slots)).toEqual([]);
    input.routes = {}; expect(rankLanes('frontier', input, slots)).toEqual([]);
    input.routes['grok-build'] = { backend: 'builtin', tier: 'frontier', reason: 'fallback' };
    expect(rankLanes('frontier', input, slots)).toEqual([]);
    const unavailable = snapshot(); unavailable.budgets.sourceState = 'unavailable'; expect(rankLanes('frontier', unavailable, slots)).toEqual([]);
  });
  it.each([now, 'invalid'])('rejects expired or malformed reset evidence: %s', reset => {
    const input = snapshot(); input.budgets.pools['grok-build'].buckets.weeklyPct!.resetAt = reset;
    expect(rankLanes('frontier', input, { 'grok-build': 1 })).toEqual([]);
  });
  it('CLI consumes route decisions without invoking the router and emits ranked JSON', async () => {
    const input = snapshot();
    vi.mocked(stat).mockResolvedValue({ isFile: () => true, size: 100 } as Awaited<ReturnType<typeof stat>>);
    vi.mocked(readFile).mockResolvedValue(JSON.stringify(input.routes));
    vi.mocked(readPoolBudgets).mockResolvedValue(input.budgets);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdRouter(['rank', '--routes', 'routes.json', '--tier', 'frontier', '--slots', 'grok-build=2', '--slots', 'codex-personal=1', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0]![0])).lanes.map((l: { pool: string }) => l.pool)).toEqual(['codex-personal', 'grok-build']);
    expect(await cmdRouter(['rank', '--tier', 'frontier', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0])).lanes).toEqual([]);
  });
  it('CLI rejects invalid arguments before reading state and sanitizes failures', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [[], ['rank'], ['rank', '--tier', 'bad'], ['rank', '--tier', 'mid', '--slots', 'grok-build=-1']]) expect(await cmdRouter(args)).toBe(2);
    expect(readPoolBudgets).not.toHaveBeenCalled();
    vi.mocked(stat).mockResolvedValue({ isFile: () => true, size: 100 } as Awaited<ReturnType<typeof stat>>);
    for (const text of ['not JSON', 'null', '[]']) {
      vi.mocked(readFile).mockResolvedValue(text);
      expect(await cmdRouter(['rank', '--tier', 'mid', '--routes', 'routes.json'])).toBe(1);
    }
    vi.mocked(readPoolBudgets).mockRejectedValue(new Error('private detail'));
    expect(await cmdRouter(['rank', '--tier', 'mid', '--json'])).toBe(1);
    const failure = String(error.mock.calls.at(-1)?.[0]);
    expect(failure).toMatch(/^Router rank unavailable: /);
    expect(failure).toContain('Fix: pass --routes a JSON object file under 64 KB');
    expect(failure).not.toContain('private detail');
  });
  it('CLI answers --json usage failures with the typed command envelope', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // --json can sit after the flag that fails; rank is a read report, so its
    // envelope carries readOnly.
    for (const args of [
      ['rank', '--tier', 'bad', '--json'],
      ['rank', '--json', '--tier', 'mid', '--slots', 'grok-build=-1'],
      ['rank', '--json'],
    ]) {
      out.mockClear(); err.mockClear();
      expect(await cmdRouter(args), args.join(' ')).toBe(2);
      expect(JSON.parse(String(out.mock.calls[0]![0]))).toEqual({
        schemaVersion: 1, command: 'router rank', readOnly: true,
        error: { code: 'usage', message: ROUTER_RANK_USAGE, fix: 'Run: phm router --help' },
      });
      expect(err.mock.calls.at(-1)).toEqual([ROUTER_RANK_USAGE]);
    }
    expect(readPoolBudgets).not.toHaveBeenCalled();
    // An unknown first word is a dispatch refusal, not a rank report.
    out.mockClear(); err.mockClear();
    expect(await cmdRouter(['bogus', '--json'])).toBe(2);
    const envelope = JSON.parse(String(out.mock.calls[0]![0]));
    expect(envelope).toMatchObject({ schemaVersion: 1, command: 'router',
      error: { code: 'usage', fix: 'Run: phm router --help' } });
    expect(envelope.readOnly).toBeUndefined();
    expect(envelope.error.message).toContain("Unknown router command 'bogus'.");
    expect(envelope.error.message).toContain(ROUTER_RANK_USAGE);
    // Without --json the refusal stays prose on stderr with empty stdout.
    out.mockClear(); err.mockClear();
    expect(await cmdRouter(['rank', '--tier', 'bad'])).toBe(2);
    expect(out).not.toHaveBeenCalled();
    expect(err.mock.calls.at(-1)).toEqual([ROUTER_RANK_USAGE]);
  });
});
