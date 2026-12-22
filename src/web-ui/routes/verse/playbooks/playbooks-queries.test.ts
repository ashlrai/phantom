/**
 * playbooks-queries — the optional list read degrades with a reason instead of
 * throwing, and a save is locked before the network and refreshes only what it
 * changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiGet = vi.fn();
const apiPost = vi.fn();
const getMutationToken = vi.fn<() => string | null>();
const touchMutationHold = vi.fn();
const invalidate = vi.fn();

vi.mock('../../../data/client.js', () => {
  class ApiError extends Error {
    constructor(message: string, public readonly status: number, public readonly path: string) {
      super(message);
    }
  }
  return { ApiError, apiGet: (...a: unknown[]) => apiGet(...a), apiPost: (...a: unknown[]) => apiPost(...a) };
});
vi.mock('../../../data/auth-store.js', () => ({
  getMutationToken: () => getMutationToken(),
  touchMutationHold: () => touchMutationHold(),
}));
vi.mock('../../../data/cache.js', () => ({ invalidate: (k: string) => invalidate(k) }));
vi.mock('../verse-queries.js', () => ({
  VerseMutationLockedError: class VerseMutationLockedError extends Error {},
}));

import { ApiError } from '../../../data/client.js';
import { VerseMutationLockedError } from '../verse-queries.js';
import { PLAYBOOKS_KEY, playbookDetailQuery, playbooksQuery, savePlaybookSource } from './playbooks-queries.js';

const signal = new AbortController().signal;

beforeEach(() => {
  getMutationToken.mockReturnValue('held');
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('playbooksQuery', () => {
  it('returns the list when the server sends one', async () => {
    apiGet.mockResolvedValue({ playbooks: [{ id: 'a' }] });
    await expect(playbooksQuery.fetch(signal)).resolves.toEqual({ value: [{ id: 'a' }], available: true, reason: null });
  });

  it('says to update when the response is not a list', async () => {
    apiGet.mockResolvedValue({ nope: true });
    const read = await playbooksQuery.fetch(signal);
    expect(read.value).toBeNull();
    expect(read.available).toBe(true);
    expect(read.reason).toMatch(/update Phantom/);
  });

  it('reports a 404 as "not in this build" rather than throwing', async () => {
    apiGet.mockRejectedValue(new ApiError('missing', 404, '/p'));
    await expect(playbooksQuery.fetch(signal)).resolves.toEqual({
      value: null, available: false, reason: 'Playbooks are not in this build yet.',
    });
  });

  it('reports any other failure as unreadable', async () => {
    apiGet.mockRejectedValue(new ApiError('boom', 500, '/p'));
    const read = await playbooksQuery.fetch(signal);
    expect(read).toMatchObject({ value: null, available: false, reason: 'Playbooks could not be read.' });
  });

  it('lets an auth failure and an abort through so the shell can react', async () => {
    const unauthorized = new ApiError('no', 401, '/p');
    apiGet.mockRejectedValueOnce(unauthorized);
    await expect(playbooksQuery.fetch(signal)).rejects.toBe(unauthorized);
    const aborted = new DOMException('aborted', 'AbortError');
    apiGet.mockRejectedValueOnce(aborted);
    await expect(playbooksQuery.fetch(signal)).rejects.toBe(aborted);
  });
});

describe('playbookDetailQuery', () => {
  it('encodes the id and keys each version separately from latest', async () => {
    apiGet.mockResolvedValue({});
    const latest = playbookDetailQuery('a b/c', null);
    const pinned = playbookDetailQuery('a b/c', 3);
    expect(latest.key).not.toBe(pinned.key);
    await latest.fetch(signal);
    await pinned.fetch(signal);
    const paths = apiGet.mock.calls.map((c) => c[0] as string);
    expect(paths[0]).toMatch(/\/a%20b%2Fc$/);
    expect(paths[1]).toMatch(/\/a%20b%2Fc\?version=3$/);
  });
});

describe('savePlaybookSource', () => {
  const request = { id: 'p1', source: 'x' } as never;

  it('is locked before the network when no mutation token is held', async () => {
    getMutationToken.mockReturnValue(null);
    await expect(savePlaybookSource(request)).rejects.toBeInstanceOf(VerseMutationLockedError);
    expect(apiPost).not.toHaveBeenCalled();
    expect(touchMutationHold).not.toHaveBeenCalled();
  });

  it('refreshes the list and the latest detail after an accepted save', async () => {
    apiPost.mockResolvedValue({ ok: true, playbook: { meta: { id: 'p1' } } });
    await savePlaybookSource(request);
    expect(apiPost.mock.calls[0]![2]).toBe('held');
    expect(touchMutationHold).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.calls.map((c) => c[0])).toEqual([PLAYBOOKS_KEY, playbookDetailQuery('p1', null).key]);
  });

  it('returns a refused save without refreshing anything', async () => {
    const refused = { ok: false, error: 'bad' };
    apiPost.mockResolvedValue(refused);
    await expect(savePlaybookSource(request)).resolves.toBe(refused);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
