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
const job = 'RQ-PHX-FAKESTUCK1';
const ciText = 'CI failed: fake/repo Nightly run 42';
const ciUrl = 'https://github.com/fake/repo/actions/runs/42';

function stubIncidents(ciCount = 1) {
  const runs = {
    v: 1, generatedAt: new Date().toISOString(),
    lanes: [{ lane: 'devin', running: 1, target: 1, queued: 0, held: false },
      { lane: 'codex-personal', held: true, heldReason: 'quota' }],
    workers: [{ job, repo: 'fake/repo', lane: 'devin', tier: 'work', ageSeconds: 190 * 60 }],
  };
  const bus = {
    v: 1, status: 'ok', nextCursor: ciCount + 1,
    messages: Array.from({ length: ciCount }, (_, index) => ({
      cursor: index + 1, receivedAt: index + 1,
      envelope: {
        id: `ci-42-${index}`, from: 'sender', to: 'receiver', priority: 'P2', ttl: 1000,
        body: { kind: 'ci.failed-scheduled-run', repo: 'fake/repo', runId: 42, workflow: 'Nightly' },
      },
    })),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/verse/fleet/runs')) return Response.json(runs);
    if (url.includes('/api/verse/agent-bus')) return Response.json(bus);
    return new Response('{}', { status: 404 });
  }));
}

beforeEach(() => evictAll());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens the interject dialog with the stuck, held, and CI incident text', async () => {
  stubIncidents();
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));

  fireEvent.click(incidents.getByRole('button', { name: `Tell the leaders about ${job}` }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({
    prefill: `Re ${job} (devin) looks stuck: ${job} on devin may be stuck: running 3h 10m, over 180 min. `,
  });

  fireEvent.click(incidents.getByRole('button', { name: 'Tell the leaders about codex-personal held: quota' }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: 'Held lane: codex-personal held: quota. ' });

  fireEvent.click(await incidents.findByRole('button', { name: `Tell the leaders about ${ciText}` }));
  expect(openInterjectDialog).toHaveBeenLastCalledWith({ prefill: `CI incident: ${ciText} ${ciUrl}. ` });
  expect(incidents.getByRole('link', { name: `GitHub run for ${ciText}` })).toHaveAttribute('href', ciUrl);
});

it('gives repeated CI incident text distinct button names', async () => {
  stubIncidents(2);
  render(<ObservePane {...props} />);
  const incidents = within(await screen.findByRole('region', { name: 'Incidents' }));

  expect(await incidents.findByRole('button', { name: `Tell the leaders about ${ciText}` })).toBeInTheDocument();
  expect(incidents.getByRole('button', { name: `Tell the leaders about ${ciText} (incident 2)` })).toBeInTheDocument();
});
