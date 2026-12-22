/**
 * The phone's fleet client: daemon verbs and budget mode ride the workbench's
 * own routes, and an interjection is only reported sent when the server
 * confirms it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiPost = vi.fn();
const getMutationToken = vi.fn<() => string | null>();
const touchMutationHold = vi.fn();
const runDaemonAction = vi.fn();
const updateBudget = vi.fn();

vi.mock('../../../data/client.js', () => ({ apiPost: (...a: unknown[]) => apiPost(...a) }));
vi.mock('../../../data/auth-store.js', () => ({
  getMutationToken: () => getMutationToken(),
  touchMutationHold: () => touchMutationHold(),
}));
vi.mock('../verse-queries.js', () => ({
  VerseMutationLockedError: class VerseMutationLockedError extends Error {},
}));
vi.mock('../autonomy/control-queries.js', () => ({ runDaemonAction: (...a: unknown[]) => runDaemonAction(...a) }));
vi.mock('../budget/budget-queries.js', () => ({ updateBudget: (...a: unknown[]) => updateBudget(...a) }));

import { VerseMutationLockedError } from '../verse-queries.js';
import { defaultFleetClient, getMobileFleetClient } from './fleet-client.js';

beforeEach(() => {
  getMutationToken.mockReturnValue('held');
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('defaultFleetClient', () => {
  it('is the client screens receive', () => {
    expect(getMobileFleetClient()).toBe(defaultFleetClient);
  });

  it('passes the daemon verb through and surfaces the server note', async () => {
    runDaemonAction.mockResolvedValue({ note: 'Paused dispatch.' });
    await expect(defaultFleetClient.daemon('pause' as never)).resolves.toEqual({ note: 'Paused dispatch.' });
    expect(runDaemonAction).toHaveBeenCalledWith('pause');
  });

  it('reports no note when the server sent none, an empty one, or a non-string', async () => {
    for (const result of [undefined, {}, { note: '' }, { note: 7 }]) {
      runDaemonAction.mockResolvedValueOnce(result);
      await expect(defaultFleetClient.daemon('resume' as never)).resolves.toEqual({ note: null });
    }
  });

  it('sets the budget mode through the budget write', async () => {
    updateBudget.mockResolvedValue({});
    await expect(defaultFleetClient.setBudgetMode('lean' as never)).resolves.toEqual({ note: null });
    expect(updateBudget).toHaveBeenCalledWith({ mode: 'lean' });
  });
});

describe('interject', () => {
  it('is locked before the network when no mutation token is held', async () => {
    getMutationToken.mockReturnValue(null);
    await expect(defaultFleetClient.interject('hi')).rejects.toBeInstanceOf(VerseMutationLockedError);
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('posts the text with the held token and returns the confirmed time', async () => {
    apiPost.mockResolvedValue({ ok: true, at: '2026-12-21T00:00:00.000Z' });
    await expect(defaultFleetClient.interject('hold the queue')).resolves.toEqual({ at: '2026-12-21T00:00:00.000Z' });
    const [path, body, token] = apiPost.mock.calls[0]!;
    expect(path).toBe('/api/verse/fleet/runs/inbox');
    expect(body).toEqual({ text: 'hold the queue', source: 'Phantom mobile' });
    expect(token).toBe('held');
    expect(touchMutationHold).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, { ok: false, at: 'x' }, { ok: true }, { ok: true, at: '' }, { ok: true, at: 5 }])(
    'refuses to report an unconfirmed send (%j) and leaves the hold untouched',
    async (reply) => {
      apiPost.mockResolvedValue(reply);
      await expect(defaultFleetClient.interject('x')).rejects.toThrow(/could not be confirmed/);
      expect(touchMutationHold).not.toHaveBeenCalled();
    },
  );
});
