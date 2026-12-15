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
  const duet = row({ id: 'anthropic:duet', title: 'Claude Duet', kind: 'shared', sharesWith: 'anthropic:claude-max',
    meter: { unit: 'percent', leftPercent: 79, remaining: null, limit: null }, budget: { weeklyUsd: 500, spentUsd: null, resetsAt: null } });

  it('says the budget in words beside the shared Claude Max meter when spend is not metered', () => {
    const view = providerRowView(duet, NOW);
    expect(view.value).toBe('$500/week budget · draws on Claude Max');
    expect(view.leftPercent).toBe(79);
    expect(view.meterText).toBe('79% left');
    expect(view.detail).toContain('Shared limit: 79% left');
  });

  it('becomes a dollar meter only when a source meters the spend', () => {
    const view = providerRowView({ ...duet, budget: { weeklyUsd: 500, spentUsd: 120, resetsAt: null } }, NOW);
    expect(view.value).toBe('$380 of $500 left');
    expect(view.leftPercent).toBe(76);
  });

  it('keeps the old shared wording for rows without a budget', () => {
    expect(providerRowView({ ...duet, budget: undefined }, NOW).value).toBe('79% left · shared');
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
