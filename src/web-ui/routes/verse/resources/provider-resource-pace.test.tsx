/**
 * The provider glance's pace and cap wording: only a MEASURED burn in the
 * row's own window paces a row, projected from the moment its reading was
 * taken; anything else is unknown, said in the tooltip and never on the row.
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderResourceRows } from './ProviderResourceRows.js';
import { providerRowView, rowPace } from './provider-resource-rows.js';
import type { ProviderResourceRow } from '../../../../core/resources/provider-resources-types.js';

const NOW = Date.parse('2026-12-15T21:00:00Z');
const H = 3_600_000;
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function row(over: Partial<ProviderResourceRow>): ProviderResourceRow {
  return { id: 'anthropic:claude-max', brand: 'claude', title: 'Claude Max', subtitle: 'Claude Code subscription · weekly limit', kind: 'meter',
    meter: { unit: 'percent', leftPercent: 60, remaining: null, limit: null }, status: null, sharesWith: null,
    resetsAt: iso(50 * H), expiresAt: null, observedAt: iso(0), staleAfter: iso(H), freshness: 'live', note: null, source: null, ...over };
}
const pace = (pctPerHour: number, over: Partial<NonNullable<ProviderResourceRow['pace']>> = {}) => ({
  pctPerHour, measuredFrom: iso(-H), measuredTo: iso(-5 * 60_000), staleAfter: iso(55 * 60_000), ...over });

describe('measured pace on a provider row', () => {
  it('warns when the measured burn runs the window dry before its reset', () => {
    // 60% left at 3%/h is 20 hours; the reset is 50 hours away.
    const view = providerRowView(row({ pace: pace(3) }), NOW);
    expect(view.pace).toBe('runs-out');
    expect(view.paceText).toBe('runs out in 20h');
    expect(view.meta).toBe('resets in 2d 2h · runs out in 20h · updated just now');
    expect(view.level).toBe('low');
    expect(view.summary).toContain('runs out in 20h');
    expect(view.detail).toContain('At the measured 3%/h it runs out in 20h, before its reset.');
  });

  it('says on pace when the burn lands near the reset, and what is left over when it does not', () => {
    expect(providerRowView(row({ pace: pace(1.15) }), NOW).paceText).toBe('on pace');
    const slow = providerRowView(row({ pace: pace(0.4) }), NOW);
    expect(slow.pace).toBe('leftover');
    expect(slow.paceText).toBe('about 40% unused at reset');
    expect(slow.level).toBe('ok');
  });

  it('projects from when the reading was taken, not from the render clock', () => {
    // Read 2 hours ago at 60% left, 3%/h: dry 20 hours after the reading, so 18 hours from now.
    const view = providerRowView(row({ observedAt: iso(-2 * H), staleAfter: iso(H), pace: pace(3) }), NOW);
    expect(view.paceText).toBe('runs out in 18h');
  });

  it('is unknown, with the reason in the tooltip only, without a current measured burn', () => {
    const none = providerRowView(row({}), NOW);
    expect(none.pace).toBe('unknown');
    expect(none.paceText).toBeNull();
    expect(none.meta).toBe('resets in 2d 2h · updated just now');
    expect(none.detail).toContain('Pace unknown: not enough recent readings in this window to measure a burn.');
    const old = providerRowView(row({ pace: pace(3, { staleAfter: iso(-60_000) }) }), NOW);
    expect(old.pace).toBe('unknown');
    expect(old.level).toBe('ok');
    expect(old.detail).toContain('Pace unknown: the measured burn is over an hour old.');
    const stale = providerRowView(row({ staleAfter: iso(-60_000), pace: pace(3) }), NOW);
    expect(stale.freshness).toBe('stale');
    expect(stale.pace).toBe('unknown');
    expect(stale.detail).toContain('Pace unknown: the reading is not current.');
  });

  it('needs a reset or expiry to judge a pace, and never paces a status row', () => {
    expect(rowPace(row({ resetsAt: null, pace: pace(3) }), 60, NOW)).toMatchObject({ pace: 'unknown', text: null });
    const status = providerRowView(row({ kind: 'status', meter: null, status: { connected: true, verified: true, running: true, activeJobs: null }, pace: pace(3) }), NOW);
    expect(status.pace).toBeNull();
  });

  it('paces a credit grant against its expiry', () => {
    const credit = row({ id: 'openai:org-credits', resetsAt: null, expiresAt: iso(100 * H), meter: { unit: 'usd', leftPercent: 50, remaining: 100, limit: 200 }, pace: pace(1) });
    const view = providerRowView(credit, NOW);
    expect(view.paceText).toBe('runs out in 2d 2h');
    expect(view.meta).toMatch(/^expires .+ · runs out in 2d 2h · updated just now$/);
    expect(view.detail).toContain('At the measured 1%/h it runs out in 2d 2h, before its expiry.');
  });

  it('says when a used-up window comes back instead of a plain reset', () => {
    const view = providerRowView(row({ meter: { unit: 'percent', leftPercent: 0, remaining: null, limit: null } }), NOW);
    expect(view.pace).toBe('used-up');
    expect(view.level).toBe('out');
    expect(view.meta).toBe('back in 2d 2h · updated just now');
  });
});

describe('Claude Duet 24-hour cap', () => {
  const duet = (usedUsd: number, resetsAt: string | null = iso(3 * H)) => row({
    id: 'anthropic:duet', title: 'Claude Duet', subtitle: 'Own weekly credit · separate from Claude Max',
    meter: { unit: 'usd', leftPercent: 87.6, remaining: 437.92, limit: 500 }, budget: { weeklyUsd: 500, spentUsd: 62.08, resetsAt: iso(50 * H) },
    cap: { label: '24-hour cap', usedUsd, limitUsd: 75, resetsAt } });

  it('leads with when the used-up cap comes back, in the warning colour', () => {
    const view = providerRowView(duet(75), NOW);
    expect(view.value).toBe('$438 of $500 left');
    expect(view.capReached).toBe(true);
    expect(view.level).toBe('low');
    expect(view.meta).toBe('24-hour cap reached, back in 3h · resets in 2d 2h · updated just now');
    expect(view.summary).toContain('24-hour cap reached, back in 3h');
  });

  it('keeps a cap with room in the tooltip with its reset', () => {
    const view = providerRowView(duet(20.91), NOW);
    expect(view.capReached).toBe(false);
    expect(view.level).toBe('ok');
    expect(view.meta).toBe('resets in 2d 2h · updated just now');
    expect(view.detail).toContain('24-hour cap: $20.91 of $75 used, resets in 3h.');
  });

  it('does not invent a cap reset it was not given', () => {
    expect(providerRowView(duet(75, null), NOW).meta).toBe('24-hour cap reached · resets in 2d 2h · updated just now');
  });
});

describe('rendered row', () => {
  afterEach(() => { cleanup(); });
  const view = (rows: ProviderResourceRow[]) => ({ schema: 'provider-resources.v1' as const, generatedAt: iso(0),
    sources: { poolUsage: { state: 'ok' as const, generatedAt: iso(0), cadenceS: 180 }, poolsBalance: { state: 'missing' as const, generatedAt: null, cadenceS: null },
      resourcePool: { state: 'missing' as const, generatedAt: null, cadenceS: null } },
    providers: [{ id: 'anthropic' as const, label: 'Anthropic', brand: 'claude', rows }] });

  it('draws a run-dry forecast in the warning colour on the bar and the line', () => {
    const { container } = render(<ProviderResourceRows expanded enabled now={NOW} view={view([row({ pace: pace(3) })])} />);
    const line = container.querySelector('[data-provider-row="anthropic:claude-max"] [data-pace]');
    expect(line?.textContent).toBe('resets in 2d 2h · runs out in 20h · updated just now');
    expect(line?.getAttribute('data-warn')).toBe('true');
    expect(container.querySelector('[role="meter"]')?.getAttribute('data-level')).toBe('low');
  });

  it('keeps an unknown pace quiet', () => {
    const { container } = render(<ProviderResourceRows expanded enabled now={NOW} view={view([row({})])} />);
    const line = container.querySelector('[data-provider-row="anthropic:claude-max"] [data-pace]');
    expect(line?.getAttribute('data-pace')).toBe('unknown');
    expect(line?.hasAttribute('data-warn')).toBe(false);
  });
});
