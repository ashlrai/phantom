import { render, screen, fireEvent } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { buildModelPools } from '../../../../core/resources/model-pools-types.js';
import { ModelPoolRows, modelPoolSummary } from './ModelPoolRows.js';

const view = buildModelPools({
  generated_at: '2026-12-15T17:20:00-0500',
  pools: [{ id: 'google-ultra', label: 'Google AI Ultra (agy)', lanes: ['agy'], models: [
    { id: 'gemini-4-neon-high', tier: 'frontier', billing: 'included', new: true }, { id: 'gemini-4-carbon-medium', tier: 'fast', billing: 'included' }] }],
}, {
  generated_at: '2026-12-15T17:25:00-0500',
  decisions: { 'agy.work': { current: 'gemini-3.8-flash-high', action: 'trial_start gemini-4-neon-high' } },
  trials: { 'agy.work': { model: 'gemini-4-neon-high', incumbent: 'gemini-3.8-flash-high' } },
  pacing: [{ pool: 'google-ultra', used_pct: 7, hours_to_reset: 152, needed_pct_per_h: 0.61, actual_pct_per_h: 0, projected_unused_pct: 93 }],
}, Date.parse('2026-12-15T22:30:00Z'));

describe('ModelPoolRows', () => {
  it('summarises a pool and shows routing on open', () => {
    expect(modelPoolSummary(view.pools[0]!)).toBe('2 models (1 frontier · 0 work · 1 fast) · 1 new');
    const { container } = render(<ModelPoolRows view={view} />);
    expect(container.querySelector('[data-pacing="waste"]')).not.toBeNull();
    expect(screen.getByText(/needs 0.61%\/h/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Google AI Ultra/ }));
    expect(screen.getByText('agy.work')).toBeTruthy();
  });

  it('renders nothing collapsed or without data', () => {
    const { container } = render(<ModelPoolRows view={view} expanded={false} />);
    expect(container.firstChild).toBeNull();
    const empty = render(<ModelPoolRows view={null} />);
    expect(empty.container.firstChild).toBeNull();
  });
});
