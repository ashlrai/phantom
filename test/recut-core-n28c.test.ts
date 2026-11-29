import { describe, expect, it } from 'vitest';
import { formatRuntimeLine } from '../src/core/agents/owner-status-runtime-line.js';
import type { RuntimeIdentity } from '../src/core/fleet/runtime-identity.js';

const now = new Date('2026-01-01T00:00:00.000Z');

describe('owner status fleet-state clock boundary', () => {
  it.each([
    { offsetMs: -1, freshness: '0s old' },
    { offsetMs: 0, freshness: '0s old' },
    { offsetMs: 1, freshness: 'unknown' },
  ])('renders $freshness for an mtime offset of $offsetMs ms', ({ offsetMs, freshness }) => {
    const identity: RuntimeIdentity = {
      host: 'test-host',
      platform: 'test-platform',
      asOf: now.toISOString(),
      installedVersion: '1.0.0',
      sourceVersion: '1.0.0',
      versionDrift: false,
      fleetState: {
        path: 'test-state.json',
        mtime: new Date(now.getTime() + offsetMs).toISOString(),
        ageSeconds: 42,
        stale: false,
      },
      tailnetName: 'test-tailnet',
      reasons: [],
    };

    expect(formatRuntimeLine(identity, null, now)).toContain(`fleet state ${freshness} ·`);
  });
});
