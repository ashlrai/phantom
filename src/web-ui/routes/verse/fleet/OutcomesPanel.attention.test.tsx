import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { clearMutationToken } from '../../../data/auth-store.js';
import { useSurfaceActions } from '../command/actions.js';
import { OutcomesPanel } from './OutcomesPanel.js';
import type { OutcomesRead, OutcomeStatus, OutcomeView } from './outcomes-types.js';

const repo = '/repo/example';

function outcome(id: string, status: OutcomeStatus, desiredOutcome: string): OutcomeView {
  return { id, revision: 1, scopeRevision: 1, status, tasks: [],
    scope: { desiredOutcome, targetRepos: [repo], acceptance: ['Useful change tested and shipped'] } };
}

function fixture(rows: OutcomeView[]) {
  const value: OutcomesRead = { v: 1, sourceState: 'healthy', outcomes: rows,
    enrollment: { sourceState: 'healthy', repos: [repo] } };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(value)));
}

function Host() {
  const actions = useSurfaceActions();
  return <OutcomesPanel actions={actions} />;
}

beforeEach(() => { evictAll(); clearMutationToken(); localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); clearMutationToken(); });

describe('Work for me outcome attention', () => {
  it('puts failed and running outcomes first and shows their counts', async () => {
    fixture([
      outcome('verified', 'plan-verified', 'Verified work'),
      outcome('running', 'running', 'Running work'),
      outcome('failed', 'failed', 'Failed work'),
    ]);
    const { container } = render(<Host />);
    await screen.findByText('Failed work');
    const summaries = [...container.querySelectorAll('summary')];
    expect(summaries.map(summary => summary.querySelector('strong')?.textContent)).toEqual([
      'Failed work', 'Running work', 'Verified work',
    ]);
    expect(summaries.every(summary => !summary.parentElement?.hasAttribute('open'))).toBe(true);
    expect(screen.getByLabelText('Outcome counts')).toHaveTextContent('1 failed · 1 running');
  });

  it('omits the counts line when only a verified plan is present', async () => {
    fixture([outcome('verified', 'plan-verified', 'Verified work')]);
    render(<Host />);
    await screen.findByText('Verified work');
    expect(screen.queryByLabelText('Outcome counts')).not.toBeInTheDocument();
  });
});
