import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  announceContext,
  foldReleaseAnnounceEvidence,
  parseReleaseAnnounceJournal,
  releaseAnnounceBacklogItems,
  RELEASE_ANNOUNCE_MIN_DAYS,
  RELEASE_ANNOUNCE_MIN_ROWS,
  RELEASE_ANNOUNCE_NOT_LIVE_RECENT_MS,
  RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS,
  RELEASE_ANNOUNCE_WINDOW_MS,
} from '../src/core/improve/release-announce-backlog.js';
import { runReleaseAnnouncement, type ObservedRelease, type ReleaseAnnounceDeps } from '../src/core/fleet/release-live-announce.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-release-announce-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
const HOUR = 3_600_000;
const DAY = 86_400_000;

const REPO = 'ashlrai/phantom';

/** The writer's journal row at `hoursAgo` before NOW — runReleaseAnnouncement's v1 shape. */
const row = (hoursAgo: number, fields: Record<string, unknown>): string =>
  JSON.stringify({
    v: 1,
    at: new Date(NOW_MS - hoursAgo * HOUR).toISOString(),
    outcome: 'ok',
    stage: 'write',
    ...fields,
  });

const okRow = (hoursAgo: number, release: unknown = { version: '3.30.33', live: true, detail: null }, posted = 0): string =>
  row(hoursAgo, {
    release, installed: '3.30.32', announced: '3.30.33', installedAnnounced: null, posted,
  });
const errorRow = (hoursAgo: number, stage: string, release?: unknown): string =>
  row(hoursAgo, {
    outcome: 'error', stage,
    ...(release === undefined ? {} : { release }),
  });
const lockedRow = (hoursAgo: number, release?: unknown): string =>
  row(hoursAgo, {
    outcome: 'locked', stage: 'lock',
    ...(release === undefined ? {} : { release }),
  });

const journalText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeJournal = (content: string | string[], name = 'release-announce.jsonl'): string => {
  const dir = path.join(home, '.ashlr', 'vision', 'leader');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, Array.isArray(content) ? journalText(content) : content);
  return file;
};

/** n rows for one builder spread across `days` distinct UTC days ending yesterday. */
const series = (make: (day: number, hour: number) => string, days: number, perDay = 1): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(make(d * 24 + i, i * 2));
  }
  return rows;
};

describe('parseReleaseAnnounceJournal', () => {
  it('parses every writer row shape and keeps release presence distinct', () => {
    const { rows, invalidRows } = parseReleaseAnnounceJournal(journalText([
      okRow(1, { version: '3.30.33', live: true, detail: null }, 1),
      okRow(2, null),
      errorRow(3, 'post'),
      errorRow(4, 'read', null),
      lockedRow(5, { version: '3.30.34', live: false, detail: 'feed unavailable or unsupported' }),
      'not json',
      '{"v":2,"at":"2026-11-22T00:00:00Z","outcome":"ok","stage":"write"}',
      '{"v":1,"at":"not-a-date","outcome":"ok","stage":"write"}',
      '{"v":1,"at":"2026-11-22T00:00:00Z","outcome":"bogus","stage":"write"}',
      '{"v":1,"at":"2026-11-22T00:00:00Z","outcome":"ok","stage":"bogus"}',
      '{"v":1,"at":"2026-11-22T00:00:00Z","outcome":"ok","stage":"write","release":{"version":"1.2.3"}}',
      '{"v":1,"at":"2026-11-22T00:00:00Z","outcome":"ok","stage":"write","posted":-1}',
    ]));
    expect(invalidRows).toBe(6);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ outcome: 'ok', release: 'observed', version: '3.30.33', live: true, posted: 1 });
    expect(rows[1]).toMatchObject({ release: 'unobserved', live: null });
    expect(rows[2]).toMatchObject({ outcome: 'error', stage: 'post', release: 'absent' });
    expect(rows[3]).toMatchObject({ outcome: 'error', stage: 'read', release: 'unobserved' });
    expect(rows[4]).toMatchObject({ outcome: 'locked', stage: 'lock', live: false, detail: 'feed unavailable or unsupported' });
  });

  it('scrubs and caps journal-recorded detail text', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const { rows } = parseReleaseAnnounceJournal(journalText([
      okRow(1, { version: '3.30.33', live: false, detail: `feed down ${token}` }),
    ]));
    expect(rows[0]!.detail).not.toContain(token);
    expect(rows[0]!.detail).toContain('feed down');
  });
});

describe('foldReleaseAnnounceEvidence + announceContext', () => {
  it('counts error rows per stage and locked rows once', () => {
    const { rows } = parseReleaseAnnounceJournal(journalText([
      errorRow(1, 'post'), errorRow(26, 'post'), errorRow(50, 'post'),
      errorRow(1, 'write'), errorRow(26, 'write'),
      lockedRow(1), lockedRow(26), lockedRow(50),
      okRow(1, { version: '3.30.33', live: true, detail: null }, 2),
    ]));
    const fold = foldReleaseAnnounceEvidence(rows, { nowMs: NOW_MS });
    const post = fold.cells.get('error:post')!;
    expect(post.count).toBe(3);
    expect(post.days.size).toBe(3);
    const write = fold.cells.get('error:write')!;
    expect(write.count).toBe(2);
    const locked = fold.cells.get('locked:-')!;
    expect(locked.count).toBe(3);
    expect(locked.stage).toBeNull();
    const ctx = announceContext(rows, { startMs: NOW_MS - RELEASE_ANNOUNCE_WINDOW_MS, untilMs: NOW_MS + 60_000 });
    expect(ctx.postedPasses).toBe(1);
    expect(ctx.observedRows).toBe(1);
  });

  it('groups not-live rows by version and tracks first/last/detail', () => {
    const notLive = { version: '3.30.34', live: false, detail: 'feed unavailable or unsupported' };
    const { rows } = parseReleaseAnnounceJournal(journalText([
      okRow(1, notLive), okRow(30, notLive), okRow(50, { ...notLive, detail: 'desktop asset evidence incomplete; retry' }),
      okRow(1, { version: '3.30.35', live: true, detail: null }),
      okRow(2, { version: 'not-semver!', live: false, detail: null }),
    ]));
    const fold = foldReleaseAnnounceEvidence(rows, { nowMs: NOW_MS });
    expect(fold.notLive.size).toBe(1);
    const stat = fold.notLive.get('3.30.34')!;
    expect(stat.count).toBe(3);
    expect(stat.firstMs).toBe(NOW_MS - 50 * HOUR);
    expect(stat.lastMs).toBe(NOW_MS - 1 * HOUR);
    expect(stat.details).toEqual(['feed unavailable or unsupported', 'desktop asset evidence incomplete; retry']);
    expect(stat.days.size).toBe(3);
  });
});

describe('releaseAnnounceBacklogItems', () => {
  it('emits one item per error stage at the recurring bars', async () => {
    const items = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        ...series((h) => errorRow(h, 'post'), 3),
        ...series((h) => errorRow(h, 'write', { version: '3.30.33', live: true, detail: null }), 3),
        ...series((h) => lockedRow(h), 3),
        ...series((h) => okRow(h, null), 3),
        okRow(1, { version: '3.30.33', live: true, detail: null }, 1),
      ]),
    });
    expect(items).toHaveLength(4);
    const post = items.find((i) => i.id.includes('pass-error') && i.prompt.includes('owner-thread post'))!;
    const write = items.find((i) => i.id.includes('pass-error') && i.prompt.includes('state-file write'))!;
    const locked = items.find((i) => i.id.includes('pass-locked'))!;
    const unobserved = items.find((i) => i.id.includes('release-unobserved'))!;
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'release-announcement' });
      expect(item.prompt).toContain('release-announce.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    expect(post.id).toMatch(/^release-announce-pass-error-[0-9a-f]{16}$/);
    expect(post.prompt).toContain("'error' row(s)");
    expect(post.prompt).toContain('postLeaderMessage');
    expect(write.prompt).toContain('writePrivateFileAtomic');
    expect(locked.prompt).toContain('release-announce.json.lock');
    expect(locked.prompt).toContain('acquireLocalStoreLockWithOutcome');
    expect(unobserved.prompt).toContain('release:null');
    expect(unobserved.prompt).toContain('gh api repos/ashlrai/phantom/releases/latest');
  });

  it('emits a not-live item for a version stuck past the span bar and still arriving', async () => {
    const items = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        // 3.30.34 not-live for ~50h, newest row 1h ago — still stuck.
        ...series((h) => okRow(h, { version: '3.30.34', live: false, detail: 'feed unavailable or unsupported' }), 3),
        okRow(1, { version: '3.30.34', live: false, detail: 'desktop asset evidence incomplete; retry; missing or invalid: latest.json' }),
        // A healthy live release posts context only.
        okRow(2, { version: '3.30.33', live: true, detail: null }, 1),
      ]),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^release-announce-release-not-live-[0-9a-f]{16}$/);
    expect(item.title).toContain('3.30.34');
    expect(item.prompt).toContain('live:false');
    expect(item.prompt).toContain('feed unavailable or unsupported');
    expect(item.prompt).toContain('latest.json');
    expect(item.prompt).toContain('observeMilestones');
    expect(item.prompt).toContain('no-change');
  });

  it('keeps cells quiet below the row, day, span or recency bars', async () => {
    // Fewer than MIN_ROWS adverse rows.
    const few = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([errorRow(1, 'post'), errorRow(30, 'post')]),
    });
    expect(few).toEqual([]);
    // Three error rows but all on one UTC day.
    const oneDay = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        errorRow(1, 'post'), errorRow(2, 'post'), errorRow(3, 'post'),
      ]),
    });
    expect(oneDay).toEqual([]);
    // Not-live span under 24h.
    const shortSpan = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        okRow(1, { version: '3.30.34', live: false, detail: null }),
        okRow(10, { version: '3.30.34', live: false, detail: null }),
        okRow(20, { version: '3.30.34', live: false, detail: null }),
      ]),
    });
    expect(shortSpan).toEqual([]);
    // Not-live span over 24h but the newest row is stale — the signal resolved or the pass stopped.
    const stale = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        okRow(RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS / HOUR + 28, { version: '3.30.34', live: false, detail: null }),
        okRow(30, { version: '3.30.34', live: false, detail: null }),
        okRow(RELEASE_ANNOUNCE_NOT_LIVE_RECENT_MS / HOUR + 2, { version: '3.30.34', live: false, detail: null }),
      ]),
    });
    expect(stale).toEqual([]);
    expect(RELEASE_ANNOUNCE_MIN_ROWS).toBe(3);
    expect(RELEASE_ANNOUNCE_MIN_DAYS).toBe(2);
    expect(RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS).toBe(DAY);
  });

  it('never folds healthy or absent-release rows into adverse cells', async () => {
    const items = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        ...series((h) => okRow(h, { version: '3.30.33', live: true, detail: null }, 1), 4),
        // error rows whose read never returned carry no release key —
        // they are pass-error evidence only when they recur, and never
        // count as release:null observations.
        ...series((h) => errorRow(h, 'read'), 3),
        ...series((h) => okRow(h, null), 2),
      ]),
    });
    // The read-stage errors DO recur — that is their own cell. The two
    // unobserved rows stay below the bar and absent-release error rows
    // add nothing to it.
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('pass-error');
    expect(items[0]!.prompt).toContain('release/installed reads');
  });

  it('emits only for the fleet repository', async () => {
    const file = writeJournal(series((h) => errorRow(h, 'post'), 3));
    expect(await releaseAnnounceBacklogItems({ repo: 'ashlrai/lexicon', journalPath: file, now: NOW_MS })).toEqual([]);
    expect(await releaseAnnounceBacklogItems({ repo: '', journalPath: file, now: NOW_MS })).toEqual([]);
    const items = await releaseAnnounceBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: file, now: NOW_MS });
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for a missing, unreadable or empty journal', async () => {
    expect(await releaseAnnounceBacklogItems({ repo: REPO, journalPath: path.join(home, 'no-such.jsonl'), now: NOW_MS })).toEqual([]);
    const dir = path.join(home, 'runs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bad.jsonl'), 'garbage\nnot json\n');
    expect(await releaseAnnounceBacklogItems({ repo: REPO, journalPath: path.join(dir, 'bad.jsonl'), now: NOW_MS })).toEqual([]);
    expect(await releaseAnnounceBacklogItems({ repo: REPO, journalPath: writeJournal(''), now: NOW_MS })).toEqual([]);
  });

  it('drops rows outside the window and past the future skew', async () => {
    const old = RELEASE_ANNOUNCE_WINDOW_MS / DAY + 1;
    const items = await releaseAnnounceBacklogItems({
      repo: REPO, now: NOW_MS,
      journalPath: writeJournal([
        ...series((h) => errorRow(h, 'post'), 3),
        ...series((d) => errorRow((old + d) * 24, 'post'), 3),
        ...series((d) => errorRow(-d * 24 - 2, 'post'), 3),
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('3 \'error\' row(s)');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeJournal([
      ...series((h) => errorRow(h, 'post'), 3),
      ...series((h) => okRow(h, { version: '3.30.34', live: false, detail: null }), 3),
    ]);
    const first = await releaseAnnounceBacklogItems({ repo: REPO, journalPath: file, now: NOW_MS });
    const second = await releaseAnnounceBacklogItems({ repo: REPO, journalPath: file, now: NOW_MS });
    expect(first.length).toBe(2);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // The not-live id binds the version, the error id the stage.
    expect(first.find((i) => i.id.includes('not-live'))!.id).not.toBe(first.find((i) => i.id.includes('pass-error'))!.id);
  });

  it('honours the item limit', async () => {
    const lines = [
      ...series((h) => errorRow(h, 'post'), 3),
      ...series((h) => errorRow(h, 'write'), 3),
      ...series((h) => errorRow(h, 'read'), 3),
      ...series((h) => lockedRow(h), 3),
      ...series((h) => okRow(h, null), 3),
    ];
    const all = await releaseAnnounceBacklogItems({ repo: REPO, journalPath: writeJournal(lines), now: NOW_MS });
    expect(all.length).toBe(5);
    const one = await releaseAnnounceBacklogItems({ repo: REPO, journalPath: writeJournal(lines), now: NOW_MS, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('reads the default journal under ~/.ashlr/vision/leader/', async () => {
    writeJournal(series((h) => errorRow(h, 'post'), 3));
    const items = await releaseAnnounceBacklogItems({ repo: REPO, now: NOW_MS });
    expect(items).toHaveLength(1);
  });
});

describe('runReleaseAnnouncement journal', () => {
  const stateDir = () => path.join(home, 'leader-state');
  const journalPath = () => path.join(stateDir(), 'release-announce.jsonl');
  const journalRows = (): Array<Record<string, unknown>> =>
    fs.readFileSync(journalPath(), 'utf8').split('\n').filter(l => l.trim() !== '').map(l => JSON.parse(l) as Record<string, unknown>);
  const deps = (over: Partial<ReleaseAnnounceDeps> = {}): ReleaseAnnounceDeps => ({
    stateDir: stateDir(),
    readRelease: async () => ({ version: '3.30.33', live: true }) as ObservedRelease,
    readInstalled: () => '3.30.32',
    post: () => {},
    now: () => new Date('2026-11-23T00:00:00Z'),
    ...over,
  });

  it('appends one ok row per pass with the observation and post count', async () => {
    const posted: string[] = [];
    await runReleaseAnnouncement(deps({ post: t => { posted.push(t); } }));
    await runReleaseAnnouncement(deps({ post: t => { posted.push(t); } }));
    const rows = journalRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      v: 1, at: '2026-11-23T00:00:00.000Z', outcome: 'ok', stage: 'write',
      release: { version: '3.30.33', live: true, detail: null },
      installed: '3.30.32', announced: '3.30.33', installedAnnounced: null, posted: 1,
    });
    // Second pass: already announced, nothing new to post.
    expect(rows[1]).toMatchObject({ outcome: 'ok', posted: 0, announced: '3.30.33' });
  });

  it('journals release:null and not-live detail honestly', async () => {
    await runReleaseAnnouncement(deps({ readRelease: async () => null }));
    await runReleaseAnnouncement(deps({
      readRelease: async () => ({ version: '3.30.34', live: false, detail: 'feed unavailable or unsupported' }),
    }));
    const rows = journalRows();
    expect(rows[0]).toMatchObject({ outcome: 'ok', release: null });
    expect(rows[1]).toMatchObject({
      outcome: 'ok',
      release: { version: '3.30.34', live: false, detail: 'feed unavailable or unsupported' },
    });
  });

  it('journals a locked row when the state lock is held and still returns skipped', async () => {
    fs.mkdirSync(stateDir(), { recursive: true });
    const held = acquireLocalStoreLockWithOutcome(path.join(stateDir(), 'release-announce.json.lock'));
    expect(held.state).toBe('acquired');
    try {
      const result = await runReleaseAnnouncement(deps());
      expect(result).toEqual({ posted: [], skipped: 'locked' });
    } finally {
      if (held.state === 'acquired') releaseLocalStoreLock(held.lock);
    }
    const rows = journalRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'locked', stage: 'lock', release: { version: '3.30.33', live: true } });
  });

  it('journals error rows with the dying stage and rethrows', async () => {
    await expect(runReleaseAnnouncement(deps({
      post: () => { throw new Error('thread down'); },
    }))).rejects.toThrow('thread down');
    await expect(runReleaseAnnouncement(deps({
      readRelease: async () => { throw new Error('github down'); },
    }))).rejects.toThrow('github down');
    const rows = journalRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ outcome: 'error', stage: 'post', release: { version: '3.30.33', live: true } });
    // The read threw before any observation: no release key at all.
    expect(rows[1]).toMatchObject({ outcome: 'error', stage: 'read' });
    expect('release' in rows[1]!).toBe(false);
  });

  it('a journal failure never fails or delays the announcement', async () => {
    fs.mkdirSync(stateDir(), { recursive: true });
    // A directory at the journal path makes every append fail.
    fs.mkdirSync(journalPath());
    const posted: string[] = [];
    const result = await runReleaseAnnouncement(deps({ post: t => { posted.push(t); } }));
    expect(result.skipped).toBeNull();
    expect(posted).toHaveLength(1);
    expect(fs.statSync(journalPath()).isDirectory()).toBe(true);
  });

  it('compacts the journal to its newest whole rows past the byte cap', async () => {
    fs.mkdirSync(stateDir(), { recursive: true });
    // ~1.2 MiB of filler rows forces the next append through compaction.
    const line = '{"v":1,"at":"2026-01-01T00:00:00.000Z","outcome":"ok","stage":"write","release":null}\n';
    const target = 1200 * 1024;
    let content = '';
    while (Buffer.byteLength(content) < target) content += line;
    fs.writeFileSync(journalPath(), content);
    await runReleaseAnnouncement(deps());
    const text = fs.readFileSync(journalPath(), 'utf8');
    expect(fs.statSync(journalPath()).size).toBeLessThan(1024 * 1024);
    const lines = text.split('\n').filter(l => l.trim() !== '');
    const last = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
    expect(last).toMatchObject({ v: 1, outcome: 'ok', at: '2026-11-23T00:00:00.000Z' });
    // The retained tail still parses as whole rows only.
    for (const l of lines.slice(-3)) expect(() => JSON.parse(l)).not.toThrow();
  });
});

describe('discoverBacklog integration', () => {
  it('appends release-announce items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      writeJournal(series((h) => errorRow(h, 'post'), 3));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const announce = first.items.filter((i) => i.id.startsWith('release-announce-'));
      expect(announce.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(announce)).toBe(announce.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('release-announce-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('release-announce-'))).toHaveLength(announce.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
