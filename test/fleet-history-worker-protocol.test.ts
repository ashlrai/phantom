/**
 * fleet-history-worker-protocol.test.ts — the one request shape the
 * fleet-history worker thread will run. Both sides of the thread call this
 * validator, so it is the boundary that keeps a malformed internal message
 * from selecting another operation or smuggling extra fields into
 * runScorecardHistoryMaintenance.
 */
import { describe, expect, it } from 'vitest';

import {
  FLEET_HISTORY_WORKER_KIND,
  FLEET_HISTORY_WORKER_MAX_LIMIT,
  normalizeFleetHistoryWorkerRequest,
} from '../src/core/verse/fleet-history-worker-protocol.js';

describe('normalizeFleetHistoryWorkerRequest', () => {
  it('returns exactly {snapshot, limit} for a scorecard request', () => {
    expect(FLEET_HISTORY_WORKER_KIND).toBe('scorecard');
    expect(normalizeFleetHistoryWorkerRequest('scorecard', { snapshot: true, limit: 30 })).toEqual({ snapshot: true, limit: 30 });
    expect(normalizeFleetHistoryWorkerRequest('scorecard', { limit: 1, snapshot: false })).toEqual({ snapshot: false, limit: 1 });
  });

  it('accepts the limit bounds and refuses one past either end', () => {
    expect(FLEET_HISTORY_WORKER_MAX_LIMIT).toBe(400);
    expect(normalizeFleetHistoryWorkerRequest('scorecard', { snapshot: false, limit: 400 }).limit).toBe(400);
    for (const limit of [0, 401, -1]) {
      expect(() => normalizeFleetHistoryWorkerRequest('scorecard', { snapshot: false, limit })).toThrow('invalid payload');
    }
  });

  it('refuses any other operation before looking at the payload', () => {
    for (const kind of ['history', 'Scorecard', '', null, undefined, 1]) {
      expect(() => normalizeFleetHistoryWorkerRequest(kind, { snapshot: true, limit: 10 })).toThrow('unsupported fleet-history operation');
    }
  });

  it('refuses a payload that is not a plain object', () => {
    for (const payload of [null, undefined, [], 'snapshot', 10, true]) {
      expect(() => normalizeFleetHistoryWorkerRequest('scorecard', payload)).toThrow('invalid payload');
    }
  });

  it('refuses extra fields, a missing field, or loosely typed values', () => {
    const bad: unknown[] = [
      { snapshot: true, limit: 10, path: '/etc' },
      { snapshot: true },
      { limit: 10 },
      { snapshot: 'true', limit: 10 },
      { snapshot: 1, limit: 10 },
      { snapshot: true, limit: '10' },
      { snapshot: true, limit: 10.5 },
      { snapshot: true, limit: Number.NaN },
      { snapshot: true, limit: Number.POSITIVE_INFINITY },
    ];
    for (const payload of bad) {
      expect(() => normalizeFleetHistoryWorkerRequest('scorecard', payload)).toThrow('invalid payload');
    }
  });

  it('does not hand back the caller\'s object', () => {
    const payload = { snapshot: true, limit: 5 };
    const normalized = normalizeFleetHistoryWorkerRequest('scorecard', payload);
    expect(normalized).not.toBe(payload);
    payload.limit = 999;
    expect(normalized.limit).toBe(5);
  });
});
