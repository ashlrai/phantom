/**
 * usePollRefetch: a pulse faster than the read it refreshes must not starve
 * it. Fleet › Compute pulsed every 4.5 s against a ~5.7 s session read; with
 * useRefetch each pulse superseded the running read and its response was
 * dropped, so the pane never left "loading". A poll now joins the read in
 * flight and the response lands.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evictAll, getQuerySnapshot } from './cache.js';
import { usePollRefetch, useRefetch } from './hooks.js';
import type { QueryDef } from './queries.js';

afterEach(() => { cleanup(); evictAll(); vi.useRealTimers(); });

function slowDef(key: string) {
  const resolvers: Array<(value: string) => void> = [];
  const fetch = vi.fn(() => new Promise<string>(resolve => { resolvers.push(resolve); }));
  return { def: { key, fetch } as QueryDef<string>, fetch, resolvers };
}

function Probe({ hook, onReady }: { hook: () => void; onReady: (poll: () => void) => void }) {
  onReady(hook);
  return null;
}

describe('usePollRefetch', () => {
  it('joins the read in flight, so a slow response still lands', async () => {
    vi.useFakeTimers();
    const { def, fetch, resolvers } = slowDef('slow-poll');
    let poll: () => void = () => {};
    function Host() { const p = usePollRefetch(def); return <Probe hook={p} onReady={value => { poll = value; }} />; }
    render(<Host />);
    act(() => { poll(); });
    // Three pulses while the first read is still running (4.5 s apart).
    for (let i = 0; i < 3; i += 1) { await act(async () => { vi.advanceTimersByTime(4_500); poll(); }); }
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => { resolvers[0]!('reading'); await Promise.resolve(); });
    expect(getQuerySnapshot<string>('slow-poll')).toMatchObject({ status: 'success', data: 'reading' });
  });

  it('documents why: useRefetch supersedes a read older than its join window and drops its response', async () => {
    vi.useFakeTimers();
    const { def, fetch, resolvers } = slowDef('slow-refetch');
    let refetch: () => void = () => {};
    function Host() { const r = useRefetch(def); return <Probe hook={r} onReady={value => { refetch = value; }} />; }
    render(<Host />);
    act(() => { refetch(); });
    await act(async () => { vi.advanceTimersByTime(4_500); refetch(); });
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => { resolvers[0]!('old'); await Promise.resolve(); });
    expect(getQuerySnapshot<string>('slow-refetch').data).toBeUndefined();
  });
});
