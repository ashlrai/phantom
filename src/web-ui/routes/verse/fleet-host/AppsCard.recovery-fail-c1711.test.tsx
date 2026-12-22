import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { evictAll } from '../../../data/cache.js';
import { clearMutationToken, setMutationToken } from '../../../data/auth-store.js';
import { AppsCard } from './AppsCard.js';

const at = '2026-11-02T00:00:00Z';
const STALE = 'Recovery status could not refresh. Showing the last reading.';
type Recovery = () => Response | Promise<Response>;
beforeEach(() => { evictAll(); setMutationToken('a'.repeat(64)); });
afterEach(() => { clearMutationToken(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function serve(recovery: { current: Recovery }) {
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ app: 'Codex', action: 'ensure', outcome: 'launched' });
    if (String(url).endsWith('/recovery')) return recovery.current();
    return Response.json({ v: 1, generatedAt: at, available: true, apps: [{ app: 'Codex', running: false, checkedAt: at }] });
  });
  vi.stubGlobal('fetch', fetcher); return fetcher;
}
const posts = (f: ReturnType<typeof serve>) => f.mock.calls.filter(([, init]) => init?.method === 'POST');
const good = () => Response.json({ v: 1, apps: [{ app: 'Codex', at: Date.now() - 120_000, outcome: 'failed' }] });

it.each([
  ['a thrown fetch', () => { throw new Error('unavailable'); }],
  ['a 500', () => new Response('x', { status: 500 })],
] as const)('says recovery unknown when the first read is %s', async (_name, fail) => {
  const f = serve({ current: fail }); render(<AppsCard visible />);
  expect(await screen.findByText('recovery unknown')).toHaveAttribute('data-tone', 'muted');
  expect(screen.queryByText('no recovery recorded')).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry recovery/ })).toBeNull();
  expect(posts(f)).toHaveLength(0);
});

it('still says no recovery recorded for a 404', async () => {
  serve({ current: () => new Response('x', { status: 404 }) }); render(<AppsCard visible />);
  expect(await screen.findByText('no recovery recorded')).toBeInTheDocument();
  expect(screen.queryByText('recovery unknown')).toBeNull();
});

it('keeps the last reading but drops Retry when a refresh fails', async () => {
  const recovery = { current: good as Recovery };
  const f = serve(recovery);
  // Fake timers go in before render so the 60 s recovery poll registers on the fake clock.
  vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'], shouldAdvanceTime: true });
  try {
    render(<AppsCard visible />);
    expect(await screen.findByRole('button', { name: 'Retry recovery Codex' })).toBeInTheDocument();
    recovery.current = () => new Response('x', { status: 500 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await screen.findByText(STALE)).toHaveAttribute('role', 'status');
  } finally { vi.useRealTimers(); }
  expect(screen.getByText(/recovery failed · /)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Retry recovery/ })).toBeNull();
  expect(screen.queryByText('recovery unknown')).toBeNull();
  expect(posts(f)).toHaveLength(0);
});
