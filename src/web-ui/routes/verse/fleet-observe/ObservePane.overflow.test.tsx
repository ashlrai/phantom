import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { ObservePane } from './ObservePane.js';

const props = { visible: true, host: { openPane: vi.fn() } } as unknown as PaneProps;

function stub(mergeCount: number, incidentCount: number) {
  const runs = {
    v: 1,
    generatedAt: new Date().toISOString(),
    lanes: [{ lane: 'devin', held: true, heldReason: 'quota' }],
    workers: [{ job: 'fake-stuck', lane: 'claude', ageSeconds: 7_200 }],
    mergesLastHour: { items: Array.from({ length: mergeCount }, (_, i) => ({
      repo: 'fake/repo', number: i + 1, title: `Merge ${i + 1}`,
    })) },
  };
  const bus = {
    v: 1, status: 'ok', nextCursor: incidentCount + 1,
    messages: Array.from({ length: incidentCount }, (_, i) => ({
      cursor: i + 1, receivedAt: i + 1,
      envelope: {
        id: `incident-${i + 1}`, from: 'sender', to: 'receiver', priority: 'P2', ttl: 1000,
        body: { kind: 'ci.failed-scheduled-run', repo: 'fake/repo', runId: i + 1, workflow: 'CI' },
      },
    })),
  };
  const map: Record<string, unknown> = { '/api/verse/fleet/runs': runs, '/api/verse/agent-bus': bus };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const hit = Object.entries(map).find(([path]) => url.includes(path));
    return hit ? Response.json(hit[1]) : new Response('{}', { status: 404 });
  }));
}

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('reports hidden merges and counts only hidden bus incidents', async () => {
  stub(11, 10);
  render(<ObservePane {...props} />);

  const merges = within(await screen.findByRole('region', { name: 'Merge ticker' }));
  const incidents = within(screen.getByRole('region', { name: 'Incidents' }));
  expect(merges.getByText('+3 more merged in the last hour')).toBeInTheDocument();
  expect(await incidents.findByText('+2 more incidents')).toBeInTheDocument();
  expect(merges.getAllByRole('listitem')).toHaveLength(8);
  expect(incidents.getAllByRole('link', { name: /^GitHub run for / })).toHaveLength(8);
  expect(incidents.getByText('devin held: quota')).toBeInTheDocument();
  expect(incidents.getByRole('button', { name: 'Open log for fake-stuck' })).toBeInTheDocument();
});

it.each([8, 6])('omits both overflow lines with %s merges and bus incidents', async (count) => {
  stub(count, count);
  render(<ObservePane {...props} />);

  const merges = within(await screen.findByRole('region', { name: 'Merge ticker' }));
  const incidents = within(screen.getByRole('region', { name: 'Incidents' }));
  expect(await incidents.findAllByRole('link', { name: /^GitHub run for / })).toHaveLength(count);
  expect(merges.getAllByRole('listitem')).toHaveLength(count);
  expect(merges.queryByText(/more merged in the last hour/)).toBeNull();
  expect(incidents.queryByText(/more incidents/)).toBeNull();
});
