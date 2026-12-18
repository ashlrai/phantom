/**
 * Provider rows carry a measured pace only from the resource-live history's
 * own burn, in the row's own reset window and while that burn is current;
 * Claude Duet carries its 24-hour cap beside a current spend reading.
 * Hermetic: history points are built in memory, nothing reads HOME.
 */
import { describe, expect, it } from 'vitest';
import { buildProviderResources, paceFor } from '../src/core/resources/provider-resources.js';
import { BURN_FRESH_MS, burnFromHistory, type BurnReading } from '../src/core/resources/provider-readings.js';
import { narrowProviderResourcesView, type ProviderResourceRow } from '../src/core/resources/provider-resources-types.js';
import { summarizeHistory } from '../src/core/usage/resource-live/history.js';
import type { ResourceHistoryPoint } from '../src/core/usage/resource-live/types.js';

const NOW = Date.parse('2026-12-15T21:00:00Z');
const MIN = 60_000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const RESET = '2026-12-18T23:00:00.000Z';

function point(offsetMin: number, used: number, over: Partial<ResourceHistoryPoint> = {}): ResourceHistoryPoint {
  return { observed_at: iso(offsetMin * MIN), used, left: 100 - used, limit: 100, unit: 'percent', reset_at: RESET, source: 'test',
    source_tier: null, confidence: 'verified', ...over } as ResourceHistoryPoint;
}

const burn = (over: Partial<BurnReading> = {}): BurnReading => ({
  allowance: 'claude-weekly', pctPerHour: 2, resetsAt: RESET, from: iso(-60 * MIN), to: iso(-5 * MIN), ...over,
});

const usage = (pools: unknown[]) => ({ schema: 'pool-usage.v1', generated_at: iso(-2 * MIN), pools });
const claudeMax = { id: 'claude-max', state: 'live', remaining_pct: 79, reset_at: '2026-12-18T23:00:00Z', observed_at: iso(-4 * MIN), stale: false, lanes: {} };

function rowOf(view: ReturnType<typeof buildProviderResources>, id: string): ProviderResourceRow {
  const row = view.providers.flatMap(group => group.rows).find(candidate => candidate.id === id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
}

describe('measured burn from the resource-live history', () => {
  it('keeps the history burn as percent of the limit per hour', () => {
    const points = [point(-60, 10), point(-40, 12), point(-20, 14), point(-5, 15.5)];
    const out = burnFromHistory({ 'claude-weekly': points }, NOW, summarizeHistory);
    expect(out['claude-weekly']).toMatchObject({ allowance: 'claude-weekly', resetsAt: RESET, from: iso(-60 * MIN), to: iso(-5 * MIN) });
    expect(out['claude-weekly']!.pctPerHour).toBeCloseTo(5.5 / (55 / 60), 6);
  });

  it('scales a non-percent unit by its own limit (Devin ACUs)', () => {
    const acu = (m: number, used: number) => point(m, used, { limit: 250, left: 250 - used, unit: 'acu' as ResourceHistoryPoint['unit'] });
    const out = burnFromHistory({ devin: [acu(-60, 50), acu(-30, 55), acu(0, 60)] }, NOW, summarizeHistory);
    expect(out['devin']!.pctPerHour).toBeCloseTo(10 / 250 * 100, 6);
  });

  it('measures nothing from under fifteen minutes, a decrease, a gap or an old window', () => {
    expect(burnFromHistory({ 'claude-weekly': [point(-10, 10), point(-1, 11)] }, NOW, summarizeHistory)).toEqual({});
    // Only the readings after the last decrease or 30-minute gap count, and those span under 15 minutes.
    expect(burnFromHistory({ 'claude-weekly': [point(-60, 20), point(-40, 10), point(-35, 11)] }, NOW, summarizeHistory)['claude-weekly']).toBeUndefined();
    // The newest reading is over an hour old: that burn describes another moment.
    expect(burnFromHistory({ 'claude-weekly': [point(-180, 10), point(-120, 14), point(-90, 16)] }, NOW, summarizeHistory)).toEqual({});
    expect(burnFromHistory({ 'claude-weekly': [point(-60, 10, { limit: 0 }), point(-5, 12, { limit: 0 })] }, NOW, summarizeHistory)).toEqual({});
  });

  it('reads only the allowances a provider row can show', () => {
    const points = [point(-40, 10), point(-20, 11), point(-5, 12)];
    expect(Object.keys(burnFromHistory({ 'claude-fable': points, 'codex-personal': points }, NOW, summarizeHistory))).toEqual(['codex-personal']);
  });
});

describe('pace on provider rows', () => {
  it('attaches the burn to the row whose reset window it was measured in', () => {
    const view = buildProviderResources({ poolUsage: usage([claudeMax]), poolsBalance: null, resourcePool: null,
      readings: { codex: [], claude: [], dot: null, burn: { 'claude-weekly': burn() } } }, NOW);
    expect(rowOf(view, 'anthropic:claude-max').pace).toEqual({ pctPerHour: 2, measuredFrom: iso(-60 * MIN), measuredTo: iso(-5 * MIN),
      staleAfter: new Date(NOW - 5 * MIN + BURN_FRESH_MS).toISOString() });
    expect(narrowProviderResourcesView(JSON.parse(JSON.stringify(view)))).not.toBeNull();
  });

  it('allows a few minutes of reset jitter and no more', () => {
    const row = rowOf(buildProviderResources({ poolUsage: usage([claudeMax]), poolsBalance: null, resourcePool: null }, NOW), 'anthropic:claude-max');
    expect(paceFor(row, { 'claude-weekly': burn({ resetsAt: '2026-12-18T23:04:00.000Z' }) }, NOW)).not.toBeNull();
    expect(paceFor(row, { 'claude-weekly': burn({ resetsAt: '2026-12-18T23:06:00.000Z' }) }, NOW)).toBeNull();
    expect(paceFor(row, { 'claude-weekly': burn({ resetsAt: '2026-12-11T23:00:00.000Z' }) }, NOW)).toBeNull();
    expect(paceFor(row, { 'claude-weekly': burn({ resetsAt: null }) }, NOW)).toBeNull();
  });

  it('drops a burn that is over an hour old, a row with no bar, and an unmapped row', () => {
    const row = rowOf(buildProviderResources({ poolUsage: usage([claudeMax]), poolsBalance: null, resourcePool: null }, NOW), 'anthropic:claude-max');
    expect(paceFor(row, { 'claude-weekly': burn({ to: iso(-61 * MIN) }) }, NOW)).toBeNull();
    expect(paceFor({ ...row, meter: null }, { 'claude-weekly': burn() }, NOW)).toBeNull();
    expect(paceFor({ ...row, id: 'google:ultra' }, { 'claude-weekly': burn() }, NOW)).toBeNull();
    expect(paceFor(row, undefined, NOW)).toBeNull();
  });

  it('leaves the row without a pace field when nothing was measured', () => {
    const view = buildProviderResources({ poolUsage: usage([claudeMax]), poolsBalance: null, resourcePool: null }, NOW);
    expect('pace' in rowOf(view, 'anthropic:claude-max')).toBe(false);
  });
});

describe('Claude Duet 24-hour cap', () => {
  const duet = { id: 'claude-duet', state: 'live', spent_usd: 62.08, limit_usd: 500, remaining_usd: 437.92, daily_used_usd: 75, daily_limit_usd: 75,
    daily_reset_at: iso(3 * 60 * MIN), reset_at: '2026-12-18T23:00:00Z', observed_at: iso(-30 * MIN), stale: false, lanes: {} };

  it('carries the cap and its reset beside a current spend reading', () => {
    const row = rowOf(buildProviderResources({ poolUsage: usage([duet]), poolsBalance: null, resourcePool: null }, NOW), 'anthropic:duet');
    expect(row.cap).toEqual({ label: '24-hour cap', usedUsd: 75, limitUsd: 75, resetsAt: new Date(NOW + 3 * 60 * MIN).toISOString() });
  });

  it('drops a past cap reset and carries no cap without a spend reading', () => {
    const past = rowOf(buildProviderResources({ poolUsage: usage([{ ...duet, daily_reset_at: iso(-MIN) }]), poolsBalance: null, resourcePool: null }, NOW), 'anthropic:duet');
    expect(past.cap?.resetsAt).toBeNull();
    const unread = rowOf(buildProviderResources({ poolUsage: usage([{ ...duet, spent_usd: null }]), poolsBalance: null, resourcePool: null }, NOW), 'anthropic:duet');
    expect(unread.cap).toBeNull();
  });

  it('rejects a malformed pace or cap rather than showing it', () => {
    const view = buildProviderResources({ poolUsage: usage([duet]), poolsBalance: null, resourcePool: null }, NOW);
    const raw = JSON.parse(JSON.stringify(view)) as { providers: Array<{ rows: Array<Record<string, unknown>> }> };
    raw.providers[0]!.rows[0]!['cap'] = { label: '24-hour cap', usedUsd: -1, limitUsd: 75, resetsAt: null };
    expect(narrowProviderResourcesView(raw)).toBeNull();
    raw.providers[0]!.rows[0]!['cap'] = null;
    raw.providers[0]!.rows[0]!['pace'] = { pctPerHour: Number.NaN, measuredFrom: iso(0), measuredTo: iso(0), staleAfter: iso(0) };
    expect(narrowProviderResourcesView(raw)).toBeNull();
  });
});
