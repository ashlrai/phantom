import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const NOW = new Date('2026-01-15T12:00:00.000Z');
const freshAt = new Date(NOW.getTime() - 12 * 60_000).toISOString();

function stubBus() {
  const ci = (n: number, receivedAt: string) => ({
    cursor: n, receivedAt: n,
    envelope: {
      id: `ci-${n}`, from: 'sender', to: 'receiver', priority: 'P2', ttl: 1000,
      body: { kind: 'ci.failed-scheduled-run', repo: 'fake/repo', runId: n, workflow: 'Nightly', receivedAt },
    },
  });
  const bus = { v: 1, status: 'ok', nextCursor: 3, messages: [ci(1, freshAt), ci(2, 'not a time')] };
  const runs = { v: 1, generatedAt: NOW.toISOString(), lanes: [], workers: [] };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/verse/fleet/runs')) return Response.json(runs);
    if (url.includes('/api/verse/agent-bus')) return Response.json(bus);
    return new Response('{}', { status: 404 });
  }));
}

beforeEach(() => { evictAll(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('shows when a CI incident failed and omits an unknown time', async () => {
  stubBus();
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));
  const first = (await incidents.findByRole('button', { name: 'Tell the leaders about CI failed: fake/repo Nightly run 1' })).closest('li')!;
  const second = incidents.getByRole('button', { name: 'Tell the leaders about CI failed: fake/repo Nightly run 2' }).closest('li')!;

  const time = first.querySelector('time');
  expect(time).toHaveTextContent('12m ago');
  expect(time).toHaveAttribute('datetime', freshAt);
  expect(time).toHaveAttribute('title', `Failed ${freshAt}`);
  expect(second.querySelector('time')).toBeNull();
  expect(second).not.toHaveTextContent(/NaN|Invalid Date/);
});
