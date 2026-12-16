import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../components/primitives/Toast.js';
import { openInterjectDialog } from '../fleet/interject-dialog-store.js';
import { UpdateStatusRow } from '../sections/UpdateStatusRow.js';

const native = vi.hoisted(() => ({ state: null as unknown }));
vi.mock('../../../data/hooks.js', () => ({
  useQuery: (query: { key: string }) => query.key === 'verse-fleet-workers'
    ? { status: 'success', data: { workers: [], sources: { workers: 'healthy' } } }
    : { status: 'success', data: { behind: 0, canFastForward: true, dirty: false } },
  useRefetch: () => () => {}, useRefresh: () => () => {},
}));
vi.mock('../../../app/desktop-updates.js', () => ({
  useDesktopUpdates: () => native.state, refreshDesktopUpdates: vi.fn(),
}));
vi.mock('../fleet/interject-dialog-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fleet/interject-dialog-store.js')>()), openInterjectDialog: vi.fn(),
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('opens the interject box prefilled when the update failed', () => {
  native.state = { phase: 'failed', version: '9.9.9', reason: 'artifact-mismatch' };
  render(<ToastProvider><UpdateStatusRow /></ToastProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about this update' }));
  expect(openInterjectDialog).toHaveBeenCalledTimes(1);
  const prefill = vi.mocked(openInterjectDialog).mock.calls[0]![0]!.prefill!;
  expect(prefill).toMatch(/^Phantom self-update failed: The downloaded bytes did not match the signed release\. Installation stays on hold\. Running \S+, target 9\.9\.9\. $/);
});

it('hides the button when the update is current', () => {
  native.state = { phase: 'current', version: null, reason: null };
  render(<ToastProvider><UpdateStatusRow /></ToastProvider>);
  expect(screen.queryByRole('button', { name: 'Tell the leaders about this update' })).toBeNull();
});
