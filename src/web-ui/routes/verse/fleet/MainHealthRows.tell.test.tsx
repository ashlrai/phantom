import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MainRedAgeV1 } from '../../../../core/fleet/main-red-age.js';
import { evictAll } from '../../../data/cache.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import { MainHealthRows } from './MainHealthRows.js';

vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const report: MainRedAgeV1 = {
  v: 1, generatedAt: '2026-11-02T12:00:00.000Z', known: true,
  repos: [
    { repo: 'o/one', state: 'red', redSince: '2026-11-02T10:00:00Z', redMinutes: 120, attempts: 2, currentJob: 'RQ-1' },
    { repo: 'o/two', state: 'red', redSince: null, redMinutes: null, attempts: null, currentJob: null },
    { repo: 'o/three', state: 'green', redSince: null, redMinutes: null, attempts: 1, currentJob: null },
    { repo: 'o/four', state: 'unknown', redSince: null, redMinutes: null, attempts: null, currentJob: null },
  ],
};

const serve = (data: MainRedAgeV1) =>
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));

beforeEach(() => { evictAll(); });
afterEach(() => { vi.unstubAllGlobals(); });

it('offers Tell the leaders on both red rows and opens the dialog with the selected row', async () => {
  serve(report);
  render(<MainHealthRows />);

  const list = within(await screen.findByRole('list', { name: 'Main health per repo' }));
  expect(list.getAllByRole('button')).toHaveLength(2);
  const first = list.getByRole('button', { name: 'Tell the leaders about main on o/one' });
  const second = list.getByRole('button', { name: 'Tell the leaders about main on o/two' });
  expect(first).toHaveTextContent('Tell the leaders');

  fireEvent.click(first);
  expect(openInterjectDialog).toHaveBeenNthCalledWith(1, { prefill: 'Re main on o/one: red 120 min, 2 attempts, fix job RQ-1. ' });
  fireEvent.click(second);
  expect(openInterjectDialog).toHaveBeenNthCalledWith(2, { prefill: 'Re main on o/two: red, attempts unknown. ' });
  expect(openInterjectDialog).toHaveBeenCalledTimes(2);
});

it('offers no button when the guardian state is unknown', async () => {
  serve({ ...report, known: false });
  render(<MainHealthRows />);

  expect(await screen.findByText('Unknown — the guardian state could not be read.')).toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
