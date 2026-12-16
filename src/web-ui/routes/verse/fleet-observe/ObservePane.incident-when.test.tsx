import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;
const now = new Date('2026-12-16T12:00:00.000Z');
const failureAt = '2026-12-16T11:50:00.000Z';

beforeEach(() => {
  evictAll();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shows the CI failure age only when the event has a valid timestamp', async () => {
  const runs = { v: 1, generatedAt: now.toISOString(), lanes: [], workers: [] };
  const bus = {
    v: 1, status: 'ok', nextCursor: 3,
    messages: [failureAt, 'garbage'].map((receivedAt, i) => ({
      cursor: i + 1, receivedAt: now.getTime(),
      envelope: {
        id: `incident-${i + 1}`, from: 'sender', to: 'receiver', priority: 'P2', ttl: 1000,
        body: { kind: 'ci.failed-scheduled-run', repo: 'fake/repo', runId: i + 1, workflow: 'CI', receivedAt },
      },
    })),
  };
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': runs, '/api/verse/agent-bus': bus };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));

  render(<ObservePane {...props} />);

  const region = await screen.findByRole('region', { name: 'Incidents' });
  const incidents = within(region);
  const dated = await incidents.findByText('CI failed: fake/repo CI run 1');
  expect(dated.previousElementSibling).toHaveTextContent('10m ago');
  expect(dated.previousElementSibling).toHaveAttribute('title', failureAt);
  const undated = incidents.getByText('CI failed: fake/repo CI run 2');
  expect(undated.previousElementSibling).toBeNull();
  expect(region).not.toHaveTextContent(/NaN|Invalid/);
});
