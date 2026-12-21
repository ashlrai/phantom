/**
 * held-token-post.test.ts — the shared token-gated POST: locked before the
 * network, the held token on the wire, and the hold touched only on success.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiPost = vi.fn();
const getMutationToken = vi.fn<() => string | null>();
const touchMutationHold = vi.fn();

vi.mock('./client.js', () => ({ apiPost: (...args: unknown[]) => apiPost(...args) }));
vi.mock('./auth-store.js', () => ({
  getMutationToken: () => getMutationToken(),
  touchMutationHold: () => touchMutationHold(),
}));

import { postWithHeldToken } from './held-token-post.js';

class LockedError extends Error {
  constructor() {
    super('locked');
    this.name = 'LockedError';
  }
}

beforeEach(() => {
  getMutationToken.mockReturnValue('held');
  apiPost.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('postWithHeldToken', () => {
  it('throws the caller\'s locked error before any network call when no token is held', async () => {
    getMutationToken.mockReturnValue(null);
    await expect(postWithHeldToken(LockedError, '/api/x', {})).rejects.toBeInstanceOf(LockedError);
    expect(apiPost).not.toHaveBeenCalled();
    expect(touchMutationHold).not.toHaveBeenCalled();
  });

  it('posts with the held token, touches the hold, and returns the response', async () => {
    await expect(postWithHeldToken(LockedError, '/api/x', { a: 1 })).resolves.toEqual({ ok: true });
    expect(apiPost.mock.calls).toEqual([['/api/x', { a: 1 }, 'held']]);
    expect(touchMutationHold).toHaveBeenCalledTimes(1);
  });

  it('forwards an abort signal only when the caller passed one', async () => {
    const { signal } = new AbortController();
    await postWithHeldToken(LockedError, '/api/x', {}, signal);
    await postWithHeldToken(LockedError, '/api/x', {}, undefined);
    expect(apiPost.mock.calls).toEqual([
      ['/api/x', {}, 'held', signal],
      ['/api/x', {}, 'held', undefined],
    ]);
  });

  it('leaves the hold untouched when the write is refused', async () => {
    const refused = new Error('refused');
    apiPost.mockRejectedValue(refused);
    await expect(postWithHeldToken(LockedError, '/api/x', {})).rejects.toBe(refused);
    expect(touchMutationHold).not.toHaveBeenCalled();
  });
});
