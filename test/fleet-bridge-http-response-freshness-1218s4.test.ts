import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROCESS_SNAPSHOT_MAX_AGE_MS as MAX } from '../src/core/fleet/claim-execution-evidence.js';
import { BRIDGE_CHECK_TIMEOUT_MS, createFleetBridgeCheckApi, VERSE_FLEET_BRIDGE_CHECK_PATH as PATH } from '../src/core/verse/fleet-bridge-check-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const T = Date.parse('2026-12-18T01:00:00Z');
const ready = (time: number) => ({ verdict: 'READY', asOf: new Date(time).toISOString(), missing: [] });

async function call(read: () => unknown, now: () => Date) {
  const bodies: string[] = [];
  let status = 0;
  const res = { writeHead(code: number) { status = code; return this; }, end(body: string) { bodies.push(body); } } as unknown as ServerResponse;
  const api = createFleetBridgeCheckApi({ read, now });
  await api({} as VerseApiContext, { url: PATH } as IncomingMessage, res, PATH, 'GET');
  return { status, bodies, body: JSON.parse(bodies[0]) };
}

afterEach(() => vi.useRealTimers());

describe('bridge HTTP response freshness', () => {
  it.each([0, MAX])('passes READY at age %s', async age => {
    const check = ready(T - age);
    expect((await call(() => check, () => new Date(T))).body).toEqual({ v: 1, authority: 'none', check });
  });

  it('preserves a fresh BLOCKED verdict', async () => {
    const check = { verdict: 'BLOCKED', asOf: new Date(T).toISOString(), missing: ['claims'], reason: 'unavailable' };
    expect((await call(() => check, () => new Date(T))).body).toEqual({ v: 1, authority: 'none', check });
  });

  it.each([
    ready(T - MAX - 1), ready(T + 1), { verdict: 'READY', missing: [] },
    { verdict: 'READY', asOf: 'invalid-private-stamp', missing: [] }, null,
    { verdict: 'UNKNOWN', asOf: new Date(T).toISOString(), missing: [] },
    { verdict: 'READY', asOf: new Date(T).toISOString(), missing: ['claims'] },
  ])('blocks invalid evidence %#', async check => {
    const result = await call(() => check, () => new Date(T));
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ v: 1, authority: 'none', check: {
      verdict: 'BLOCKED', asOf: new Date(T).toISOString(), missing: ['bridge-check'], reason: 'bridge-check-invalid-evidence',
    } });
    expect(result.bodies[0]).not.toContain('invalid-private-stamp');
  });

  it('samples the clock after the reader settles', async () => {
    let clock = T;
    let resolve!: (value: unknown) => void;
    const pending = call(() => new Promise(r => { resolve = r; }), () => new Date(clock));
    await Promise.resolve();
    clock += MAX + 1;
    resolve(ready(T));
    expect((await pending).body.check.reason).toBe('bridge-check-invalid-evidence');
  });

  it.each(['resolve', 'reject'] as const)('does not respond again after late %s', async action => {
    vi.useFakeTimers();
    let settle!: (value?: unknown) => void;
    const pending = call(() => new Promise((resolve, reject) => { settle = action === 'resolve' ? resolve : reject; }), () => new Date(T));
    await vi.advanceTimersByTimeAsync(BRIDGE_CHECK_TIMEOUT_MS);
    const result = await pending;
    settle(action === 'resolve' ? ready(T) : new Error('private'));
    await vi.runAllTimersAsync();
    expect(result.bodies).toHaveLength(1);
    expect(result.body.check.reason).toBe('bridge-check-reader-failed');
  });
});
