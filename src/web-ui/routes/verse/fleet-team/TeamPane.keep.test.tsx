import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TeamDirectory } from '../../../../shared/team-directory.js';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { TeamPane, teamQuery } from './TeamPane.js';

const directory: TeamDirectory = { schema: 'phantom.team.v1', version: 1, team: 'default', orgState: 'available',
  people: [{ id: 'person:fake-a', displayName: 'Sample Person', role: 'engineer', identities: [], lanes: [], seats: [], status: 'member' }] };
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(teamQuery);
  return <><button onClick={refresh}>Refetch now</button><TeamPane visible /></>;
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the last reading and notes the failure when a refresh fails', async () => {
  fetcher.mockResolvedValue(Response.json(directory));
  render(<Harness />);
  expect(await screen.findByText('Sample Person')).toBeInTheDocument();
  fetcher.mockResolvedValue(new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  expect(await screen.findByText(/Last refresh failed/)).toHaveAttribute('role', 'status');
  expect(screen.getByText('Sample Person')).toBeInTheDocument();
  expect(screen.queryByText('Team is unavailable. Try again later.')).toBeNull();
});

it('still shows the unavailable text when the first read fails', async () => {
  fetcher.mockResolvedValue(new Response('{}', { status: 503 }));
  render(<TeamPane visible />);
  expect(await screen.findByText('Team is unavailable. Try again later.')).toBeInTheDocument();
});
