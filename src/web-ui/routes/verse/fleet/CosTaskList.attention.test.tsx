import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CosTaskList } from './CosTaskList.js';
import { openInterjectDialog } from './interject-dialog-store.js';

vi.mock('./interject-dialog-store.js', async importOriginal => ({ ...(await importOriginal<typeof import('./interject-dialog-store.js')>()), openInterjectDialog: vi.fn() }));

const id = (n: number) => `cos-${'0'.repeat(31)}${n}`;
const base = { channel: 'telegram', needsYou: false, delivery: null, hasDraft: false };
const tasks = [
  { ...base, id: id(1), jobStatus: 'DONE', delivery: 'sent', request: 'Sent one' },
  { ...base, id: id(2), jobStatus: 'RUNNING', request: 'Running one' },
  { ...base, id: id(3), jobStatus: 'BLOCKED', request: 'Blocked one' },
  { ...base, id: id(4), jobStatus: 'DONE', delivery: 'uncertain', request: 'Uncertain one' },
  { ...base, id: id(5), jobStatus: 'READY', needsYou: true, hasDraft: true, request: 'Approve one' },
];
function stub() {
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => String(url).includes('/cos/list') ? Response.json({ tasks }) : Response.json({}, { status: 404 })));
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.mocked(openInterjectDialog).mockClear(); });

it('orders by attention and counts in the heading', async () => {
  stub(); render(<CosTaskList />);
  await screen.findByRole('heading', { name: 'Tasks · 1 need you · 1 blocked · 1 delivery uncertain' });
  const rows = screen.getAllByRole('button', { expanded: false }).map(b => b.textContent);
  expect(rows).toEqual(['Approve oneTelegramNeeds your approval', 'Blocked oneTelegramBlocked', 'Uncertain oneTelegramDelivery uncertain',
    'Running oneTelegramWorking', 'Sent oneTelegramSent']);
});
it('shows Tell only on attention rows and opens the prefilled dialog without toggling the card', async () => {
  stub(); render(<CosTaskList />);
  await screen.findByText('Blocked one');
  expect(screen.getAllByRole('button', { name: /^Tell the leaders about task/ })).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Tell the leaders about task Blocked one' }));
  expect(openInterjectDialog).toHaveBeenCalledWith({ prefill: `Re task ${id(3)} (Telegram): Blocked. Request: "Blocked one". ` });
  expect(screen.queryAllByRole('button', { expanded: true })).toHaveLength(0);
});
