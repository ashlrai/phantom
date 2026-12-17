import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';

const copyText = vi.hoisted(() => vi.fn<(text: string) => Promise<boolean>>());
vi.mock('../../../components/primitives/clipboard.js', () => ({ copyText }));

import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub() {
  const runs = {
    v: 1,
    generatedAt: new Date().toISOString(),
    lanes: [{ lane: 'alpha', running: 1, target: 2, queued: 0 }],
    workers: [{ job: 'RQ-FAKE-JOB', repo: 'fake/repo', lane: 'alpha', tier: 'work', ageSeconds: 100 }],
  };
  const bus = { v: 1, status: 'ok', nextCursor: 1, messages: [] };
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': runs, '/api/verse/agent-bus': bus };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const hit = Object.entries(map).find(([path]) => String(input).includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => { evictAll(); copyText.mockReset(); stub(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function click() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(<ObservePane {...props} />);
  const button = await screen.findByRole('button', { name: 'Copy summary' });
  await act(async () => { fireEvent.click(button); });
  return button;
}

it('copies the digest and shows Copied, then resets after 2 s', async () => {
  copyText.mockResolvedValue(true);
  const button = await click();
  expect(copyText).toHaveBeenCalledTimes(1);
  const digest = copyText.mock.calls[0]![0];
  expect(digest).toMatch(/^Phantom fleet · snapshot \d+s old\nSessions: 1 running\nLanes: 1 active/);
  expect(digest).not.toContain('RQ-FAKE-JOB');
  expect(digest).not.toContain('fake/repo');
  expect(button).toHaveTextContent('Copied');
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(button).toHaveTextContent('Copy summary');
});

it('shows Copy failed when the copy fails, then resets', async () => {
  copyText.mockResolvedValue(false);
  const button = await click();
  expect(button).toHaveTextContent('Copy failed');
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(button).toHaveTextContent('Copy summary');
});
