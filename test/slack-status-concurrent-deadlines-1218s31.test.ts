import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackStatus } from '../src/core/comms/slack-status-mcp.js';
import { readFleetSlackStatus } from '../src/mcp/fleet-slack-status.js';

const timeout = { status: 'unknown', reason: 'slack-status-timeout' };

afterEach(() => {
  vi.useRealTimers();
});

describe('concurrent Slack status deadlines', () => {
  it.each(['native', 'fleet'] as const)(
    'keeps %s success independent of overlapping timed-out reads',
    async successfulSurface => {
      vi.useFakeTimers();
      const report = { v: 1, marker: `synthetic-${successfulSurface}`, transport: { health: 'unknown' } };
      const lateReport = { v: 1, marker: 'synthetic-late' };
      let resolveSuccess!: (value: unknown) => void;
      let resolveLate!: (value: unknown) => void;
      const successReader = () => new Promise<unknown>(resolve => { resolveSuccess = resolve; });
      const lateReader = () => new Promise<unknown>(resolve => { resolveLate = resolve; });
      const neverReader = () => new Promise<unknown>(() => {});

      // Exercise both fleet signatures while swapping which surface succeeds.
      const never = successfulSurface === 'native'
        ? readFleetSlackStatus(neverReader, 10)
        : readCommsSlackStatus({ status: neverReader, timeoutMs: 10 });
      const success = successfulSurface === 'native'
        ? readCommsSlackStatus({ status: successReader, timeoutMs: 50 })
        : readFleetSlackStatus({ status: successReader, timeoutMs: 50 });
      const late = successfulSurface === 'native'
        ? readFleetSlackStatus({ status: lateReader, timeoutMs: 20 })
        : readFleetSlackStatus(lateReader, 20);

      await vi.advanceTimersByTimeAsync(10);
      await expect(never).resolves.toEqual(timeout);
      await vi.advanceTimersByTimeAsync(10);
      const lateResult = await late;
      expect(lateResult).toEqual(timeout);
      resolveSuccess(report);
      await expect(success).resolves.toBe(report);
      resolveLate(lateReport);
      await vi.advanceTimersByTimeAsync(50);
      expect(await late).toBe(lateResult);
      expect(lateResult).toEqual(timeout);
      expect(await never).toEqual(timeout);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
