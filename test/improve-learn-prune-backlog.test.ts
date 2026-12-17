import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEARN_PRUNE_ITEM_HARD_MAX,
  LEARN_PRUNE_MAX_ITEMS,
  LEARN_PRUNE_MIN_PENDING,
  LEARN_PRUNE_MIN_RETROS,
  LEARN_PRUNE_WINDOW_MS,
  foldLearnPrunes,
  learnPruneBacklogItems,
} from '../src/core/improve/learn-prune-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';
import {
  learnPrunedPath,
  readLearnPruned,
  recordLearnPrune,
  type LearnPruneItem,
  type LearnPruneJournalRead,
  type LearnPruneJournalRow,
} from '../src/core/learn/retro/store.js';

vi.mock('../src/core/improve/learn-prune-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/learn-prune-backlog.js')>();
  return { ...actual, learnPruneBacklogItems: vi.fn(actual.learnPruneBacklogItems) };
});

const realFeed = (await vi.importActual<typeof import('../src/core/improve/learn-prune-backlog.js')>(
  '../src/core/improve/learn-prune-backlog.js',
)).learnPruneBacklogItems;
const feedMock = vi.mocked(learnPruneBacklogItems);

const REPO = 'ashlrai/phantom';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const DAY = 86_400_000;
const isoDaysAgo = (days: number): string => new Date(NOW_MS - days * DAY).toISOString();

function pendingItem(id: string, over: Partial<LearnPruneItem> = {}): LearnPruneItem {
  return { id, kind: 'pending', at: isoDaysAgo(1), seen: 1, repo: 'ashlrai/phantom', source: 'fleet', text: `Always verify the focused suite first for ${id}`, ...over };
}

function notesRow(at: string, pending: number, rejected: number, items: LearnPruneItem[] = []): LearnPruneJournalRow {
  return { v: 1, at, kind: 'notes', dropped: pending + rejected, pending, rejected, items };
}

function retrosRow(at: string, dropped: number, items: LearnPruneItem[] = []): LearnPruneJournalRow {
  return { v: 1, at, kind: 'retros', dropped, items };
}

function readOf(rows: LearnPruneJournalRow[], over: Partial<LearnPruneJournalRead> = {}): LearnPruneJournalRead {
  return { state: 'read', rows, truncated: false, invalidRows: 0, ...over };
}

let previousAshlrHome: string | undefined;
let home: string;

beforeEach(() => {
  feedMock.mockReset();
  feedMock.mockImplementation(realFeed);
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-learn-prune-backlog-'));
  process.env.ASHLR_HOME = home;
  // The learn store resolves homedir()/.ashlr/learn, not ASHLR_HOME — clear
  // it so journal rows other suites left in this worker's home cannot leak in.
  rmSync(join(homedir(), '.ashlr', 'learn'), { recursive: true, force: true });
});

afterEach(() => {
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

describe('learnPruneBacklogItems pending-notes', () => {
  it('emits one valid item at the in-window pending-drop bar', async () => {
    const items = await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([
        notesRow(isoDaysAgo(2), 2, 1, [pendingItem('kn_aaaaaaaaaaaaaaaa', { seen: 3 }), pendingItem('kn_bbbbbbbbbbbbbbbb')]),
        notesRow(isoDaysAgo(1), 1, 0, [pendingItem('kn_cccccccccccccccc', { source: 'cloud', repo: null })]),
      ]),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.id).toMatch(/^learn-prune-[0-9a-f]{16}$/);
    expect(item.title).toBe('3 unreviewed knowledge notes pruned from the learn store');
    expect(item.area).toBe('learn-prune');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('3 pending note(s) were pruned');
    expect(item.prompt).toContain('1 rejected note(s) dropped as designed housekeeping');
    expect(item.prompt).toContain('pruned.jsonl');
    expect(item.prompt).toContain('MAX_NOTES');
    expect(item.prompt).toContain('learn.pruned.v1');
    expect(item.prompt).toContain('kn_aaaaaaaaaaaaaaaa');
    expect(item.prompt).toContain('seen ×3');
    expect(item.prompt).toContain("'fleet' ×2");
    expect(item.prompt).toContain("'cloud' ×1");
    expect(item.prompt).toContain('owner-only');
    expect(item.prompt).toContain('no-change');
  });

  it('stays quiet below the pending bar and on rejected-only drops', async () => {
    // Two pending drops: below LEARN_PRUNE_MIN_PENDING.
    expect(await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([notesRow(isoDaysAgo(1), 2, 0)]),
      now: NOW,
    })).toEqual([]);
    // Rejected drops are designed housekeeping — they never drive a cell.
    expect(await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([notesRow(isoDaysAgo(1), 0, 9), notesRow(isoDaysAgo(2), 0, 4)]),
      now: NOW,
    })).toEqual([]);
    // pending=0 rows still count rejected context but emit nothing alone.
    expect(LEARN_PRUNE_MIN_PENDING).toBe(3);
  });

  it('ignores rows outside the window and future-dated rows', async () => {
    const items = await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([
        notesRow(new Date(NOW_MS - LEARN_PRUNE_WINDOW_MS - DAY).toISOString(), 5, 0), // too old
        notesRow(new Date(NOW_MS + DAY).toISOString(), 5, 0), // future-dated
        notesRow('garbage', 5, 0), // unparseable
        notesRow(isoDaysAgo(1), 3, 0), // the only in-window row
      ]),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('3 pending note(s)');
    expect(items[0]!.prompt).not.toContain('10 pending');
  });
});

describe('learnPruneBacklogItems retros', () => {
  it('emits one valid item at the in-window retro-drop bar', async () => {
    const items = await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([
        retrosRow(isoDaysAgo(3), 6, [
          { id: 'rt_aaaaaaaaaaaaaaaaaaaa', kind: 'gate-refused', at: isoDaysAgo(3), repo: 'ashlrai/phantom', source: 'fleet' },
          { id: 'rt_bbbbbbbbbbbbbbbbbbbb', kind: 'failed', at: isoDaysAgo(3), repo: null, source: 'cloud' },
        ]),
        retrosRow(isoDaysAgo(1), 4),
      ]),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.title).toBe('10 retro records pruned from the learn store');
    expect(item.prompt).toContain('10 retro(s) were pruned');
    expect(item.prompt).toContain('MAX_RETROS');
    expect(item.prompt).toContain("'gate-refused' ×1");
    expect(item.prompt).toContain("'failed' ×1");
    expect(item.prompt).toContain('rt_aaaaaaaaaaaaaaaaaaaa');
    expect(item.prompt).toContain('no-change');
    expect(LEARN_PRUNE_MIN_RETROS).toBe(10);
  });

  it('stays quiet below the retro bar', async () => {
    expect(await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([retrosRow(isoDaysAgo(1), 9)]),
      now: NOW,
    })).toEqual([]);
  });
});

describe('learnPruneBacklogItems both cells and bounds', () => {
  it('emits both cells, pending-notes first, honoring limit', async () => {
    const read = readOf([
      notesRow(isoDaysAgo(1), 3, 0, [pendingItem('kn_aaaaaaaaaaaaaaaa')]),
      retrosRow(isoDaysAgo(1), 12, [{ id: 'rt_cccccccccccccccccccc', kind: 'closed', at: isoDaysAgo(1), repo: null, source: 'leader' }]),
    ]);
    const items = await learnPruneBacklogItems({ repo: REPO, read, now: NOW });
    expect(items).toHaveLength(2);
    expect(items[0]!.title).toContain('unreviewed knowledge');
    expect(items[1]!.title).toContain('retro records');
    expect(items[0]!.id).not.toBe(items[1]!.id);
    const limited = await learnPruneBacklogItems({ repo: REPO, read, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.id).toBe(items[0]!.id);
    expect(LEARN_PRUNE_MAX_ITEMS).toBe(2);
    expect(LEARN_PRUNE_ITEM_HARD_MAX).toBeGreaterThan(LEARN_PRUNE_MAX_ITEMS);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const read = readOf([notesRow(isoDaysAgo(1), 4, 2, [pendingItem('kn_aaaaaaaaaaaaaaaa')])]);
    const first = await learnPruneBacklogItems({ repo: REPO, read, now: NOW });
    const second = await learnPruneBacklogItems({ repo: REPO, read: readOf([notesRow(isoDaysAgo(2), 9, 9)]), now: NOW });
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(1);
  });

  it('names a truncated tail read and skipped invalid rows inside the prompt', async () => {
    const items = await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([notesRow(isoDaysAgo(1), 3, 0)], { truncated: true, invalidRows: 2 }),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('2 malformed journal line(s)');
  });

  it('withholds on a missing, degraded or failed read rather than guessing', async () => {
    const rows = [notesRow(isoDaysAgo(1), 5, 0)];
    expect(await learnPruneBacklogItems({ repo: REPO, read: null, now: NOW })).toEqual([]);
    expect(await learnPruneBacklogItems({ repo: REPO, read: { state: 'missing', rows: [], truncated: false, invalidRows: 0 }, now: NOW })).toEqual([]);
    expect(await learnPruneBacklogItems({ repo: REPO, read: { state: 'degraded', rows: [], truncated: false, invalidRows: 0 }, now: NOW })).toEqual([]);
    expect(await learnPruneBacklogItems({ repo: REPO, read: readOf(rows), now: NOW })).toHaveLength(1);
  });

  it('gates on the fleet repository', async () => {
    const read = readOf([notesRow(isoDaysAgo(1), 3, 0)]);
    expect(await learnPruneBacklogItems({ repo: 'ashlrai/other-repo', read, now: NOW })).toEqual([]);
    expect(await learnPruneBacklogItems({ repo: '', read, now: NOW })).toEqual([]);
    const bare = await learnPruneBacklogItems({ repo: 'phantom', read, now: NOW });
    expect(bare).toHaveLength(1);
    expect(bare[0]!.repo).toBeUndefined();
  });

  it('scrubs secret-shaped journal text out of the prompt', async () => {
    const secret = `token ghp_${'a'.repeat(36)} leaked`;
    const items = await learnPruneBacklogItems({
      repo: REPO,
      read: readOf([notesRow(isoDaysAgo(1), 3, 0, [pendingItem('kn_aaaaaaaaaaaaaaaa', { text: secret })])]),
      now: NOW,
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain('ghp_');
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('foldLearnPrunes tolerates malformed rows without throwing', () => {
    const cells = foldLearnPrunes([
      notesRow(isoDaysAgo(1), 3, 0),
      { v: 1, at: 'garbage', kind: 'notes', dropped: 9, pending: 9, rejected: 0, items: [] },
      retrosRow(isoDaysAgo(1), 12),
    ], NOW_MS);
    expect(cells).toHaveLength(2);
    expect(cells[0]!.kind).toBe('pending-notes');
    expect(cells[0]!.dropped).toBe(3);
    expect(cells[1]!.kind).toBe('retros');
    expect(cells[1]!.dropped).toBe(12);
  });
});

describe('learnPruneBacklogItems real journal', () => {
  it('reads the real pruned.jsonl under the isolated home', async () => {
    const at = new Date(NOW_MS - DAY).toISOString();
    await recordLearnPrune('notes', [
      { id: 'kn_aaaaaaaaaaaaaaaa', kind: 'pending', at, seen: 2, repo: 'ashlrai/phantom', source: 'fleet', text: 'real lesson' },
      { id: 'kn_bbbbbbbbbbbbbbbb', kind: 'pending', at, seen: 1, repo: null, source: 'cloud' },
      { id: 'kn_cccccccccccccccc', kind: 'pending', at, seen: 1, repo: null, source: 'leader' },
      { id: 'kn_dddddddddddddddd', kind: 'rejected', at, repo: null, source: 'mason' },
    ], at);
    const items = await learnPruneBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('3 pending note(s)');
    expect(items[0]!.prompt).toContain('1 rejected note(s)');
    expect((await readLearnPruned()).rows).toHaveLength(1);
    expect(learnPrunedPath()).toContain('pruned.jsonl');
  });

  it('emits nothing when the journal was never written', async () => {
    const items = await learnPruneBacklogItems({ repo: REPO, now: NOW });
    expect(items).toEqual([]);
  });
});

describe('discoverBacklog wiring [improve-learn-prune-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('appends feed items through discovery and dedupes on refresh', async () => {
    const sentinel = {
      id: 'learn-prune-deadbeefdeadbeef',
      title: 'Sentinel unreviewed knowledge notes pruned from the learn store',
      prompt: 'Sentinel prompt naming the learn-prune evidence.',
      area: 'learn-prune',
      priority: 3 as const,
      repo: REPO,
    };
    feedMock.mockResolvedValueOnce([sentinel]);
    const first = await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
    const pruneItems = first.items.filter((item) => item.id === sentinel.id);
    expect(pruneItems).toHaveLength(1);
    expect(first.items.every((item) => validBacklogItem(item) !== null)).toBe(true);
    expect(appendUserBacklogItems(pruneItems)).toBe(1);
    feedMock.mockResolvedValueOnce([sentinel]);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((item) => item.id === sentinel.id))).toBe(0);
    expect(readUserBacklogItems().filter((item) => item.id === sentinel.id)).toHaveLength(1);
  });
});
