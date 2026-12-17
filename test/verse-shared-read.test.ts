import { describe, expect, it, vi } from 'vitest';
import { sharedRead } from '../src/core/verse/shared-read.js';

describe('sharedRead', () => {
  it('shares one in-flight read, reuses it briefly after it settles, then reads again', async () => {
    let now = 0;
    let release: (value: number) => void = () => {};
    const read = vi.fn(() => new Promise<number>(resolve => { release = resolve; }));
    const shared = sharedRead(read, 5_000, () => now);
    const a = shared();
    now = 30_000; // a 30 s read: pulses during it join instead of piling up
    const b = shared();
    expect(b).toBe(a);
    expect(read).toHaveBeenCalledTimes(1);
    release(1);
    await a;
    now = 34_000;
    expect(shared()).toBe(a);
    now = 35_001;
    void shared();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('never reuses a failed read', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(2);
    const shared = sharedRead(read, 5_000, () => 0);
    await expect(shared()).rejects.toThrow('boom');
    await expect(shared()).resolves.toBe(2);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
