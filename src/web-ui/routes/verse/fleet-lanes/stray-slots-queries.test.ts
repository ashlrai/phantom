/**
 * stray-slots-queries.test.ts — the stray-slot read both Lanes and Needs-you
 * share: only a well-formed v1 report reaches the UI, a build without the
 * route (404) reads as "no evidence" (null), and every other failure throws
 * so the pane shows an error instead of a quiet "no strays".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiGet = vi.fn();

vi.mock('../../../data/client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../data/client.js')>(),
  apiGet: (...args: unknown[]) => apiGet(...args),
}));

import { ApiError } from '../../../data/client.js';
import { isStraySlotsV1, straySlotsQuery } from './stray-slots-queries.js';

const report = () => ({
  v: 1,
  generatedAt: '2026-12-21T23:00:00.000Z',
  source: 'ok',
  lanes: [
    { lane: 'claude', slotsLost: 2, strays: [{ job: 'RQ-A', pid: 4242, ageSeconds: 90 }, { job: 'RQ-B', pid: 7, ageSeconds: null }] },
    { lane: 'devin', slotsLost: 0, strays: [] },
  ],
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('isStraySlotsV1', () => {
  it('accepts a full report, an unavailable source, and an empty lane list', () => {
    expect(isStraySlotsV1(report())).toBe(true);
    expect(isStraySlotsV1({ ...report(), source: 'unavailable', lanes: [] })).toBe(true);
  });

  it('rejects a wrong version, a bad timestamp or an unknown source', () => {
    expect(isStraySlotsV1({ ...report(), v: 2 })).toBe(false);
    expect(isStraySlotsV1({ ...report(), generatedAt: 'yesterday' })).toBe(false);
    expect(isStraySlotsV1({ ...report(), source: 'partial' })).toBe(false);
    expect(isStraySlotsV1({ ...report(), lanes: {} })).toBe(false);
    for (const value of [null, undefined, [], 'report', 1]) expect(isStraySlotsV1(value)).toBe(false);
  });

  it('rejects a lane without a name or with a non-count slotsLost', () => {
    const lane = (patch: Record<string, unknown>) => ({ ...report(), lanes: [{ lane: 'claude', slotsLost: 1, strays: [], ...patch }] });
    expect(isStraySlotsV1(lane({ lane: '' }))).toBe(false);
    expect(isStraySlotsV1(lane({ slotsLost: -1 }))).toBe(false);
    expect(isStraySlotsV1(lane({ slotsLost: 1.5 }))).toBe(false);
    expect(isStraySlotsV1(lane({ strays: null }))).toBe(false);
  });

  it('rejects a stray without a job, without a live pid, or with a bad age', () => {
    const stray = (patch: Record<string, unknown>) => ({
      ...report(), lanes: [{ lane: 'claude', slotsLost: 1, strays: [{ job: 'RQ-A', pid: 4242, ageSeconds: 3, ...patch }] }],
    });
    expect(isStraySlotsV1(stray({ job: '' }))).toBe(false);
    expect(isStraySlotsV1(stray({ pid: 0 }))).toBe(false);
    expect(isStraySlotsV1(stray({ pid: '4242' }))).toBe(false);
    expect(isStraySlotsV1(stray({ ageSeconds: -5 }))).toBe(false);
    expect(isStraySlotsV1(stray({ ageSeconds: undefined }))).toBe(false);
  });
});

describe('straySlotsQuery', () => {
  it('returns a valid report from the control route', async () => {
    apiGet.mockResolvedValue(report());
    const { signal } = new AbortController();
    await expect(straySlotsQuery.fetch(signal)).resolves.toEqual(report());
    expect(apiGet.mock.calls).toEqual([['/api/verse/fleet/control/stray-slots', signal]]);
  });

  it('reads a 404 as "not in this build" (null)', async () => {
    apiGet.mockRejectedValue(new ApiError('GET failed (HTTP 404)', 404, '/api/verse/fleet/control/stray-slots'));
    await expect(straySlotsQuery.fetch()).resolves.toBeNull();
  });

  it('throws on a malformed body and on any other failure', async () => {
    apiGet.mockResolvedValueOnce({ v: 1, lanes: [] });
    await expect(straySlotsQuery.fetch()).rejects.toThrow('Invalid stray slots response.');
    const down = new ApiError('GET failed (HTTP 503)', 503, '/api/verse/fleet/control/stray-slots');
    apiGet.mockRejectedValueOnce(down);
    await expect(straySlotsQuery.fetch()).rejects.toBe(down);
  });
});
