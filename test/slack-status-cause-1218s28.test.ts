import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackStatus } from '../src/core/comms/slack-status-mcp.js';
import { readFleetSlackStatus } from '../src/mcp/fleet-slack-status.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('slack status cause regression [1218s28]', () => {
  it('treats provider Error("timeout") rejections as unavailable on both readers', async () => {
    vi.useFakeTimers();
    const source = () => Promise.reject(new Error('timeout'));

    await expect(readCommsSlackStatus({ status: source, timeoutMs: 50 })).resolves.toEqual({
      status: 'unknown', reason: 'slack-status-unavailable',
    });
    await expect(readFleetSlackStatus({ status: source, timeoutMs: 50 })).resolves.toEqual({
      status: 'unknown', reason: 'slack-status-unavailable',
    });

    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('contains synchronous throws as unavailable on both readers', async () => {
    vi.useFakeTimers();
    const source = () => { throw new Error('timeout'); };

    await expect(readCommsSlackStatus({ status: source, timeoutMs: 50 })).resolves.toEqual({
      status: 'unknown', reason: 'slack-status-unavailable',
    });
    await expect(readFleetSlackStatus(source, 50)).resolves.toEqual({
      status: 'unknown', reason: 'slack-status-unavailable',
    });

    await vi.runAllTimersAsync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports only its own expired deadline as timeout on both readers', async () => {
    vi.useFakeTimers();
    const source = () => new Promise(() => {});

    const native = readCommsSlackStatus({ status: source, timeoutMs: 25 });
    const fleet = readFleetSlackStatus(source, 25);
    await vi.advanceTimersByTimeAsync(25);

    await expect(native).resolves.toEqual({ status: 'unknown', reason: 'slack-status-timeout' });
    await expect(fleet).resolves.toEqual({ status: 'unknown', reason: 'slack-status-timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns resolved reports unchanged and clears timers even after a late rejection', async () => {
    vi.useFakeTimers();
    const report = { v: 1, marker: 'ok' };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLate: ((reason?: unknown) => void) | undefined;
      const source = () => new Promise<typeof report>((resolve, reject) => {
        rejectLate = reject;
        setTimeout(() => resolve(report), 10);
      });

      const native = readCommsSlackStatus({ status: source, timeoutMs: 50 });
      const fleet = readFleetSlackStatus({ status: source, timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(10);

      await expect(native).resolves.toBe(report);
      await expect(fleet).resolves.toBe(report);
      expect(vi.getTimerCount()).toBe(0);

      rejectLate?.(new Error('late timeout'));
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
