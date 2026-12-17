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

function stub(lanes: unknown[]) {
  const map: Record<string, unknown> = {
    '/api/verse/fleet/runs': { v: 1, generatedAt: new Date().toISOString(), lanes },
    '/api/verse/agent-bus': { v: 1, status: 'ok', nextCursor: 1, messages: [] },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => { evictAll(); vi.mocked(openInterjectDialog).mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('flags a partly running lane with free slots and queued work, and offers Tell the leaders on it only', async () => {
  stub([
    { lane: 'claude', running: 3, target: 15, queued: 12 },
    { lane: 'codex', running: 0, target: 2, queued: 5 },
    { lane: 'devin', running: 0, target: 1, queued: 1, held: true, heldReason: 'quota' },
    { lane: 'zai', running: 3, target: 3, queued: 4 },
  ]);
  render(<ObservePane {...props} />);

  const lanes = within(await screen.findByRole('region', { name: 'Lanes' }));
  const summary = await lanes.findByText('1 lane not filling free slots: claude (12 free, 12 queued)');
  expect(summary).toHaveAttribute('data-starved', 'true');

  const claude = lanes.getByRole('button', { name: 'Show sessions for claude' }).closest('tr')!;
  expect(within(claude).getAllByRole('cell')[3]).toHaveTextContent('ok · 12 free slots unused');
  expect(claude).toHaveAttribute('data-tone', 'warn');
  for (const other of ['codex', 'devin', 'zai']) {
    const row = lanes.getByRole('button', { name: `Show sessions for ${other}` }).closest('tr')!;
    expect(within(row).queryByRole('button', { name: /Tell the leaders/ })).toBeNull();
    expect(row.textContent).not.toContain('free slot');
  }
  expect(lanes.getAllByRole('button', { name: /Tell the leaders/ })).toHaveLength(1);

  fireEvent.click(lanes.getByRole('button', { name: 'Tell the leaders about lane claude' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({
    prefill: 'Lane claude runs 3 of 15 with 12 queued and is not filling 12 free slots. Please check why it is not launching.',
  });
});
