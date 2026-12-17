import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evictAll } from '../../../data/cache.js';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { InterjectDialog } from './InterjectDialog.js';
import { closeInterjectDialog, openInterjectDialog } from './interject-dialog-store.js';

const token = 'a'.repeat(64);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const at = '2026-10-31T00:52:00Z';

beforeEach(() => { evictAll(); setMutationToken(token); });
afterEach(() => { vi.useRealTimers(); act(closeInterjectDialog); clearMutationToken(); vi.unstubAllGlobals(); });

async function send(post: Response) {
  vi.stubGlobal('fetch', vi.fn(async (_path: string, options: RequestInit) => options.method === 'GET' ? json({ inbox: [] }) : post));
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  render(<InterjectDialog />);
  act(openInterjectDialog);
  const textarea = await screen.findByRole('textbox', { name: 'Message' });
  await user.type(textarea, 'Hello fleet');
  await user.click(screen.getByRole('button', { name: /Send/ }));
  return { textarea };
}

describe('interject dialog outcomes', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });

  it('says a duplicate added nothing new', async () => {
    await send(json({ ok: true, at, accepted: false, duplicate: true }, 200));
    expect(await screen.findByText(/Already in the inbox/)).toBeInTheDocument();
  });

  it('shows a command reply and stays open', async () => {
    await send(json({ ok: true, at, accepted: true, duplicate: false, command: { status: 'done', reply: 'Stopped RQ-PHX-FAKEJOB1.' } }, 201));
    expect(await screen.findByText('Stopped RQ-PHX-FAKEJOB1.')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('shows an inbox refusal and keeps the text', async () => {
    const { textarea } = await send(json({ code: 'INBOX_REFUSED', reason: 'flag-only', error: 'Flag-only messages are not accepted.' }, 422));
    expect(await screen.findByRole('alert')).toHaveTextContent('The inbox refused this message');
    expect(textarea).toHaveValue('Hello fleet');
  });
});
