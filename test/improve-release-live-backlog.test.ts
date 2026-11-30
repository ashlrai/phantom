import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { releaseLiveBacklogItems, releaseLiveCells } from '../src/core/improve/release-live-backlog.js';
import type { CloudBacklogItem } from '../src/core/cloud/types.js';

let home: string;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-releaselive-')));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-30T12:00:00Z');
const REPO = 'ashlrai/phantom';

// ---------------------------------------------------------------------------
// Journal rows in the writer's schema (src/core/fleet/release-live-announce.ts)
// ---------------------------------------------------------------------------

type Status = 'observed' | 'unknown';
interface MilestoneSpec { status: Status; reason: string | null }

const milestone = (stage: 'published' | 'feed-ready' | 'installed', spec: MilestoneSpec, version: string) => ({
  stage,
  status: spec.status,
  repo: REPO,
  tag: `v${version}`,
  version: spec.status === 'observed' ? `v${version}` : null,
  source: stage === 'published' ? 'github-release' : stage === 'feed-ready' ? 'public-update-feed' : 'local-installed-version',
  observedAt: spec.status === 'observed' ? '2026-11-29T00:00:00Z' : null,
  reason: spec.reason,
});

interface ObsSpec {
  published?: MilestoneSpec;
  feedReady?: MilestoneSpec;
  live?: boolean;
  repo?: string;
  version?: string;
}

const PUBLISHED_OK: MilestoneSpec = { status: 'observed', reason: null };
const FEED_OK: MilestoneSpec = { status: 'observed', reason: null };
const FEED_DARK: MilestoneSpec = { status: 'unknown', reason: 'feed unavailable or unsupported' };
const PUBLISHED_DARK: MilestoneSpec = { status: 'unknown', reason: 'release unavailable or mismatched' };
const INSTALLED_DARK: MilestoneSpec = { status: 'unknown', reason: 'no safe desktop installed-version read contract available' };

/** One release-live-observations.jsonl row. */
const obs = (at: string, spec: ObsSpec = {}) => {
  const version = spec.version ?? '3.30.100';
  const published = spec.published ?? PUBLISHED_OK;
  const feedReady = spec.feedReady ?? FEED_OK;
  const live = spec.live ?? (published.status === 'observed' && feedReady.status === 'observed');
  return {
    v: 1, at, repo: spec.repo ?? REPO, version, live,
    milestones: [
      milestone('published', published, version),
      milestone('feed-ready', feedReady, version),
      milestone('installed', INSTALLED_DARK, version),
    ],
  };
};

const feedDark = (at: string, version = '3.30.100') =>
  obs(at, { version, published: PUBLISHED_OK, feedReady: FEED_DARK, live: false });
const publishedDark = (at: string, version = '3.30.99') =>
  obs(at, { version, published: PUBLISHED_DARK, feedReady: FEED_DARK, live: false });
const live = (at: string, version = '3.30.100') =>
  obs(at, { version, published: PUBLISHED_OK, feedReady: FEED_OK, live: true });

const journal = (rows: Array<ReturnType<typeof obs> | string>): string =>
  rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

const writeJournal = (rows: Array<ReturnType<typeof obs> | string> | string): string => {
  const dir = path.join(home, 'leader');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'release-live-observations.jsonl');
  fs.writeFileSync(file, typeof rows === 'string' ? rows : journal(rows));
  return file;
};

/** Ten adverse rows across two UTC days ending at NOW — clears every bar. */
const recurring = (make: (at: string) => ReturnType<typeof obs>): ReturnType<typeof obs>[] => {
  const stamps = [
    '2026-11-29T00:00:00Z', '2026-11-29T02:00:00Z', '2026-11-29T04:00:00Z',
    '2026-11-29T06:00:00Z', '2026-11-29T08:00:00Z',
    '2026-11-30T00:00:00Z', '2026-11-30T04:00:00Z', '2026-11-30T08:00:00Z',
    NOW.toISOString(),
  ];
  // Nine stamps; pad to ten rows so MIN_ROWS is exceeded, not met exactly.
  return [...stamps, '2026-11-30T10:00:00Z'].map(make);
};

const items = (journalPath: string, repo = REPO, now = NOW): Promise<CloudBacklogItem[]> =>
  releaseLiveBacklogItems({ repo, journalPath, now });

describe('releaseLiveBacklogItems', () => {
  it('emits one item for a feed-dark episode that stays dark at the newest row', async () => {
    const file = writeJournal(recurring((at) => feedDark(at)));
    const out = await items(file);
    expect(out).toHaveLength(1);
    const item = out[0]!;
    expect(item.id).toBe('release-live-feed-dark-3.30.100');
    expect(item.area).toBe('release-live');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.title).toContain('3.30.100');
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('feed-ready');
    expect(item.prompt).toContain('feed unavailable or unsupported');
    expect(item.prompt).toContain('release-live-observations.jsonl');
    expect(item.prompt).toContain('10');
    expect(item.prompt).toContain('no-change');
  });

  it('emits one item for a published-dark episode', async () => {
    const file = writeJournal(recurring((at) => publishedDark(at)));
    const out = await items(file);
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('release-live-published-dark-3.30.99');
    expect(out[0]!.prompt).toContain('release unavailable or mismatched');
    expect(out[0]!.prompt).toContain('published');
  });

  it('emits nothing for a live release', async () => {
    const file = writeJournal(recurring((at) => live(at)));
    expect(await items(file)).toEqual([]);
  });

  it('emits nothing once the milestone recovers — newest row is healthy', async () => {
    const file = writeJournal([
      ...recurring((at) => feedDark(at)),
      live('2026-11-30T11:00:00Z'),
      live(NOW.toISOString()),
    ]);
    expect(await items(file)).toEqual([]);
  });

  it('emits nothing when a newer release supersedes the dark version', async () => {
    const file = writeJournal([
      ...recurring((at) => feedDark(at, '3.30.99')),
      live('2026-11-30T11:00:00Z', '3.30.100'),
      live(NOW.toISOString(), '3.30.100'),
    ]);
    expect(await items(file)).toEqual([]);
  });

  it('suppresses a dark cell while a different-kind cell is current', async () => {
    // Published-dark rows cleared the bars earlier, then the feed went dark:
    // the newest row's kind wins and only it can emit — and it has too few rows.
    const file = writeJournal([
      ...recurring((at) => publishedDark(at, '3.30.100')),
      feedDark('2026-11-30T11:00:00Z'),
      feedDark(NOW.toISOString()),
    ]);
    expect(await items(file)).toEqual([]);
  });

  it('needs the row bar, not just days and span', async () => {
    const few = writeJournal([
      feedDark('2026-11-29T20:00:00Z'), feedDark('2026-11-29T22:00:00Z'),
      feedDark('2026-11-30T00:00:00Z'), feedDark('2026-11-30T02:00:00Z'),
      feedDark(NOW.toISOString()),
    ]);
    expect(await items(few)).toEqual([]);
  });

  it('needs two distinct UTC days', async () => {
    const oneDay = writeJournal(
      Array.from({ length: 10 }, (_, i) => feedDark(new Date(NOW.getTime() - (9 - i) * 3600_000).toISOString())),
    );
    expect(await items(oneDay)).toEqual([]);
  });

  it('needs the six-hour span', async () => {
    const short = writeJournal([
      // Ten rows packed across a UTC midnight: two days, ten rows, ~2h span.
      ...Array.from({ length: 6 }, (_, i) => feedDark(`2026-11-29T23:${String(i * 10).padStart(2, '0')}:00Z`)),
      ...Array.from({ length: 4 }, (_, i) => feedDark(`2026-11-30T00:${String(i * 10).padStart(2, '0')}:00Z`)),
    ]);
    const newest = JSON.parse(fs.readFileSync(short, 'utf8').trim().split('\n').at(-1)!);
    expect(newest.at).toBe('2026-11-30T00:30:00Z');
    // Rows end 11.5h before NOW — still inside the freshness bound.
    expect(await items(short)).toEqual([]);
  });

  it('emits nothing when the journal is frozen', async () => {
    const stale = writeJournal(
      recurring((at) => feedDark(at)).map((r) => ({ ...r, at: new Date(Date.parse(r.at) - 2 * 86400_000).toISOString() })),
    );
    expect(await items(stale)).toEqual([]);
  });

  it('emits nothing for a missing journal', async () => {
    expect(await items(path.join(home, 'no-such.jsonl'))).toEqual([]);
  });

  it('emits nothing for a foreign backlog repo', async () => {
    const file = writeJournal(recurring((at) => feedDark(at)));
    expect(await items(file, 'someone/else')).toEqual([]);
  });

  it('skips malformed and foreign-repo rows without throwing', async () => {
    const file = writeJournal([
      'not json',
      '{"v":2,"at":"2026-11-30T00:00:00Z"}',
      JSON.stringify({ ...feedDark('2026-11-30T00:00:00Z'), repo: 'other/repo' }),
      JSON.stringify({ v: 1, at: 'not-a-date', repo: REPO, version: '3.30.100', live: false, milestones: [] }),
      ...recurring((at) => feedDark(at)),
    ]);
    const out = await items(file);
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('release-live-feed-dark-3.30.100');
  });

  it('a journal of only garbage yields nothing', async () => {
    const file = writeJournal(['garbage', '{"v":1}', '']);
    expect(await items(file)).toEqual([]);
  });

  it('marks a truncated tail as a lower bound in the prompt', async () => {
    // Pad BEFORE the rows so the file exceeds the 4 MiB tail while the
    // valid rows stay inside the retained window.
    const rows = recurring((at) => feedDark(at));
    const dir = path.join(home, 'leader');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'release-live-observations.jsonl');
    fs.writeFileSync(file, `${'x'.repeat(5 * 1024 * 1024)}\n${journal(rows)}`);
    const out = await items(file);
    expect(out).toHaveLength(1);
    expect(out[0]!.prompt).toContain('truncated');
  });
});

describe('releaseLiveCells', () => {
  it('returns no cells for empty input', () => {
    expect(releaseLiveCells([], NOW.getTime())).toEqual([]);
  });
});
