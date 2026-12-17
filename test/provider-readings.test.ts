/**
 * Provider rows merge the freshest verified reading from the app's existing
 * readers (Codex session logs, resource-live, claude-quota, capacity seat, Dot
 * comms). Hermetic: every reader is injected or pointed at a temp runs dir.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProviderResources, CLAUDE_DUET_WEEKLY_BUDGET_USD, freshestCandidate, readProviderResources } from '../src/core/resources/provider-resources.js';
import {
  DOT_LIVE_WINDOW_MS, readClaudeCapacityWindow, readClaudeQuotaWindow, readProviderReadings, type ProviderReadings, type WindowReading,
} from '../src/core/resources/provider-readings.js';
import { narrowProviderResourcesView, type ProviderResourceRow, type ProviderResourcesView } from '../src/core/resources/provider-resources-types.js';

const NOW = Date.parse('2026-12-15T21:00:00Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const MIN = 60_000;

const poolUsage = (pools: unknown[]) => ({ schema: 'pool-usage.v1', generated_at: iso(-2 * MIN), pools });
const codexUnknown = { id: 'codex', state: 'unknown', remaining_pct: null, reset_at: '2026-12-21T22:02:21Z', observed_at: iso(-14 * 60 * MIN), stale: true,
  lanes: { 'codex-personal': { running: 1 } }, reason: 'no verified reading' };
const claudeMax = (remaining: number, observedAt: string, stale = false) => ({ id: 'claude-max', state: 'live', remaining_pct: remaining,
  reset_at: '2026-12-18T23:00:00Z', observed_at: observedAt, stale, lanes: {}, source: 'claude-broker headers' });
const duet = { id: 'claude-duet', state: 'live', remaining_pct: 87.58, spent_usd: 62.08, limit_usd: 500, remaining_usd: 437.92, daily_used_usd: 20.91, daily_limit_usd: 75,
  reset_at: '2026-12-18T23:00:00Z', observed_at: iso(-30 * MIN), stale: false, lanes: {}, note: 'Claude Duet weekly credit.' };

function reading(over: Partial<WindowReading>): WindowReading {
  return { usedPercent: 40, resetsAt: '2026-12-21T22:02:21Z', observedAt: iso(-5 * MIN), staleAfter: iso(25 * MIN), source: 'Codex session logs (personal account)', window: 'weekly', ...over };
}
function rowOf(view: ProviderResourcesView, id: string): ProviderResourceRow | undefined {
  return view.providers.flatMap(group => group.rows).find(row => row.id === id);
}
const build = (pools: unknown[], readings: Partial<ProviderReadings>) =>
  buildProviderResources({ poolUsage: poolUsage(pools), poolsBalance: null, resourcePool: null, readings: { codex: [], claude: [], dot: null, ...readings } }, NOW);

describe('freshest verified reading per window row', () => {
  it('fills the Codex CLI row from a reader when pool-usage has no verified reading, with the 5-hour window in the note', () => {
    const view = build([codexUnknown], { codex: [reading({}), reading({ window: '5h', usedPercent: 12, resetsAt: iso(3 * 60 * MIN) })] });
    const row = rowOf(view, 'openai:codex-cli')!;
    expect(row).toMatchObject({ freshness: 'live', meter: { unit: 'percent', leftPercent: 60 }, observedAt: iso(-5 * MIN), staleAfter: iso(25 * MIN),
      resetsAt: '2026-12-21T22:02:21Z', source: 'Codex session logs (personal account)' });
    expect(row.note).toContain('1 running on this allowance.');
    expect(row.note).toContain('5-hour window: 88% left.');
    expect(narrowProviderResourcesView(view)).not.toBeNull();
  });

  it('still says awaiting when no source has a reading, and shows a reader row even with no pool-usage entry', () => {
    expect(rowOf(build([codexUnknown], {}), 'openai:codex-cli')).toMatchObject({ freshness: 'awaiting', meter: null });
    expect(rowOf(build([], { codex: [reading({})] }), 'openai:codex-cli')?.freshness).toBe('live');
  });

  it('a live reading beats a newer stale one; among live readings the newest wins', () => {
    const stale = reading({ usedPercent: 90, observedAt: iso(-1 * MIN), staleAfter: iso(-30 * 1000) });
    const older = reading({ usedPercent: 50, observedAt: iso(-20 * MIN), source: 'state/resource-live.json (verified reading)' });
    const newer = reading({ usedPercent: 30, observedAt: iso(-3 * MIN) });
    expect(rowOf(build([], { codex: [stale, older] }), 'openai:codex-cli')?.meter?.leftPercent).toBe(50);
    expect(rowOf(build([], { codex: [older, newer, stale] }), 'openai:codex-cli')?.meter?.leftPercent).toBe(70);
    // Only stale readings: the newest is shown, marked stale.
    expect(rowOf(build([], { codex: [stale] }), 'openai:codex-cli')).toMatchObject({ freshness: 'stale', meter: { leftPercent: 10 } });
    expect(freshestCandidate([], NOW)).toBeNull();
  });

  it('Claude Max keeps a fresher pool-usage reading and uses the reader only when it is fresher or pool-usage has none', () => {
    const fromReader = reading({ usedPercent: 30, observedAt: iso(-10 * MIN), source: 'metrics/claude-quota.json (Claude account usage)' });
    expect(rowOf(build([claudeMax(79, iso(-2 * MIN))], { claude: [fromReader] }), 'anthropic:claude-max')?.meter?.leftPercent).toBe(79);
    expect(rowOf(build([claudeMax(79, iso(-40 * MIN))], { claude: [fromReader] }), 'anthropic:claude-max')?.meter?.leftPercent).toBe(70);
    expect(rowOf(build([claudeMax(79, iso(-2 * MIN), true)], { claude: [fromReader] }), 'anthropic:claude-max')).toMatchObject({ freshness: 'live', meter: { leftPercent: 70 } });
  });
});

describe('Claude Duet budget', () => {
  it('shows Duet spend against its own weekly credit, independent of Claude Max', () => {
    const view = build([claudeMax(79, iso(-40 * MIN)), duet], { claude: [reading({ usedPercent: 25, observedAt: iso(-4 * MIN) })] });
    const max = rowOf(view, 'anthropic:claude-max')!, row = rowOf(view, 'anthropic:duet')!;
    expect(CLAUDE_DUET_WEEKLY_BUDGET_USD).toBe(500);
    expect(row).toMatchObject({ kind: 'meter', sharesWith: null, budget: { weeklyUsd: 500, spentUsd: 62.08 }, observedAt: iso(-30 * MIN), freshness: 'live' });
    expect(row.meter).toMatchObject({ unit: 'usd', remaining: 437.92, limit: 500 });
    expect(row.meter).not.toEqual(max.meter);
    expect(row.staleAfter).toBe(new Date(NOW - 30 * MIN + 90 * MIN).toISOString());
    expect(narrowProviderResourcesView(view)).not.toBeNull();
    expect(narrowProviderResourcesView({ ...view, providers: [{ ...view.providers[0]!, rows: [{ ...row, budget: { weeklyUsd: 'x' } }] }] })).toBeNull();
  });

  it('waits for a first reading rather than borrowing the Claude Max bar', () => {
    const view = build([claudeMax(79, iso(-40 * MIN)), { id: 'claude-duet', state: 'unknown', remaining_pct: null, stale: true, lanes: {}, observed_at: null }], {});
    expect(rowOf(view, 'anthropic:duet')).toMatchObject({ kind: 'meter', meter: null, freshness: 'awaiting', budget: { weeklyUsd: 500, spentUsd: null } });
  });

  it('has no live bar once the writer marks the reading stale', () => {
    const old = { ...duet, observed_at: iso(-120 * MIN), stale: true };
    expect(rowOf(build([claudeMax(79, iso(-40 * MIN)), old], {}), 'anthropic:duet')!.freshness).toBe('stale');
  });
});

describe('Dot status from its comms', () => {
  it('reads connected, verified and running on recent evidence, and stale once past the live window', () => {
    const recent = rowOf(build([], { dot: { lastInboundAt: iso(-4 * MIN), lastReplyAt: iso(-90 * MIN) } }), 'openai:dot')!;
    expect(recent).toMatchObject({ kind: 'status', meter: null, freshness: 'live', observedAt: iso(-4 * MIN),
      status: { connected: true, verified: true, running: true }, staleAfter: new Date(NOW - 4 * MIN + DOT_LIVE_WINDOW_MS).toISOString() });
    const old = rowOf(build([], { dot: { lastInboundAt: null, lastReplyAt: iso(-3 * 60 * MIN) } }), 'openai:dot')!;
    expect(old).toMatchObject({ freshness: 'stale', observedAt: iso(-3 * 60 * MIN), status: { running: false } });
  });

  it('falls back to the resource-pool liveness entry when there is no comms evidence', () => {
    const view = buildProviderResources({ poolUsage: poolUsage([]), poolsBalance: null,
      resourcePool: { entries: [{ entry: 'dot', login_state: { verified: null }, observed_at: null, stale: true }] }, readings: null }, NOW);
    expect(rowOf(view, 'openai:dot')).toMatchObject({ freshness: 'awaiting', note: 'No Dot status reading on this Mac yet.' });
  });
});

describe('readers', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const runs = () => { const dir = mkdtempSync(join(tmpdir(), 'provider-readings-')); dirs.push(dir); return dir; };

  it('reads claude-quota.json only when the reading is fresh', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'metrics'));
    const write = (value: unknown) => writeFileSync(join(dir, 'metrics', 'claude-quota.json'), JSON.stringify(value));
    write({ v: 1, observedAt: iso(-5 * MIN), reason: 'ok', fresh: true, windows: [{ id: 'seven_day', usedPct: 21, resetAt: '2026-12-18T23:00:00Z' }] });
    expect(await readClaudeQuotaWindow(dir, NOW)).toEqual([{ usedPercent: 21, resetsAt: '2026-12-18T23:00:00.000Z', observedAt: iso(-5 * MIN),
      staleAfter: iso(25 * MIN), source: 'metrics/claude-quota.json (Claude account usage)', window: 'weekly' }]);
    write({ v: 1, observedAt: iso(-1 * MIN), reason: 'probe-failed', fresh: false, windows: [] });
    expect(await readClaudeQuotaWindow(dir, NOW)).toEqual([]);
  });

  it('reads the persisted capacity seat without starting the collector', async () => {
    const seat = { seatId: 's1', engine: 'claude', observedAt: iso(-2 * MIN), staleAfter: iso(10 * MIN), signedOut: false,
      windows: [{ id: 'seven_day', usedPercent: 33, resetsAt: '2026-12-18T23:00:00Z', limitReached: false }] };
    const snapshot = (s: unknown) => () => ({ v: 1, publishedAt: iso(-2 * MIN), seats: [s] }) as never;
    expect(await readClaudeCapacityWindow(NOW, snapshot(seat))).toMatchObject([{ usedPercent: 33, observedAt: iso(-2 * MIN), staleAfter: iso(10 * MIN) }]);
    expect(await readClaudeCapacityWindow(NOW, snapshot({ ...seat, signedOut: true }))).toEqual([]);
  });

  it('a failing reader drops only its own candidates', async () => {
    const live = reading({});
    const out = await readProviderReadings(runs(), NOW, {
      codexSessions: async () => { throw new Error('unreadable'); },
      resourceLive: async () => ({ codex: [live], claude: [] }),
      claudeQuota: async () => [reading({ window: 'weekly', usedPercent: 10 })],
      claudeCapacity: async () => { throw new Error('nope'); },
      dot: async () => ({ lastInboundAt: iso(-1 * MIN), lastReplyAt: null }),
    });
    expect(out.codex).toEqual([live]);
    expect(out.claude).toHaveLength(1);
    expect(out.dot?.lastInboundAt).toBe(iso(-1 * MIN));
  });

  it('readProviderResources merges injected readings into the rows', async () => {
    const dir = runs();
    mkdirSync(join(dir, 'queue'));
    writeFileSync(join(dir, 'queue', 'pool-usage.json'), JSON.stringify(poolUsage([codexUnknown])));
    const view = await readProviderResources(dir, NOW, {}, async () => ({ codex: [reading({ usedPercent: 21 })], claude: [], dot: null }));
    expect(rowOf(view, 'openai:codex-cli')).toMatchObject({ freshness: 'live', meter: { leftPercent: 79 } });
    const failed = await readProviderResources(dir, NOW, {}, async () => { throw new Error('boom'); });
    expect(rowOf(failed, 'openai:codex-cli')?.freshness).toBe('awaiting');
  });
});
