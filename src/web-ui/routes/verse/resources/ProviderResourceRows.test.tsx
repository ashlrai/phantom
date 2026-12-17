/**
 * Provider-grouped resource rows: polished meters of what is left, a freshness
 * dot instead of pills, status-only rows with no bar, and a calm awaiting
 * state instead of a hatched, broken-looking bar.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProviderResources } from '../../../../core/resources/provider-resources.js';
import { ProviderResourceRows } from './ProviderResourceRows.js';
import { agoText, freshnessNow, providerRowView, untilText } from './provider-resource-rows.js';

const NOW = Date.parse('2026-12-15T20:30:00Z');

const view = buildProviderResources({
  poolUsage: {
    schema: 'pool-usage.v1', generated_at: '2026-12-15T20:28:00Z',
    lane_health: { 'openai-api': { healthy: true, recent_jobs: 24 } },
    pools: [
      { id: 'codex', state: 'unknown', remaining_pct: null, stale: true, observed_at: '2026-12-15T05:07:11Z' },
      { id: 'claude-max', state: 'live', remaining_pct: 79, reset_at: '2026-12-18T00:30:00Z', observed_at: '2026-12-15T20:27:00Z', stale: false },
      { id: 'devin', state: 'stale', remaining_pct: 99, observed_at: '2026-12-15T11:08:00Z', stale: true, plan: 'Max' },
      { id: 'glm-lite', state: 'unknown', remaining_pct: null, stale: true },
    ],
  },
  poolsBalance: { schema: 'pools-balance.v1', generated_at: '2026-12-15T20:24:51Z', cadence_s: 600, pools: [
    { pool: 'openai-org-promo', remaining: 130.54, hard_limit: 200, expires_at: '2026-12-31T23:59:59-05:00', read_at: '2026-12-15T20:24:51Z' },
  ] },
  resourcePool: null,
}, NOW);

afterEach(() => { cleanup(); });

describe('provider resource row model', () => {
  it('words time quietly: countdowns under a week, a date beyond', () => {
    expect(untilText('2026-12-15T21:15:00Z', NOW)).toBe('in 45m');
    expect(untilText('2026-12-18T00:30:00Z', NOW)).toBe('in 2d 4h');
    expect(untilText('2027-01-01T12:00:00Z', NOW)).toMatch(/^(Dec 31|Jan 1)$/);
    expect(untilText('2026-12-15T20:00:00Z', NOW)).toBeNull();
    expect(agoText('2026-12-15T20:27:00Z', NOW)).toBe('3m ago');
    expect(agoText('2026-12-15T11:08:00Z', NOW)).toBe('9h 22m ago');
    expect(agoText(null, NOW)).toBeNull();
  });

  it('re-ages a live row against the render clock', () => {
    const row = { freshness: 'live' as const, staleAfter: '2026-12-15T20:37:00Z' };
    expect(freshnessNow(row, NOW)).toBe('live');
    expect(freshnessNow(row, Date.parse('2026-12-15T20:37:01Z'))).toBe('stale');
  });

  it('headlines what is left, in percent or dollars', () => {
    const rows = view.providers.flatMap(group => group.rows);
    const max = providerRowView(rows.find(row => row.id === 'anthropic:claude-max')!, NOW);
    expect(max.value).toBe('79% left');
    expect(max.meta).toBe('resets in 2d 4h · updated 3m ago');
    expect(max.freshness).toBe('live');
    const credits = providerRowView(rows.find(row => row.id === 'openai:org-credits')!, NOW);
    expect(credits.value).toBe('$131 of $200 left');
    expect(credits.meta).toMatch(/^expires (Dec 31|Jan 1) · updated 5m ago$/);
  });
});

describe('ProviderResourceRows', () => {
  it('groups rows by provider with a two-line name, a solid meter and a live dot', () => {
    render(<ProviderResourceRows expanded enabled now={NOW} view={view} />);
    const openai = screen.getByRole('region', { name: 'OpenAI resources' });
    expect(within(openai).getByRole('heading', { name: 'OpenAI' })).toBeTruthy();
    const anthropic = screen.getByRole('region', { name: 'Anthropic resources' });
    const max = within(anthropic).getByRole('button', { name: /^Claude Max/ });
    expect(max).toHaveTextContent('Claude Max');
    expect(max).toHaveTextContent('Claude Code subscription · weekly limit');
    expect(max).toHaveTextContent('79% left');
    expect(max).toHaveAttribute('data-freshness', 'live');
    expect(within(max).getByRole('meter', { name: 'Claude Max left' })).toHaveAttribute('aria-valuenow', '79');
    expect(max.querySelector('[data-freshness="live"]')).not.toBeNull();
    expect(max).not.toHaveTextContent(/stale/i);
  });

  it('shows a status-only row with a check and no bar', () => {
    render(<ProviderResourceRows expanded enabled now={NOW} view={view} />);
    const api = screen.getByRole('button', { name: /^OpenAI API/ });
    expect(api).toHaveTextContent('Connected · verified · running');
    expect(within(api).queryByRole('meter')).toBeNull();
    expect(api.querySelector('svg')).not.toBeNull();
  });

  it('says a status row with no reading yet is awaiting, not disconnected', () => {
    const awaiting = providerRowView({ ...view.providers[0]!.rows[1]!, id: 'openai:dot', title: 'Dot', freshness: 'awaiting', observedAt: null, staleAfter: null,
      status: { connected: false, verified: null, running: false, activeJobs: null } }, NOW);
    expect(awaiting.value).toBe('Awaiting first reading');
  });

  it('keeps a stale reading quiet: last value, muted dot, age in words not a pill', () => {
    render(<ProviderResourceRows expanded enabled now={NOW} view={view} />);
    const devin = screen.getByRole('button', { name: /^Devin/ });
    expect(devin).toHaveAttribute('data-freshness', 'stale');
    expect(devin).toHaveTextContent('99% left');
    expect(devin).toHaveTextContent('updated 9h 22m ago');
    expect(devin).not.toHaveTextContent(/stale/);
    expect(devin.getAttribute('aria-label')).toContain('Stale · last reading 9h 22m ago');
  });

  it('shows a calm awaiting state instead of an empty hatched bar', () => {
    render(<ProviderResourceRows expanded enabled now={NOW} view={view} />);
    for (const name of [/^Codex CLI/, /^GLM Coding Lite/]) {
      const row = screen.getByRole('button', { name });
      expect(row).toHaveTextContent('Awaiting first reading');
      expect(within(row).queryByRole('meter')).toBeNull();
      expect(row).toHaveAttribute('data-freshness', 'awaiting');
    }
    // The GLM row carries the real Z.ai mark, not a monogram.
    const glm = screen.getByRole('button', { name: /^GLM Coding Lite/ });
    expect(glm.querySelector('svg[data-provider="zai"]')).not.toBeNull();
  });

  it('turns a live row stale when its source stops refreshing', () => {
    render(<ProviderResourceRows expanded enabled now={Date.parse('2026-12-15T22:45:00Z')} view={view} />);
    expect(screen.getByRole('button', { name: /^Claude Max/ })).toHaveAttribute('data-freshness', 'stale');
  });

  it('collapses to marks with a hairline meter and reports live rows', () => {
    const seen: boolean[] = [];
    render(<ProviderResourceRows expanded={false} enabled now={NOW} view={view} onLive={live => seen.push(live)} />);
    const max = screen.getByRole('button', { name: /^Claude Max/ });
    expect(within(max).getByRole('meter')).toHaveAttribute('aria-valuenow', '79');
    expect(screen.queryByRole('heading')).toBeNull();
    expect(seen.at(-1)).toBe(true);
  });

  it('renders nothing (so the bar falls back) when there are no rows', () => {
    const seen: boolean[] = [];
    const { container } = render(<ProviderResourceRows expanded enabled now={NOW} view={null} onLive={live => seen.push(live)} />);
    expect(container.innerHTML).toBe('');
    expect(seen.at(-1)).toBe(false);
  });
});
