/**
 * The Autonomy strip's "Last" line when the decisions read fails (C1714):
 * a failed read says so instead of "Reading the latest decision…" forever,
 * and a failed refresh after a good read keeps the last good decision.
 * Data hooks are mocked: no network, no timers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { shadowStatus, decisionsView } from './ladder-fixtures.test-support.js';

const hooks = vi.hoisted(() => ({ useQuery: vi.fn(), useRefetch: vi.fn(() => () => {}) }));
vi.mock('../../../data/hooks.js', () => hooks);
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: vi.fn() }));

import { AutonomyStatus } from './AutonomyStatus.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');

function renderStrip() {
  render(<AutonomyStatus status={shadowStatus(NOW)} now={NOW} onReapprove={() => {}} blocked={null} />);
  return screen.getByRole('status');
}

describe('AutonomyStatus Last line on a failed decisions read', () => {
  beforeEach(() => {
    hooks.useQuery.mockReset();
  });

  it('says the latest decision could not be read when there is no data and an error', () => {
    hooks.useQuery.mockReturnValue({ data: undefined, error: new Error('boom'), status: 'error', updatedAt: null });
    const line = renderStrip();
    expect(line).toHaveTextContent('The latest decision could not be read.');
    expect(line).not.toHaveTextContent('Reading the latest decision');
  });

  it('says it is reading while the first read is still pending', () => {
    hooks.useQuery.mockReturnValue({ data: undefined, error: undefined, status: 'loading', updatedAt: null });
    expect(renderStrip()).toHaveTextContent('Reading the latest decision…');
  });

  it('keeps the last good decision when a later refresh fails', () => {
    hooks.useQuery.mockReturnValue({
      data: { value: decisionsView(NOW) },
      error: new Error('refresh failed'),
      status: 'error',
      updatedAt: NOW,
    });
    const line = renderStrip();
    expect(line).toHaveTextContent(/would merge/i);
    expect(line).not.toHaveTextContent('could not be read');
    expect(line).not.toHaveTextContent('Reading the latest decision');
  });
});
