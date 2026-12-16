import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { MainRedAgeV1 } from '../../../../core/fleet/main-red-age.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import { MainHealthRows } from './MainHealthRows.js';

const state = vi.hoisted(() => ({ data: undefined as MainRedAgeV1 | undefined }));
vi.mock('../../../data/hooks.js', () => ({ useQuery: () => state, useRefetch: () => () => {} }));
vi.mock('../shell/section-visibility.js', () => ({ usePollWhileVisible: () => {} }));
vi.mock('./interject-dialog-store.js', () => ({ openInterjectDialog: vi.fn() }));

const report: MainRedAgeV1 = {
  v: 1,
  generatedAt: '2026-01-01T00:12:00Z',
  known: true,
  repos: [
    {
      repo: 'fake-org/fake-red',
      state: 'red',
      redSince: '2026-01-01T00:00:00Z',
      redMinutes: 12,
      attempts: 2,
      currentJob: 'RQ-FAKE-FIX',
    },
    {
      repo: 'fake-org/fake-green',
      state: 'green',
      redSince: null,
      redMinutes: null,
      attempts: 0,
      currentJob: null,
    },
    {
      repo: 'fake-org/fake-unknown',
      state: 'unknown',
      redSince: null,
      redMinutes: null,
      attempts: null,
      currentJob: null,
    },
  ],
};

it('offers the button only on the red row and prefills the dialog', () => {
  state.data = report;
  render(<MainHealthRows />);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  const button = screen.getByRole('button', { name: 'Tell the leaders about main on fake-org/fake-red' });
  expect(button).toHaveTextContent('Tell the leaders');
  fireEvent.click(button);
  expect(openInterjectDialog).toHaveBeenCalledExactlyOnceWith({
    prefill: 'Re main on fake-org/fake-red: red 12 min, 2 attempts, fix job RQ-FAKE-FIX. ',
  });
});

it('offers no button when the report is unknown', () => {
  state.data = { ...report, known: false, repos: [] };
  render(<MainHealthRows />);
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});
