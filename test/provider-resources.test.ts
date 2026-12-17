import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildProviderResources, freshnessAt, maxReadingAgeS, poolFreshS, providerResourcePaths, readProviderResources,
} from '../src/core/resources/provider-resources.js';
import { narrowProviderResourcesView, type ProviderResourceRow } from '../src/core/resources/provider-resources-types.js';

const NOW = Date.parse('2026-12-15T20:30:00Z');

function poolUsage(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'pool-usage.v1',
    generated_at: '2026-12-15T15:28:00-05:00',
    generated_by: 'pool_usage.py (180 s)',
    lane_health: { 'openai-api': { healthy: true, reason: null, recent_jobs: 24 } },
    pools: [
      { id: 'claude-max', state: 'live', remaining_pct: 79, reset_at: '2026-12-18T23:00:00Z', observed_at: '2026-12-15T14:30:22-05:00', stale: false,
        lanes: { claude: { running: 6 } }, source: 'claude-broker headers' },
      { id: 'claude-duet', state: 'live', remaining_pct: 76, spent_usd: 120, limit_usd: 500, remaining_usd: 380, daily_used_usd: 20.91, daily_limit_usd: 75, reset_at: '2026-12-18T23:00:00Z',
        observed_at: '2026-12-15T14:30:22-05:00', stale: false, lanes: {}, note: 'Claude Duet weekly credit.' },
      { id: 'codex', state: 'unknown', remaining_pct: null, reset_at: '2026-12-21T22:02:21+00:00', observed_at: '2026-12-15T00:07:11-05:00', stale: true,
        lanes: { 'codex-personal': { running: 0 } }, reason: 'no verified reading' },
      { id: 'devin', state: 'stale', remaining_pct: 99, reset_at: '2026-12-20T08:00:00Z', observed_at: '2026-12-15T10:38:40Z', stale: true, plan: 'Max', lanes: {} },
      { id: 'glm-lite', state: 'unknown', remaining_pct: null, observed_at: '2026-12-14T14:15:16-05:00', stale: true, lanes: { zai: { running: 0 } } },
      { id: 'openai-org', state: 'live', remaining_usd: 130.54, limit_usd: 200, reset_at: '2027-01-01T00:00:00Z', observed_at: '2026-12-15T20:05:06Z', stale: false },
      { id: 'local', state: 'local', observed_at: '2026-12-15T15:19:57-05:00', stale: false, lanes: { 'codex-local': { running: 4 } } },
      { id: 'google-ultra', state: 'live', remaining_pct: 93, reset_at: '2026-12-22T06:57:10Z', observed_at: '2026-12-15T20:22:51Z', stale: false },
    ],
    ...overrides,
  };
}

const poolsBalance = {
  schema: 'pools-balance.v1', generated_at: '2026-12-15T20:24:51Z', cadence_s: 600,
  pools: [
    { pool: 'openai-org-promo', lane: 'codex-api', kind: 'promo', remaining: 129.69, unit: 'usd', expires_at: '2026-12-31T23:59:59-05:00', hard_limit: 200, read_at: '2026-12-15T20:24:51Z' },
    { pool: 'anthropic-org-promo', lane: 'claude-api', kind: 'promo', remaining: 200, unit: 'usd', expires_at: '2026-12-23T19:00:00-05:00', hard_limit: 200, read_at: '2026-12-15T20:24:51Z' },
  ],
};

const resourcePool = {
  generated_at: '2026-12-15T15:24:58-05:00',
  entries: [
    { entry: 'instinct', account: 'someone@example.com', login_state: { verified: null }, observed_at: '2026-12-15T15:24:58-05:00', stale: false, source: 'launchctl print' },
    { entry: 'dot', account: null, login_state: { verified: null }, observed_at: null, stale: true },
  ],
};

function rowOf(view: ReturnType<typeof buildProviderResources>, id: string): ProviderResourceRow {
  const row = view.providers.flatMap(group => group.rows).find(candidate => candidate.id === id);
  if (!row) throw new Error(`missing row ${id}`);
  return row;
}

describe('provider resources view', () => {
  const view = buildProviderResources({ poolUsage: poolUsage(), poolsBalance, resourcePool }, NOW);

  it('groups by provider with distinct resource kinds per provider', () => {
    expect(view.providers.map(group => group.id)).toEqual(['openai', 'anthropic', 'google', 'cognition', 'zai', 'local', 'agents']);
    expect(view.providers.find(g => g.id === 'openai')!.rows.map(r => r.id)).toEqual(['openai:codex-cli', 'openai:api-key', 'openai:org-credits', 'openai:dot']);
    expect(view.providers.find(g => g.id === 'anthropic')!.rows.map(r => r.id)).toEqual(['anthropic:claude-max', 'anthropic:duet', 'anthropic:org-credits']);
    expect(narrowProviderResourcesView(JSON.parse(JSON.stringify(view)))).not.toBeNull();
  });

  it('a fresh source is live: the writer verdict plus the document cadence', () => {
    const max = rowOf(view, 'anthropic:claude-max');
    expect(max.freshness).toBe('live');
    expect(max.meter).toEqual({ unit: 'percent', leftPercent: 79, remaining: null, limit: null });
    // The reading's own observed_at plus Claude Max's 2 h window, not the 3-minute document stamp.
    expect(max.staleAfter).toBe('2026-12-15T21:30:22.000Z');
    expect(max.observedAt).toBe('2026-12-15T19:30:22.000Z');
    expect(max.resetsAt).toBe('2026-12-18T23:00:00.000Z');
  });

  it('goes stale on time past the pool window, never at 8 minutes', () => {
    const eightMinutes = buildProviderResources({ poolUsage: poolUsage(), poolsBalance, resourcePool }, Date.parse('2026-12-15T19:38:30Z'));
    expect(rowOf(eightMinutes, 'anthropic:claude-max').freshness).toBe('live');
    const later = buildProviderResources({ poolUsage: poolUsage(), poolsBalance, resourcePool }, Date.parse('2026-12-15T21:31:00Z'));
    expect(rowOf(later, 'anthropic:claude-max').freshness).toBe('stale');
    expect(poolFreshS('claude-duet')).toBe(90 * 60);
    expect(poolFreshS('openai-org')).toBe(45 * 60);
    expect(poolFreshS('unknown-pool')).toBe(30 * 60);
    expect(freshnessAt(true, '2026-12-15T20:37:00.000Z', Date.parse('2026-12-15T20:36:59Z'))).toBe('live');
    expect(freshnessAt(true, null, NOW)).toBe('stale');
    expect(freshnessAt(false, null, NOW)).toBe('awaiting');
  });

  it('keeps a writer-stale reading as stale with its last value, and no reading as awaiting', () => {
    const devin = rowOf(view, 'cognition:devin');
    expect(devin.freshness).toBe('stale');
    expect(devin.meter?.leftPercent).toBe(99);
    expect(devin.subtitle).toBe('Max plan · weekly limit');
    const codex = rowOf(view, 'openai:codex-cli');
    expect(codex.freshness).toBe('awaiting');
    expect(codex.meter).toBeNull();
    const glm = rowOf(view, 'zai:glm-coding-lite');
    expect(glm.brand).toBe('zai');
    expect(glm.freshness).toBe('awaiting');
  });

  it('reads org promo credits from pools-balance with its own read_at and cadence', () => {
    const credits = rowOf(view, 'openai:org-credits');
    expect(credits.meter).toEqual({ unit: 'usd', leftPercent: expect.closeTo(64.845, 2), remaining: 129.69, limit: 200 });
    expect(credits.freshness).toBe('live');
    expect(credits.staleAfter).toBe('2026-12-15T21:09:51.000Z');
    expect(credits.expiresAt).toBe('2027-01-01T04:59:59.000Z');
    expect(rowOf(view, 'anthropic:org-credits').meter?.remaining).toBe(200);
  });

  it('falls back to pool-usage when pools-balance is missing', () => {
    const fallback = buildProviderResources({ poolUsage: poolUsage(), poolsBalance: null, resourcePool }, NOW);
    expect(rowOf(fallback, 'openai:org-credits').meter?.remaining).toBe(130.54);
    expect(fallback.sources.poolsBalance.state).toBe('missing');
    expect(fallback.providers.find(g => g.id === 'anthropic')!.rows.map(r => r.id)).not.toContain('anthropic:org-credits');
  });

  it('models the API key, Dot, local models and Instinct as status rows with no bar', () => {
    const api = rowOf(view, 'openai:api-key');
    expect(api.kind).toBe('status');
    expect(api.meter).toBeNull();
    expect(api.status).toEqual({ connected: true, verified: true, running: true, activeJobs: null });
    expect(api.freshness).toBe('live');
    expect(rowOf(view, 'openai:dot').freshness).toBe('awaiting');
    expect(rowOf(view, 'local:models').status).toMatchObject({ connected: true, running: true, activeJobs: 4 });
    expect(rowOf(view, 'agents:instinct').status).toMatchObject({ connected: true, running: true, verified: null });
  });

  it('Claude Duet has its own weekly credit instead of borrowing the Claude Max bar', () => {
    const duet = rowOf(view, 'anthropic:duet');
    expect(duet.kind).toBe('meter');
    expect(duet.sharesWith).toBeNull();
    expect(duet.meter).toEqual({ unit: 'usd', leftPercent: 76, remaining: 380, limit: 500 });
    expect(duet.budget).toMatchObject({ weeklyUsd: 500, spentUsd: 120 });
    expect(duet.note).toContain('24-hour cap: $20.91 of $75 used');
  });

  it('never carries account identifiers into the view', () => {
    expect(JSON.stringify(view)).not.toContain('example.com');
  });

  it('rejects malformed documents without throwing', () => {
    const broken = buildProviderResources({ poolUsage: { schema: 'other' }, poolsBalance: [], resourcePool: 'x' }, NOW);
    expect(broken.providers).toEqual([]);
    expect(broken.sources.poolUsage.state).toBe('invalid');
    expect(maxReadingAgeS(600)).toBe(1800);
    expect(maxReadingAgeS(60)).toBe(1800);
    expect(maxReadingAgeS(900)).toBe(2700);
  });
});

describe('provider resources reader', () => {
  let dir: string | null = null;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = null; });

  it('reads the three state files under the runs dir and ignores symlinks', async () => {
    dir = mkdtempSync(join(tmpdir(), 'provider-resources-'));
    mkdirSync(join(dir, 'queue'));
    mkdirSync(join(dir, 'state'));
    writeFileSync(join(dir, 'queue', 'pool-usage.json'), JSON.stringify(poolUsage()));
    writeFileSync(join(dir, 'other.json'), JSON.stringify(poolsBalance));
    symlinkSync(join(dir, 'other.json'), join(dir, 'state', 'pools-balance.json'));
    const view = await readProviderResources(dir, NOW, {});
    expect(view.sources.poolUsage.state).toBe('ok');
    expect(view.sources.poolsBalance.state).toBe('missing');
    expect(view.sources.resourcePool.state).toBe('missing');
    expect(rowOf(view, 'anthropic:claude-max').freshness).toBe('live');
  });

  it('honours ASHLR_POOLS_BALANCE like the router', () => {
    expect(providerResourcePaths('/runs', { ASHLR_POOLS_BALANCE: '/x/pb.json' }).poolsBalance).toBe('/x/pb.json');
    expect(providerResourcePaths('/runs', {}).poolsBalance).toBe(join('/runs', 'state', 'pools-balance.json'));
  });
});
