/**
 * ResourcesBar with the provider view: once GET /api/verse/resources/providers
 * has rows it IS the glance — grouped by provider, no "stale 9h" lane pills
 * from the world snapshot beside it — and the account rows become evidence.
 * Without it the bar falls back to the world-lane glance unchanged.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evictAll } from '../../../data/cache.js';
import { installFetch, json } from '../context/context-fixtures.test-support.js';
import { buildProviderResources } from '../../../../core/resources/provider-resources.js';
import { PROVIDER_RESOURCES_PATH } from '../../../../core/resources/provider-resources-types.js';
import { reloadResourcesUiForTest, RESOURCES_STORAGE_KEY } from './resources-store.js';
import { ResourcesBar } from './ResourcesBar.js';

vi.mock('../shell/section-visibility.js', async (original) => ({
  ...await original<typeof import('../shell/section-visibility.js')>(),
  usePollWhileVisible: vi.fn(),
}));

const NOW = Date.parse('2026-12-15T20:30:00Z');
const STALE = new Date(NOW - 9 * 3_600_000).toISOString();

const providers = buildProviderResources({
  poolUsage: { schema: 'pool-usage.v1', generated_at: new Date(NOW - 60_000).toISOString(), lane_health: {}, pools: [
    { id: 'claude-max', state: 'live', remaining_pct: 79, observed_at: new Date(NOW - 120_000).toISOString(), stale: false },
  ] },
  poolsBalance: null, resourcePool: null,
}, NOW);

const world = {
  sensors: { lanes: [{ lane: 'zai', used: { value: 0, source: 'zai-lane-resources', observedAt: STALE, freshness: 'stale' },
    remaining: { value: 100, source: 'zai-lane-resources', observedAt: STALE, freshness: 'stale' } }] },
};

function serve(withProviders: boolean) {
  return installFetch((call) => {
    if (call.path === PROVIDER_RESOURCES_PATH) return withProviders ? json(providers) : new Response('{}', { status: 404 });
    switch (call.path) {
      case '/api/verse/world': return json(world);
      case '/api/verse/bootstrap': return json({ seats: [], projects: [], sessions: [], dispatchEnabled: true, localRuntime: {} });
      case '/api/verse/seats': return json({ sampledAt: null, seats: [], localRuntime: {}, accountTelemetry: { refreshing: false, pendingAccountIds: [] } });
      case '/api/verse/health': return json({ checkedAt: null, seats: [] });
      default: return new Response('{}', { status: 404 });
    }
  });
}

describe('ResourcesBar provider glance', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    localStorage.removeItem(RESOURCES_STORAGE_KEY);
    reloadResourcesUiForTest();
    evictAll();
  });
  afterEach(() => {
    cleanup();
    evictAll();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(RESOURCES_STORAGE_KEY);
    reloadResourcesUiForTest();
  });

  it('shows provider groups and drops the stale world-lane pills', async () => {
    serve(true);
    render(<ResourcesBar expanded now={NOW} />);
    const row = await screen.findByRole('button', { name: /^Claude Max/ });
    expect(row).toHaveTextContent('79% left');
    expect(row).toHaveAttribute('data-freshness', 'live');
    expect(screen.queryByRole('group', { name: 'Lane resources' })).toBeNull();
    expect(document.body).not.toHaveTextContent(/stale · 9h/);
  });

  it('falls back to the world-lane glance when the provider view is unavailable', async () => {
    serve(false);
    render(<ResourcesBar expanded now={NOW} />);
    await waitFor(() => expect(screen.getByRole('group', { name: 'Lane resources' })).toBeTruthy());
    expect(screen.queryByRole('group', { name: 'Resources by provider' })).toBeNull();
  });
});
