import { afterEach, expect, it, vi } from 'vitest';
import { formatBridgeCheckReply } from '../src/core/fleet/bridge-check-reply.js';
import { readFleetBridgeCheck } from '../src/mcp/fleet-bridge-check.js';

afterEach(() => vi.useRealTimers());

it.each(['resolve', 'reject'] as const)('isolates overlapping readers and recovers after a late %s', async late => {
  vi.useFakeTimers();
  const at = Date.parse('2024-11-13T12:00:00.000Z');
  const stamp = (offset: number) => new Date(at + offset).toISOString();
  let settle!: (value: unknown) => void;
  let fail!: (reason: Error) => void;
  const stalled = new Promise<unknown>((resolve, reject) => { settle = resolve; fail = reject; });
  const readers = (host: string, count: number, offset: number, runtime = Promise.resolve<unknown>({
    host, asOf: stamp(offset), lastFleetStateRead: { ageSeconds: 1 },
  })) => ({
    runtime: vi.fn(() => runtime),
    claims: vi.fn(() => ({ state: 'known', asOf: stamp(offset), claims: Array.from({ length: count }, (_, i) => ({
      id: `${host}-${i}`, repo: 'fake/repo', task: 'fake-task', agent: host,
      claimedAt: stamp(offset - 1000), expiresAt: stamp(offset + 60000), expiresInSeconds: 60,
    })) })),
    peers: vi.fn(() => ({ status: 'ok', asOf: stamp(offset), marker: host })),
    now: () => at + offset,
    deadlineMs: 100,
  });
  const a = readers('host-a', 1, 0, stalled);
  const b = readers('host-b', 2, 1000);
  let aFinished = false;
  const pendingA = readFleetBridgeCheck(a).then(value => { aFinished = true; return value; });
  const resultB = await readFleetBridgeCheck(b);
  expect(aFinished).toBe(false);
  expect(resultB).toMatchObject({ verdict: 'READY', asOf: stamp(1000), missing: [],
    runtime: { host: 'host-b' }, claims: { live: 2 }, peers: { marker: 'host-b' } });
  await vi.advanceTimersByTimeAsync(100);
  const resultA = await pendingA;
  expect(resultA).toMatchObject({ verdict: 'BLOCKED', asOf: stamp(0), missing: ['runtime'],
    runtime: { status: 'unavailable', reason: 'runtime-reader-timeout' },
    claims: { live: 1 }, peers: { marker: 'host-a' } });
  expect(resultA.runtime).not.toHaveProperty('host');
  const before = JSON.stringify([resultA, resultB]);
  if (late === 'resolve') settle({ host: 'late-host', lastFleetStateRead: { ageSeconds: 0 } });
  else fail(new Error('late synthetic failure'));
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.stringify([resultA, resultB])).toBe(before);
  const c = readers('host-c', 3, 2000);
  const resultC = await readFleetBridgeCheck(c);
  expect(resultC).toMatchObject({ verdict: 'READY', asOf: stamp(2000), missing: [],
    runtime: { host: 'host-c' }, claims: { live: 3 }, peers: { marker: 'host-c' } });
  for (const reader of [a, b, c]) {
    expect(reader.runtime).toHaveBeenCalledOnce();
    expect(reader.claims).toHaveBeenCalledOnce();
    expect(reader.peers).toHaveBeenCalledOnce();
  }
  for (const result of [resultA, resultB, resultC]) {
    const reply = formatBridgeCheckReply(result, new Date(at));
    expect(reply).toContain(`Bridge: ${result.verdict}`);
    expect(reply).toContain('Reachability only; this is not an assignment or claim.');
    expect(reply).not.toMatch(/\b(?:ASSIGNED|RUNNING|VERIFIED)\b/);
  }
  expect(formatBridgeCheckReply(resultA, new Date(at))).not.toContain('host-b');
  expect(formatBridgeCheckReply(resultB, new Date(at))).toContain('host-b');
  expect(vi.getTimerCount()).toBe(0);
});
