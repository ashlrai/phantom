// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evictAll, getQuerySnapshot, runQuery } from '../src/web-ui/data/cache.js';
import { fleetMergesQuery } from '../src/web-ui/routes/verse/fleet-merges/fleet-merges-queries.js';
import { leaderThreadQuery } from '../src/web-ui/routes/verse/leader/thread-data.js';
import { ownerThreadQuery } from '../src/web-ui/routes/verse/leader-thread/owner-thread-queries.js';
import { json, stubFetch } from '../src/web-ui/routes/verse/mobile/mobile.test-support.js';
import { refreshFeedScreen } from '../src/web-ui/routes/verse/mobile/screens/FeedScreen.js';
import { updateStatusQuery } from '../src/web-ui/routes/verse/sections/update-status-queries.js';

const queries = [leaderThreadQuery, fleetMergesQuery, ownerThreadQuery, updateStatusQuery];
const routes = {
  'GET /api/verse/leader/thread': { messages: [] },
  'GET /api/verse/fleet/runs': { events: [] },
  'GET /api/verse/comms/owner-thread': { schema: 'comms.owner-thread.v1', messages: [] },
  'GET /api/verse/ops/self-update': () => json({}, 404),
};
const localPaths = Object.keys(routes).map((route) => route.slice(4)).sort();
const remotePaths = ['/api/verse/fleet/runs', '/api/verse/leader/thread'];
const calledPaths = (calls: { url: string }[]) => calls.map(({ url }) => url.split('?')[0]).sort();

function enableRemoteMode() {
  const gateway = document.createElement('meta');
  gateway.name = 'ashlr-remote-gateway';
  gateway.content = 'v1';
  document.head.append(gateway);
}

afterEach(() => {
  evictAll();
  document.head.querySelector('meta[name="ashlr-remote-gateway"]')?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('refreshFeedScreen', () => {
  it('refreshes exactly the four local sources through their real queries', async () => {
    const { calls } = stubFetch(routes);
    await refreshFeedScreen();
    expect(calledPaths(calls)).toEqual(localPaths);
    for (const query of queries) expect(getQuerySnapshot(query.key).status).toBe('success');
  });

  it('refreshes only leader and fleet in remote mode', async () => {
    enableRemoteMode();
    const { calls } = stubFetch(routes);
    await refreshFeedScreen();
    expect(calledPaths(calls)).toEqual(remotePaths);
    expect(getQuerySnapshot(ownerThreadQuery.key).status).toBe('idle');
    expect(getQuerySnapshot(updateStatusQuery.key).status).toBe('idle');
  });

  it('forces a new read with cached data and an in-flight read', async () => {
    const { calls } = stubFetch(routes);
    await refreshFeedScreen();
    calls.length = 0;
    let finish!: () => void;
    const earlierRead = new Promise<void>((resolve) => { finish = resolve; });
    const pending = runQuery(leaderThreadQuery.key, () => earlierRead);

    try {
      await refreshFeedScreen();
      expect(calledPaths(calls)).toEqual(localPaths);
      expect(getQuerySnapshot(leaderThreadQuery.key).status).toBe('success');
    } finally {
      finish();
      await pending;
    }
  });

  it('settles and refreshes the other sources when one fetch rejects', async () => {
    const { calls } = stubFetch({
      ...routes,
      'GET /api/verse/fleet/runs': () => { throw new Error('synthetic failure'); },
    });
    await expect(refreshFeedScreen()).resolves.toHaveLength(4);
    expect(calledPaths(calls)).toEqual(localPaths);
    expect(getQuerySnapshot(fleetMergesQuery.key).status).toBe('error');
    for (const query of [leaderThreadQuery, ownerThreadQuery, updateStatusQuery]) {
      expect(getQuerySnapshot(query.key).status).toBe('success');
    }
  });

  it('keeps cached local-only sources untouched after switching to remote mode', async () => {
    const { calls } = stubFetch(routes);
    await refreshFeedScreen();
    const owner = getQuerySnapshot(ownerThreadQuery.key);
    const update = getQuerySnapshot(updateStatusQuery.key);
    expect(owner.status).toBe('success');
    expect(update.status).toBe('success');
    calls.length = 0;

    enableRemoteMode();
    await expect(refreshFeedScreen()).resolves.toHaveLength(2);
    expect(calledPaths(calls)).toEqual(remotePaths);
    expect(getQuerySnapshot(ownerThreadQuery.key)).toBe(owner);
    expect(getQuerySnapshot(updateStatusQuery.key)).toBe(update);
  });
});
