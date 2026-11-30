import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parsePostMergeWatchStore,
  postMergeWatchBacklogItems,
  postMergeWatchCells,
  POST_MERGE_WATCH_CAPACITY_WARN,
  POST_MERGE_WATCH_LEDGER_STALE_MS,
  POST_MERGE_WATCH_REVERT_STALE_MS,
} from '../src/core/improve/post-merge-watch-backlog.js';
import { CI_PENDING_GRACE_MS } from '../src/core/fleet/post-merge-watch.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function landing(id: string, repo = 'ashlrai/phantom'): Record<string, unknown> {
  return {
    v: 1, id, kind: 'merge', repo, mergeSha: SHA, headSha: 'b'.repeat(40),
    grantId: 'grant-1', prNumber: 42, landedAt: iso(NOW - 3 * HOUR),
  };
}

function watch(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    landing: landing('L-1'),
    phase: 'watching',
    registeredAt: iso(NOW - 3 * HOUR),
    watchUntil: iso(NOW - HOUR),
    lastCheckedAt: iso(NOW - 10 * 60_000),
    ci: null,
    suite: { state: 'pending', runs: 0, infraAttempts: 0, parent: null, unconfirmedFail: false, detail: null },
    result: null,
    outcome: null,
    revert: null,
    repairTaskId: null,
    repairError: null,
    pendingLedger: [],
    ...overrides,
  };
}

function storeDoc(watches: Record<string, unknown>[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    watches,
    history: { quarantines: [], reds: [], reverts: [], kills: [] },
    ledgerCursor: null,
    ...extra,
  });
}

describe('parsePostMergeWatchStore', () => {
  it('accepts the writer contract and counts open watches', () => {
    const parsed = parsePostMergeWatchStore(storeDoc([
      watch(),
      watch({ phase: 'done', result: { checkedAt: iso(NOW - HOUR) } }),
      watch({ phase: 'reverting', revert: { attempts: 1, startedAt: iso(NOW - 2 * HOUR) } }),
    ]));
    expect(parsed).not.toBeNull();
    expect(parsed!.watches).toHaveLength(3);
    expect(parsed!.openCount).toBe(2);
  });

  it('rejects malformed documents and off-schema stores', () => {
    expect(parsePostMergeWatchStore('not json')).toBeNull();
    expect(parsePostMergeWatchStore('[1,2]')).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([], { v: 2 }))).toBeNull();
    expect(parsePostMergeWatchStore(JSON.stringify({ v: 1, watches: 'x', history: {}, ledgerCursor: null }))).toBeNull();
    // A watch failing isWatch: bad phase, bad landing, missing timestamps, bad pendingLedger.
    expect(parsePostMergeWatchStore(storeDoc([watch({ phase: 'limbo' })]))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([watch({ landing: { v: 1 } })]))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([watch({ registeredAt: 'soon' })]))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([watch({ pendingLedger: {} })]))).toBeNull();
    // History and cursor contract.
    expect(parsePostMergeWatchStore(storeDoc([], { history: { quarantines: 'x' } }))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([], { history: { quarantines: [{ repo: 1, at: 'x', landingId: null }], reds: [], reverts: [], kills: [] } }))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([], { ledgerCursor: 'abc' }))).toBeNull();
    expect(parsePostMergeWatchStore(storeDoc([], { ledgerCursor: undefined }))).toBeNull();
  });
});

describe('postMergeWatchCells', () => {
  it('emits the invalid cell when the store fails validation', () => {
    const cells = postMergeWatchCells(null, 'the store read returned \'unreadable\'', NOW);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'invalid' });
    expect(cells[0]!.detail).toContain('unreadable');
  });

  it('emits overdue cells only past watchUntil + CI_PENDING_GRACE_MS, grouped by repo', () => {
    const cells = postMergeWatchCells(parsePostMergeWatchStore(storeDoc([
      // watchUntil 5h ago > 4h grace → overdue
      watch({ landing: landing('L-old', 'ashlrai/phantom'), watchUntil: iso(NOW - 5 * HOUR) }),
      watch({ landing: landing('L-new', 'ashlrai/phantom'), watchUntil: iso(NOW - 2 * HOUR) }),
      // done watches never count, however old
      watch({ phase: 'done', watchUntil: iso(NOW - 9 * HOUR), result: { checkedAt: iso(NOW - 8 * HOUR) } }),
      // a second repo groups separately
      watch({ landing: landing('L-other', 'ashlrai/other'), watchUntil: iso(NOW - 6 * HOUR) }),
    ])), null, NOW);
    const overdue = cells.filter((c) => c.kind === 'overdue');
    expect(overdue).toHaveLength(2);
    const phantom = overdue.find((c) => c.repo === 'ashlrai/phantom')!;
    expect(phantom.count).toBe(1);
    expect(phantom.examples).toEqual(['L-old']);
    expect(overdue.find((c) => c.repo === 'ashlrai/other')!.count).toBe(1);
    // Sanity: the grace boundary itself — exactly at the bound is not overdue.
    const edge = postMergeWatchCells(parsePostMergeWatchStore(storeDoc([
      watch({ watchUntil: iso(NOW - CI_PENDING_GRACE_MS) }),
    ])), null, NOW);
    expect(edge.filter((c) => c.kind === 'overdue')).toEqual([]);
  });

  it('emits revert-stuck only past the stale bound and repair-error on done watches', () => {
    const cells = postMergeWatchCells(parsePostMergeWatchStore(storeDoc([
      watch({
        phase: 'reverting',
        revert: { attempts: 2, lastError: 'pending', revertLandingId: null, authorshipProven: true, startedAt: iso(NOW - POST_MERGE_WATCH_REVERT_STALE_MS - HOUR) },
      }),
      watch({
        phase: 'reverting',
        revert: { attempts: 1, lastError: null, revertLandingId: null, authorshipProven: true, startedAt: iso(NOW - POST_MERGE_WATCH_REVERT_STALE_MS + HOUR) },
      }),
      watch({
        phase: 'done',
        repairError: 'task queue full',
        result: { checkedAt: iso(NOW - 2 * HOUR), verdict: 'red' },
      }),
      watch({ phase: 'done', repairError: null, repairTaskId: 'T-1', result: { checkedAt: iso(NOW - HOUR) } }),
    ])), null, NOW);
    const stuck = cells.filter((c) => c.kind === 'revert-stuck');
    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.count).toBe(1);
    const repair = cells.filter((c) => c.kind === 'repair-error');
    expect(repair).toHaveLength(1);
    expect(repair[0]!.detail).toContain('task queue full');
  });

  it('emits one aggregate pending-ledger cell for stale queued rows', () => {
    const staleAt = iso(NOW - POST_MERGE_WATCH_LEDGER_STALE_MS - HOUR);
    const cells = postMergeWatchCells(parsePostMergeWatchStore(storeDoc([
      watch({ lastCheckedAt: staleAt, pendingLedger: [{ kind: 'post-merge:result', data: {} }, { kind: 'revert:landed', data: {} }] }),
      watch({ landing: landing('L-2'), lastCheckedAt: iso(NOW - 60_000), pendingLedger: [{ kind: 'post-merge:result', data: {} }] }),
      watch({ landing: landing('L-3'), phase: 'done', result: { checkedAt: staleAt }, pendingLedger: [] }),
    ])), null, NOW);
    const ledger = cells.filter((c) => c.kind === 'pending-ledger');
    expect(ledger).toHaveLength(1);
    // Only the stale watch's two rows count; the fresh watch's row is mid-flight, not stuck.
    expect(ledger[0]!.count).toBe(2);
    expect(ledger[0]!.repos).toEqual(['ashlrai/phantom']);
  });

  it('emits the capacity cell near the store bound', () => {
    const open = Array.from({ length: POST_MERGE_WATCH_CAPACITY_WARN }, (_, i) =>
      watch({ landing: landing(`L-${i}`) }));
    const cells = postMergeWatchCells(parsePostMergeWatchStore(storeDoc(open)), null, NOW);
    const cap = cells.find((c) => c.kind === 'capacity');
    expect(cap).toBeDefined();
    expect(cap!.count).toBe(POST_MERGE_WATCH_CAPACITY_WARN);
    const below = postMergeWatchCells(parsePostMergeWatchStore(storeDoc(open.slice(0, POST_MERGE_WATCH_CAPACITY_WARN - 1))), null, NOW);
    expect(below.find((c) => c.kind === 'capacity')).toBeUndefined();
  });
});

describe('postMergeWatchBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'post-merge-watch-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function storePath(name: string, doc?: string): Promise<string> {
    const path = join(home, name);
    await mkdir(join(path, '..'), { recursive: true });
    if (doc !== undefined) await writeFile(path, doc);
    return path;
  }

  const overdueDoc = () => storeDoc([
    watch({ landing: landing('L-stuck'), watchUntil: iso(Date.now() - 6 * HOUR), lastCheckedAt: iso(Date.now() - 7 * HOUR) }),
  ]);

  it('emits an overdue item for a watching watch past the deadline grace', async () => {
    const path = await storePath('store1.json', overdueDoc());
    const items = await postMergeWatchBacklogItems({ repo: 'ashlrai/phantom', storePath: path, nowMs: Date.now() });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'post-merge-watch' });
    expect(item.id).toMatch(/^fleet-post-merge-watch-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('overdue');
    expect(item.prompt).toContain('post-merge-watch.json');
    expect(item.prompt).toContain('advancePostMergeWatches');
    expect(item.prompt).toContain('L-stuck');
    expect(item.prompt).toContain('no-change');
  });

  it('emits the invalid item for an unreadable-contract store and nothing for a missing one', async () => {
    const bad = await storePath('bad.json', '{"v":1,"watches":[ broken');
    const items = await postMergeWatchBacklogItems({ repo: 'ashlrai/phantom', storePath: bad, nowMs: Date.now() });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('unreadable');
    expect(items[0]!.prompt).toContain('unknown stays unknown');
    expect(await postMergeWatchBacklogItems({ repo: 'ashlrai/phantom', storePath: join(home, 'absent.json'), nowMs: Date.now() })).toEqual([]);
  });

  it('emits nothing for another repository and honours case on the fleet name', async () => {
    const path = await storePath('store2.json', overdueDoc());
    expect(await postMergeWatchBacklogItems({ repo: 'ashlrai/other', storePath: path, nowMs: Date.now() })).toEqual([]);
    expect(await postMergeWatchBacklogItems({ repo: 'AshlrAI/Phantom', storePath: path, nowMs: Date.now() })).toHaveLength(1);
  });

  it('derives stable ids across refreshes and different ids per cell', async () => {
    const path = await storePath('store3.json', overdueDoc());
    const opts = { repo: 'ashlrai/phantom', storePath: path, nowMs: Date.now() };
    const first = await postMergeWatchBacklogItems(opts);
    const second = await postMergeWatchBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    await writeFile(path, storeDoc([
      watch({ phase: 'done', repairError: 'enqueue refused', result: { checkedAt: iso(Date.now() - HOUR) } }),
    ]));
    const third = await postMergeWatchBacklogItems(opts);
    expect(third).toHaveLength(1);
    expect(third[0]!.id).not.toBe(first[0]!.id);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const authorityDir = join(home, '.ashlr', 'authority');
    await mkdir(authorityDir, { recursive: true });
    await writeFile(join(authorityDir, 'post-merge-watch.json'), overdueDoc());
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const watchItems = first.items.filter((i) => i.id.startsWith('fleet-post-merge-watch-'));
    expect(watchItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(watchItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-post-merge-watch-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-post-merge-watch-'))).toHaveLength(1);
  });
});
