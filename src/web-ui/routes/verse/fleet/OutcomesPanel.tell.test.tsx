import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { evictAll } from '../../../data/cache.js';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { OutcomesPanel } from './OutcomesPanel.js';
import { useSurfaceActions } from '../command/actions.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import type { OutcomesRead, OutcomeView } from './outcomes-types.js';

vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const repo = '/repo/fake';
type Task = OutcomeView['tasks'][number];
const task = (n: number, state: Task['state']): Task =>
  ({ id: `task-${n}`, key: `k${n}`, title: `Task title ${n}`, repo, state, runId: state === 'failed' ? `run-${n}` : null,
    controllerRunId: null, proposalId: null, mergeIdentity: null });
function serve(row: OutcomeView) {
  const value: OutcomesRead = { v: 1, sourceState: 'healthy', outcomes: [row], enrollment: { sourceState: 'healthy', repos: [repo] } };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(value)));
}
function Host() { return <OutcomesPanel actions={useSurfaceActions()} />; }
const base = (status: OutcomeView['status'], tasks: Task[]): OutcomeView => ({
  id: 'outcome-test', revision: 1, scopeRevision: 1, status, tasks,
  scope: { desiredOutcome: 'Ship the fake banner', targetRepos: [repo], acceptance: ['Shipped'] },
});
beforeEach(() => { vi.clearAllMocks(); evictAll(); clearMutationToken(); localStorage.clear(); setMutationToken('b'.repeat(64)); });
afterEach(() => { vi.unstubAllGlobals(); clearMutationToken(); });

describe('outcome Tell the leaders', () => {
  it('opens the dialog with a prefill for a failed outcome', async () => {
    serve(base('failed', [task(1, 'failed'), task(2, 'complete')]));
    const user = userEvent.setup(); render(<Host />);
    await user.click(await screen.findByText('Ship the fake banner'));
    await user.click(screen.getByRole('button', { name: 'Tell the leaders' }));
    expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: 'Re outcome "Ship the fake banner": 1 of 2 tasks failed (Task title 1, run run-1). ' });
  });
  it('renders no button for a running outcome', async () => {
    serve(base('running', [task(1, 'running')]));
    const user = userEvent.setup(); render(<Host />);
    await user.click(await screen.findByText('Ship the fake banner'));
    expect(screen.queryByRole('button', { name: 'Tell the leaders' })).not.toBeInTheDocument();
  });
});
