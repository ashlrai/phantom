import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { evictAll } from '../../../data/cache.js';
import { InterjectDialog } from './InterjectDialog.js';
import { closeInterjectDialog, openInterjectDialog } from './interject-dialog-store.js';
import { clearInterjectDraft, saveInterjectDraft } from './interject-draft.js';

const stubInboxFetch = () => vi.fn(async (_path: string, options: RequestInit) =>
  Response.json(options.method === 'GET' ? { inbox: [] } : { ok: true, at: '2026-10-31T00:52:00Z' }));

beforeEach(() => { evictAll(); clearInterjectDraft(); sessionStorage.clear(); vi.stubGlobal('fetch', stubInboxFetch()); });
afterEach(() => { evictAll(); act(closeInterjectDialog); clearInterjectDraft(); clearMutationToken(); vi.unstubAllGlobals(); });

it('restores unsent text on reopen after Escape with caret at end and hides status when cleared', async () => {
  const user = userEvent.setup();
  render(<StrictMode><InterjectDialog /></StrictMode>);
  act(openInterjectDialog);
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Hold deploy until green');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  act(openInterjectDialog);
  const textarea = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
  await waitFor(() => expect(textarea).toHaveValue('Hold deploy until green'));
  expect(textarea.selectionStart).toBe('Hold deploy until green'.length);
  expect(textarea.selectionEnd).toBe('Hold deploy until green'.length);
  expect(screen.getByRole('status')).toHaveTextContent('Draft restored');
  await user.clear(textarea);
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
});

it('discards the draft, refocuses the textarea, and keeps the next reopen empty', async () => {
  const user = userEvent.setup();
  render(<InterjectDialog />);
  act(openInterjectDialog);
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Unsent note');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  act(openInterjectDialog);
  const textarea = screen.getByRole('textbox', { name: 'Message' });
  await waitFor(() => expect(textarea).toHaveValue('Unsent note'));
  await user.click(screen.getByRole('button', { name: 'Discard draft' }));
  expect(textarea).toHaveValue('');
  expect(textarea).toHaveFocus();
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
  act(closeInterjectDialog);
  act(openInterjectDialog);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
});

it('clears the draft after a successful send so reopen is empty', async () => {
  setMutationToken('a'.repeat(64));
  const user = userEvent.setup();
  saveInterjectDraft('Ship this fix');
  render(<InterjectDialog />);
  act(openInterjectDialog);
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Ship this fix'));
  await user.click(screen.getByRole('button', { name: /Send/ }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Landed at/));
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
  act(closeInterjectDialog);
  act(openInterjectDialog);
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('');
});

it('shows a prefill instead of the draft and keeps the draft untouched', async () => {
  saveInterjectDraft('Saved earlier');
  render(<StrictMode><InterjectDialog /></StrictMode>);
  act(() => openInterjectDialog({ prefill: 'Re RQ-PHX-FOO: ' }));
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Re RQ-PHX-FOO: '));
  expect(screen.queryByText('Draft restored')).not.toBeInTheDocument();
  act(closeInterjectDialog);
  act(openInterjectDialog);
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Saved earlier'));
  expect(screen.getByRole('status')).toHaveTextContent('Draft restored');
});
