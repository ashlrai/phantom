import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { ObserveFacts } from './ObserveFacts.js';

vi.mock('../fleet/interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens the interject dialog with the pending human step prefilled', async () => {
  const snapshot = {
    schema: 'observe.human.v1',
    resources: { counts: { coordinated: 0, idle: 0, duplicated: 0, unknown: 0 }, items: [] },
    pulls: { repos: [] },
    bottlenecks: { top: [] },
    roster: { sessions: [] },
    graph: { stages: [] },
    humans: {
      stepsRemaining: 1,
      decisions: [
        { id: 'fake-pending', at: '2026-01-10T12:00:00Z', kind: 'decision', title: 'Pick a sample', actor: null, status: 'pending' },
        { id: 'fake-approved', at: '2026-01-10T12:01:00Z', kind: 'approval', title: 'Use a sample', actor: null, status: 'approved' },
      ],
    },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/observe') ? Response.json(snapshot) : new Response('{}', { status: 404 })));
  render(<ObserveFacts visible />);

  const steps = within(await screen.findByRole('region', { name: 'Human steps' }));
  const answer = steps.getByRole('button', { name: 'Answer human step decision Pick a sample' });
  expect(steps.getAllByRole('button')).toEqual([answer]);
  expect(steps.getByText(/^approval Use a sample \(approved\)/)).toBeInTheDocument();

  fireEvent.click(answer);
  expect(openInterjectDialog).toHaveBeenCalledExactlyOnceWith({
    prefill: 'Re human step fake-pending (decision Pick a sample): ',
  });
});
