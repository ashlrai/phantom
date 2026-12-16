import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { ObserveFacts } from './ObserveFacts.js';

vi.mock('../fleet/interject-dialog-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../fleet/interject-dialog-store.js')>(),
  openInterjectDialog: vi.fn(),
}));

function stubObserve(stages: unknown[], bottleneck: { nodeId: string; reason: string } | null = null) {
  const snapshot = {
    schema: 'observe.human.v1',
    resources: { counts: { coordinated: 0, idle: 0, duplicated: 0, unknown: 0 }, items: [] },
    pulls: { repos: [] },
    bottlenecks: { top: [] },
    humans: { stepsRemaining: null, decisions: [] },
    roster: { sessions: [] },
    graph: { state: 'live', reason: null, stages, bottleneck },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/api/verse/observe') ? Response.json(snapshot) : new Response('{}', { status: 404 })));
}

beforeEach(() => { evictAll(); vi.mocked(openInterjectDialog).mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows Tell the leaders only on blocked stages and opens the interject dialog with the prefill', async () => {
  stubObserve(
    [
      { id: 'merge', label: 'Merge', state: 'ok', detail: 'Merged' },
      { id: 'update_check', label: 'Update check', state: 'blocked', detail: 'Update check failed' },
      { id: 'feed', label: 'Feed', state: 'unknown', detail: null },
    ],
    { nodeId: 'update_check', reason: 'Feed unreachable' },
  );
  render(<ObserveFacts visible />);

  const pipeline = within(await screen.findByRole('region', { name: 'Release pipeline' }));
  const tell = pipeline.getByRole('button', { name: 'Tell the leaders about Update check' });
  expect(pipeline.getAllByRole('button')).toEqual([tell]);
  expect(pipeline.queryByRole('button', { name: 'Tell the leaders about Merge' })).toBeNull();
  expect(pipeline.queryByRole('button', { name: 'Tell the leaders about Feed' })).toBeNull();

  fireEvent.click(tell);
  expect(openInterjectDialog).toHaveBeenCalledExactlyOnceWith({
    prefill: 'Release pipeline: Update check is blocked. Update check failed. Bottleneck: Feed unreachable. ',
  });
});

it('omits absent detail and bottleneck when telling leaders about a blocked stage', async () => {
  stubObserve([{ id: 'sign', label: 'Sign', state: 'blocked', detail: null }], null);
  render(<ObserveFacts visible />);

  const pipeline = within(await screen.findByRole('region', { name: 'Release pipeline' }));
  fireEvent.click(pipeline.getByRole('button', { name: 'Tell the leaders about Sign' }));
  expect(openInterjectDialog).toHaveBeenCalledExactlyOnceWith({
    prefill: 'Release pipeline: Sign is blocked. ',
  });
});
