import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

vi.mock('../fleet/interject-dialog-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../fleet/interject-dialog-store.js')>(),
  openInterjectDialog: vi.fn(),
}));

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(map: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => { evictAll(); vi.mocked(openInterjectDialog).mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('offers Tell the leaders on blocked rows only', async () => {
  const nowMs = Date.parse('2026-01-10T12:00:00.000Z');
  vi.spyOn(Date, 'now').mockReturnValue(nowMs);
  stub({
    '/api/verse/fleet/runs': { v: 1, generatedAt: new Date(nowMs).toISOString() },
    '/api/verse/fleet/agent-roster': {
      schema: 'agent-roster.v1',
      sessions: [
        { provider: 'codex', sessionId: 'sess-fake-1', state: 'running', ownership: 'worker-a', blockers: ['waiting on review'] },
        { provider: 'codex', sessionId: 'sess-fake-2', state: 'running', ownership: 'worker-a', blockers: [] },
      ],
      sources: [],
    },
  });
  render(<ObservePane {...props} />);

  const agents = within(await screen.findByRole('region', { name: 'All agents' }));
  expect(await agents.findByText('2 sessions · 1 blocked')).toBeInTheDocument();
  expect(agents.getByRole('cell', { name: 'sess-fake-1' }).closest('tr')).toHaveAttribute('data-tone', 'warn');
  expect(agents.getByRole('cell', { name: 'sess-fake-2' }).closest('tr')).not.toHaveAttribute('data-tone');
  expect(agents.queryByRole('button', { name: 'Tell the leaders about blocked session sess-fake-2' })).toBeNull();

  fireEvent.click(agents.getByRole('button', { name: 'Tell the leaders about blocked session sess-fake-1' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({
    prefill: 'Re session sess-fake-1 (codex, owner worker-a) is blocked: waiting on review. ',
  });
});
