import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildHostTop } from '../../../../core/fleet/host-top.js';
import { ApiError } from '../../../data/client.js';
import { HOST_TOP_PATH, ThisMacCard } from './ThisMacCard.js';

const state = vi.hoisted(() => ({ read: {} as Record<string, unknown> }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state.read, useRefetch: () => vi.fn() }));

const ps = readFileSync(join(process.cwd(), 'test', 'fixtures', 'host-top', 'busy-mac.txt'), 'utf8');
const REPORT = buildHostTop({ psText: ps, jobRoots: [{ jobId: 'RQ-ONE', pid: 300 }], load: { load1: 41.23, load5: 38, cores: 18 },
  swapText: 'vm.swapusage: total = 11264.00M  used = 10444.80M  free = 819.20M', pressureText: '2', totalBytes: 64 * 1024 ** 3,
  frontApp: '/Applications/Cursor.app', diskSamples: [{ at: 0, freeGb: 412 }], now: 0 });
afterEach(cleanup);

it('says the first read failed instead of vanishing, with no bars and no button', () => {
  state.read = { status: 'error', data: undefined, error: new ApiError('boom', 500, HOST_TOP_PATH) };
  render(<ThisMacCard />);
  const card = within(screen.getByRole('region', { name: 'This Mac' }));
  expect(card.getByRole('heading', { name: 'This Mac' })).toBeTruthy();
  expect(card.getByRole('status').textContent).toBe('This Mac could not be read right now. It will try again.');
  expect(card.queryAllByRole('listitem')).toHaveLength(0);
  expect(card.queryAllByRole('button')).toHaveLength(0);
});

it('renders nothing when the first read is a 404 (older server)', () => {
  state.read = { status: 'success', data: null };
  expect(render(<ThisMacCard />).container.innerHTML).toBe('');
});

it('keeps the last reading and the stale note when a refresh fails after a good read', () => {
  state.read = { status: 'error', data: REPORT, error: new ApiError('boom', 500, HOST_TOP_PATH) };
  render(<ThisMacCard />);
  expect(screen.getByRole('status').textContent).toBe('This Mac could not refresh. Showing the last reading.');
  expect(screen.queryByText('This Mac could not be read right now. It will try again.')).toBeNull();
  expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
});
