import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { buildResourceView } from '../../../core/fabric/resource-view.js';
import { burnDownInput, ProviderCards } from './ProviderCards.js';

const NOW = Date.parse('2026-11-02T12:00:00.000Z');
const iso = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const view = buildResourceView({ readings: {
  'claude-max': { pool: 'claude-max', pctUsed: 40, resetAt: iso(3), fetchedAt: iso(0), source: 'claude-max-reader', burnRatePctPerHour: 10 },
} }, NOW);

describe('ProviderCards', () => {
  it('renders a card per provider with brand marks, unknown readings and no chart for them', () => {
    render(<ProviderCards view={view} />);
    for (const name of ['OpenAI', 'Anthropic', 'Cognition / Devin', 'xAI']) expect(screen.getByRole('article', { name: `${name} capacity` })).toBeInTheDocument();
    const mark = screen.getByRole('img', { name: 'Anthropic mark' });
    expect(mark).toHaveAttribute('data-provider', 'claude');
    expect(mark.querySelector('path')).not.toBeNull();
    expect(screen.getByRole('article', { name: 'xAI capacity' })).toHaveTextContent('Highest used unknown');
    expect(screen.getAllByText(/No burn-down/).length).toBe(4);
    expect(screen.getByRole('article', { name: 'Local models capacity' })).toHaveTextContent('Local models: unknown');
    expect(screen.getByText('40.0% used')).toBeInTheDocument();
  });
  it('clears the previous capacity reading when a new view has no readings', () => {
    const { rerender } = render(<ProviderCards view={view} />);
    rerender(<ProviderCards view={buildResourceView({ readings: {} }, NOW)} />);
    expect(screen.queryByText('40.0% used')).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Anthropic capacity' })).toHaveTextContent('Highest used unknown');
  });
  it('only builds burn-down input from a complete reading', () => {
    const pools = Object.fromEntries(view.pools.map(p => [p.pool, p]));
    expect(burnDownInput(pools['terra']!, view.generatedAt)).toBeNull();
    const input = burnDownInput(pools['claude-max']!, view.generatedAt)!;
    expect(input.points.map(p => p.remaining)).toEqual([70, 60]);
  });
});
