import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCommsSlackMap } from '../src/core/comms/slack-map-mcp.js';
import { readFleetSlackMap } from '../src/mcp/fleet-slack-map.js';

const timeout = { status: 'unknown', reason: 'slack-map-timeout' };

afterEach(() => {
  vi.useRealTimers();
});

describe('concurrent Slack map deadlines', () => {
  it.each(['native', 'fleet'] as const)(
    'keeps %s mapping independent of overlapping timed-out reads',
    async successfulSurface => {
      vi.useFakeTimers();
      const neverInput = { topic: 'fake-never', snapshot: { conversation: { id: 'C-NEVER' }, members: [{ id: 'U-NEVER' }] } };
      const successInput = { topic: 'fake-success', snapshot: { conversation: { id: 'C-SUCCESS' }, members: [{ id: 'U-SUCCESS' }] } };
      const lateInput = { topic: 'fake-late', snapshot: { conversation: { id: 'C-LATE' }, members: [{ id: 'U-LATE' }] } };
      const report = { route: { topic: 'fake-success', channel: 'C-SUCCESS' } };
      const lateReport = { route: { topic: 'fake-late', channel: 'C-LATE' } };
      let resolveSuccess!: (value: unknown) => void;
      let resolveLate!: (value: unknown) => void;
      const successReader = vi.fn(() => new Promise<unknown>(resolve => { resolveSuccess = resolve; }));
      const lateReader = vi.fn(() => new Promise<unknown>(resolve => { resolveLate = resolve; }));
      const neverReader = vi.fn(() => new Promise<unknown>(() => {}));

      const never = successfulSurface === 'native'
        ? readFleetSlackMap(neverInput, neverReader, 10)
        : readCommsSlackMap(neverInput, { map: neverReader, timeoutMs: 10 });
      const success = successfulSurface === 'native'
        ? readCommsSlackMap(successInput, { map: successReader, timeoutMs: 50 })
        : readFleetSlackMap(successInput, { map: successReader, timeoutMs: 50 });
      const late = successfulSurface === 'native'
        ? readFleetSlackMap(lateInput, { map: lateReader, timeoutMs: 20 })
        : readFleetSlackMap(lateInput, lateReader, 20);

      expect(neverReader).toHaveBeenCalledExactlyOnceWith(neverInput);
      expect(successReader).toHaveBeenCalledExactlyOnceWith(successInput);
      expect(lateReader).toHaveBeenCalledExactlyOnceWith(lateInput);
      await vi.advanceTimersByTimeAsync(10);
      const neverResult = await never;
      expect(neverResult).toEqual(timeout);
      await vi.advanceTimersByTimeAsync(10);
      const lateResult = await late;
      expect(lateResult).toEqual(timeout);
      resolveSuccess(report);
      await expect(success).resolves.toBe(report);
      resolveLate(lateReport);
      await vi.advanceTimersByTimeAsync(50);
      expect(await late).toBe(lateResult);
      expect(lateResult).toEqual(timeout);
      expect(await never).toBe(neverResult);
      expect(neverResult).toEqual(timeout);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
