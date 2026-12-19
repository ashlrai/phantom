import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TeamDirectory } from '../../../../shared/team-directory.js';
import { evictAll } from '../../../data/cache.js';
import { useRefetch } from '../../../data/hooks.js';
import { teamQuery } from '../fleet-team/TeamPane.js';
import { TeamRow } from './TeamRow.js';

const sam: TeamDirectory['people'][number] = { id: 'person:sam', displayName: 'Sam', role: 'engineer', identities: [], lanes: ['claude'], seats: [], status: 'member' };
const directory = (people: TeamDirectory['people']): TeamDirectory => ({ schema: 'phantom.team.v1', version: 1, team: 'default', orgState: 'available', people });
const fetcher = vi.fn();

function Harness() {
  const refresh = useRefetch(teamQuery);
  return <><button onClick={refresh}>Refetch now</button><TeamRow visible /></>;
}
async function failRefresh() {
  fetcher.mockResolvedValue(new Response('{}', { status: 503 }));
  fireEvent.click(screen.getByRole('button', { name: 'Refetch now' }));
  return screen.findByText(/^Last refresh failed/);
}

beforeEach(() => { evictAll(); fetcher.mockReset(); vi.stubGlobal('fetch', fetcher); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps the people and notes the failure when a refresh fails', async () => {
  fetcher.mockResolvedValue(Response.json(directory([sam])));
  render(<Harness />);
  expect(await screen.findByText('Sam')).toBeInTheDocument();
  expect(await failRefresh()).toHaveAttribute('role', 'status');
  expect(screen.getByText('Sam')).toBeInTheDocument();
  expect(screen.queryByText('Team unknown.')).toBeNull();
});

it('says the team is unknown when the first read fails', async () => {
  fetcher.mockResolvedValue(new Response('{}', { status: 503 }));
  render(<TeamRow visible />);
  expect(await screen.findByText('Team unknown.')).toBeInTheDocument();
  expect(screen.queryByText('Sam')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('shows no status line after a good read', async () => {
  fetcher.mockResolvedValue(Response.json(directory([sam])));
  render(<TeamRow visible />);
  expect(await screen.findByText('Sam')).toBeInTheDocument();
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps the empty-team line with the note after a failed refresh', async () => {
  fetcher.mockResolvedValue(Response.json(directory([])));
  render(<Harness />);
  expect(await screen.findByText(/^Just you\./)).toBeInTheDocument();
  await failRefresh();
  expect(screen.getByText(/^Just you\./)).toBeInTheDocument();
});
