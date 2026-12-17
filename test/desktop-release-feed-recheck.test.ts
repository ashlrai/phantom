import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error untyped .mjs script
import { awaitPublishedFeed } from '../scripts/publish-desktop-release.mjs';
// @ts-expect-error untyped .mjs script
import { nativeBuildTimeoutMs, buildTrackedDesktopBundle } from '../scripts/finalize-desktop-update.mjs';

const want = Buffer.from('{"version":"4.0.6"}');
const stale = Buffer.from('{"version":"4.0.5"}');

function clock() {
  let t = 1_000;
  return { now: () => t, sleep: vi.fn(async (ms: number) => { t += ms; }) };
}

describe('awaitPublishedFeed', () => {
  it('matches on the first read without sleeping', async () => {
    const c = clock(), read = vi.fn(async () => want);
    await awaitPublishedFeed({ read, expected: want, ...c });
    expect(read).toHaveBeenCalledTimes(1);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it('matches after lagged reads, sleeping 15 s between them', async () => {
    const c = clock(); let n = 0;
    const read = vi.fn(async () => (++n > 12 ? want : stale));
    await awaitPublishedFeed({ read, expected: want, ...c });
    expect(read).toHaveBeenCalledTimes(13);
    expect(c.sleep).toHaveBeenCalledTimes(12);
    expect(c.sleep).toHaveBeenCalledWith(15_000);
  });

  it('fails with the original message once 5 minutes elapse', async () => {
    const c = clock(), read = vi.fn(async () => stale);
    await expect(awaitPublishedFeed({ read, expected: want, ...c })).rejects.toThrow('published discovery feed differs');
    expect(read).toHaveBeenCalledTimes(21);
    expect(c.sleep).toHaveBeenCalledTimes(20);
  });

  it('still requires exact bytes (a prefix does not match)', async () => {
    const c = clock();
    await expect(awaitPublishedFeed({ read: async () => Buffer.concat([want, Buffer.from('\n')]), expected: want, ...c })).rejects.toThrow();
  });
});

describe('nativeBuildTimeoutMs', () => {
  const base = 30 * 60_000;
  it('never goes under 30 min', () => {
    expect(nativeBuildTimeoutMs(0, 10)).toBe(base);
    expect(nativeBuildTimeoutMs(5, 10)).toBe(base);
  });
  it('scales with load per cpu', () => expect(nativeBuildTimeoutMs(20, 10)).toBe(2 * base));
  it('never exceeds 90 min', () => {
    expect(nativeBuildTimeoutMs(100, 10)).toBe(3 * base);
    expect(nativeBuildTimeoutMs(1e9, 1)).toBe(3 * base);
  });
  it('falls back to base for bad inputs', () => {
    expect(nativeBuildTimeoutMs(NaN, 10)).toBe(base);
    expect(nativeBuildTimeoutMs(5, 0)).toBe(base);
  });
});
