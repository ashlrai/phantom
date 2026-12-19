import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import type { PaneProps } from '../panes/pane-registry.js';
import { LeaderJournalPane } from './LeaderJournalPane.js';

const journal = () => ({ v: 1, generatedAt: '2026-01-01T12:05:00Z', notes: [], sources: { orchestration: 'healthy', planLog: 'healthy', ingestLog: 'healthy', ingested: 'healthy' },
  passes: [{ at: '2026-01-01T12:04:00Z', sections: [{ title: 'Plan', bullets: ['Inspect the queue'] }] }],
  ingest: [], ingested: [], rejectedLastHour: null });
const props = { visible: true } as PaneProps;

beforeEach(() => { evictAll(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('LeaderJournalPane keeps its last reading', () => {
  it('keeps the journal and adds a status line when a refresh fails', async () => {
    const reads = vi.fn().mockImplementationOnce(async () => Response.json(journal())).mockImplementation(async () => { throw new Error('network down'); });
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('leader-journal') ? reads() : Promise.resolve(Response.json({}, { status: 404 }))));
    render(<LeaderJournalPane {...props} />);
    expect((await screen.findAllByText(/Inspect the queue/)).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const status = await screen.findByText(/Last refresh failed/);
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('network down');
    expect(screen.getAllByText(/Inspect the queue/).length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Passes' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('still shows the alert when there is no data to keep', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('leader-journal') ? Promise.resolve(Response.json({ error: 'x' }, { status: 500 })) : Promise.resolve(Response.json({}, { status: 404 }))));
    render(<LeaderJournalPane {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/HTTP 500/);
    expect(screen.queryByText(/Last refresh failed/)).toBeNull();
  });
});
