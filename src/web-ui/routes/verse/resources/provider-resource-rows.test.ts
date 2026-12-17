import { describe, expect, it } from 'vitest';
import { providerRowView } from './provider-resource-rows.js';
import type { ProviderResourceRow } from '../../../../core/resources/provider-resources-types.js';

const NOW = Date.parse('2026-12-15T21:00:00Z');
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function row(over: Partial<ProviderResourceRow>): ProviderResourceRow {
  return { id: 'x', brand: 'claude', title: 'Row', subtitle: 'Sub', kind: 'meter', meter: null, status: null, sharesWith: null, resetsAt: null,
    expiresAt: null, observedAt: iso(-60_000 * 4), staleAfter: iso(60_000 * 20), freshness: 'live', note: null, source: null, ...over };
}

describe('Claude Duet budget wording', () => {
  const duet = row({ id: 'anthropic:duet', title: 'Claude Duet', kind: 'meter',
    meter: { unit: 'usd', leftPercent: 87.6, remaining: 437.92, limit: 500 }, budget: { weeklyUsd: 500, spentUsd: 62.08, resetsAt: null } });

  it('is its own dollar bar from the metered spend', () => {
    const view = providerRowView(duet, NOW);
    expect(view.value).toBe('$438 of $500 left');
    expect(view.leftPercent).toBeCloseTo(87.58, 1);
  });

  it('waits for the first reading instead of claiming to draw on Claude Max', () => {
    const view = providerRowView({ ...duet, meter: null, freshness: 'awaiting', budget: { weeklyUsd: 500, spentUsd: null, resetsAt: null } }, NOW);
    expect(view.value).toBe('Awaiting first reading');
  });

  it('keeps the shared wording for a shared row with an unmetered budget', () => {
    const shared = row({ id: 'anthropic:duet', kind: 'shared', sharesWith: 'anthropic:claude-max', meter: { unit: 'percent', leftPercent: 79, remaining: null, limit: null },
      budget: { weeklyUsd: 500, spentUsd: null, resetsAt: null } });
    expect(providerRowView(shared, NOW).value).toBe('$500/week budget · draws on Claude Max');
    expect(providerRowView({ ...shared, budget: undefined }, NOW).value).toBe('79% left · shared');
  });
});

describe('status rows', () => {
  const dot = row({ id: 'openai:dot', title: 'Dot', kind: 'status', status: { connected: true, verified: true, running: true, activeJobs: null } });

  it('read "Connected · verified · running" with a check while the evidence is live', () => {
    const view = providerRowView(dot, NOW);
    expect(view.value).toBe('Connected · verified · running');
    expect(view.verified).toBe(true);
    expect(view.leftPercent).toBeNull();
  });

  it('read "Last seen …" with no check once the evidence is past its window', () => {
    const stale = { ...dot, observedAt: iso(-3 * 3_600_000), staleAfter: iso(-2 * 3_600_000), status: { ...dot.status!, running: false } };
    const view = providerRowView(stale, NOW);
    expect(view.freshness).toBe('stale');
    expect(view.value).toMatch(/^Last seen 3h/);
    expect(view.verified).toBe(false);
    expect(view.meta).not.toContain('updated');
  });
});
