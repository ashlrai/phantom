import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { evict } from '../../../data/cache.js';
import { InterjectDialog } from './InterjectDialog.js';
import { closeInterjectDialog, openInterjectDialog } from './interject-dialog-store.js';
import { inboxTailQuery } from './interject-queries.js';

afterEach(() => {
  act(closeInterjectDialog);
  clearMutationToken();
  evict(inboxTailQuery.key);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function stub(passAgeSeconds: number, inbox: Array<{ at: string; source: string; text: string }>) {
  const now = Date.now();
  const fetcher = vi.fn((path: string) => Promise.resolve(Response.json(path.endsWith('/inbox')
    ? { ok: true, at: new Date(now).toISOString() }
    : { generatedAt: new Date(now).toISOString(), leaders: [{ label: 'claude', ageSeconds: passAgeSeconds }], inbox })));
  vi.stubGlobal('fetch', fetcher);
  return { now, fetcher };
}

const rowAgo = (now: number, min: number) => ({ at: new Date(now - min * 60_000).toISOString(), source: 'web', text: 'Please check the fake queue' });

it('shows the last message and the waiting sentence when no pass has run since', async () => {
  const now = Date.now();
  stub(600, [rowAgo(now, 2)]);
  render(<InterjectDialog />);
  act(openInterjectDialog);
  const line = await screen.findByTestId('interject-last-sent');
  expect(line).toHaveTextContent('"Please check the fake queue"');
  expect(line).toHaveTextContent('no leader pass since, so it has not been read yet');
  expect(line).toHaveTextContent('Sending it again will not make it read sooner.');
});

it('omits the waiting sentence once a pass has run since', async () => {
  const now = Date.now();
  stub(60, [rowAgo(now, 10)]);
  render(<InterjectDialog />);
  act(openInterjectDialog);
  const line = await screen.findByTestId('interject-last-sent');
  expect(line).toHaveTextContent('a leader pass has run since');
  expect(line).not.toHaveTextContent('will not make it read sooner');
});

it('renders no line for an empty inbox and still sends', async () => {
  const { fetcher } = stub(300, []);
  setMutationToken('a'.repeat(64));
  render(<InterjectDialog />);
  act(openInterjectDialog);
  await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/last pass 5 min ago/));
  expect(screen.queryByTestId('interject-last-sent')).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), { target: { value: 'Another fake note' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send/ })); });
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/^Landed at/));
  expect(fetcher.mock.calls.filter(([p]) => String(p).endsWith('/inbox'))).toHaveLength(1);
});
