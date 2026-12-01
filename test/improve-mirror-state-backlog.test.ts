import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MIRROR_STATE_ATTEMPT_FRESH_MS,
  MIRROR_STATE_BACKLOG_MAX_ITEMS,
  MIRROR_STATE_FUTURE_SKEW_MS,
  MIRROR_STATE_MAX_RECORDS,
  MIRROR_STATE_RECORD_MAX_BYTES,
  foldMirrorStateCells,
  mirrorStateBacklogItems,
  parseMirrorStateRecord,
  readMirrorStateDir,
  type MirrorStateDirRead,
  type MirrorStateFileEntry,
} from '../src/core/improve/mirror-state-backlog.js';
import { mirrorStateRoot, mirrorSlug } from '../src/core/fleet/mirrors.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const SLUG = mirrorSlug(REPO);
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_MS = NOW.getTime();

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'mirror-state-backlog-'));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Record fixtures — the MirrorStateV1 shape writeMirrorState persists.
// ---------------------------------------------------------------------------

function iso(msAgo: number): string {
  return new Date(NOW_MS - msAgo).toISOString();
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    nameWithOwner: REPO,
    path: join(home, '.ashlr', 'fleet', 'mirrors', SLUG),
    base: 'master',
    originUrl: 'https://github.com/ashlrai/phantom',
    createdAt: iso(60 * 60_000),
    lastSyncAt: iso(60_000),
    lastSyncOk: false,
    headSha: 'a'.repeat(40),
    lastError: 'fetch failed: could not read Username for https://github.com',
    lastAuth: 'token',
    deps: {
      status: 'installed',
      manager: 'npm',
      key: 'b'.repeat(64),
      at: iso(60_000),
      nodeModulesIno: 1234,
      nodeModulesMtimeMs: 1700000000000,
      error: null,
    },
    ...over,
  };
}

/** A record file name that satisfies the writer's statePath invariant. */
function fileNameFor(nameWithOwner: string): string {
  return `${mirrorSlug(nameWithOwner)}.json`;
}

function stateDirWith(files: Record<string, string>): string {
  const dir = join(home, '.ashlr', 'fleet', 'mirror-state');
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text, 'utf8');
  }
  return dir;
}

function readOf(files: MirrorStateFileEntry[], truncated = false): MirrorStateDirRead {
  return { state: 'read', files, truncated };
}

function entry(file: string, rec: Record<string, unknown> | null, reason: string | null = null): MirrorStateFileEntry {
  return { file, ok: reason === null, record: rec === null ? null : parseMirrorStateRecord(rec), reason };
}

/** An ok entry whose filename matches its record identity — the writer's shape. */
function okEntry(nameWithOwner: string, over: Record<string, unknown> = {}): MirrorStateFileEntry {
  return entry(fileNameFor(nameWithOwner), record({ nameWithOwner, ...over }));
}

// ---------------------------------------------------------------------------
// parseMirrorStateRecord — the writer's contract, canonically
// ---------------------------------------------------------------------------

describe('parseMirrorStateRecord', () => {
  it('parses a well-formed record', () => {
    const parsed = parseMirrorStateRecord(record());
    expect(parsed).not.toBeNull();
    expect(parsed!.nameWithOwner).toBe(REPO);
    expect(parsed!.base).toBe('master');
    expect(parsed!.lastSyncOk).toBe(false);
    expect(parsed!.lastSyncAt).toBe(iso(60_000));
    expect(parsed!.headSha).toBe('a'.repeat(40));
    expect(parsed!.lastError).toContain('could not read Username');
    expect(parsed!.lastAuth).toBe('token');
    expect(parsed!.deps).toMatchObject({ status: 'installed', error: null });
  });

  it('rejects non-objects, wrong versions and non-canonical identities', () => {
    expect(parseMirrorStateRecord(null)).toBeNull();
    expect(parseMirrorStateRecord('x')).toBeNull();
    expect(parseMirrorStateRecord([])).toBeNull();
    expect(parseMirrorStateRecord(record({ v: 2 }))).toBeNull();
    expect(parseMirrorStateRecord(record({ nameWithOwner: 'ashlrai/phantom.git' }))).toBeNull();
    expect(parseMirrorStateRecord(record({ nameWithOwner: ' ashlrai/phantom' }))).toBeNull();
    expect(parseMirrorStateRecord(record({ nameWithOwner: 'not a repo' }))).toBeNull();
    expect(parseMirrorStateRecord(record({ nameWithOwner: 42 }))).toBeNull();
  });

  it('keeps an off-contract deps block as no verdict, never record damage', () => {
    const parsed = parseMirrorStateRecord(record({ deps: { status: 'bogus' } }));
    expect(parsed).not.toBeNull();
    expect(parsed!.deps).toBeNull();
    const noDeps = parseMirrorStateRecord(record({ deps: null }));
    expect(noDeps!.deps).toBeNull();
  });

  it('coerces absent and mistyped fields the way readMirrorState does', () => {
    const parsed = parseMirrorStateRecord(record({
      lastSyncOk: 'yes',
      lastSyncAt: 1700000000000,
      headSha: 'not-a-sha',
      lastError: { message: 'x' },
      lastAuth: 'carrier-pigeon',
      deps: 'installed',
    }));
    expect(parsed).not.toBeNull();
    expect(parsed!.lastSyncOk).toBeNull();
    expect(parsed!.lastSyncAt).toBeNull();
    expect(parsed!.headSha).toBeNull();
    expect(parsed!.lastError).toBeNull();
    expect(parsed!.lastAuth).toBeNull();
    expect(parsed!.deps).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// readMirrorStateDir — bounded directory read
// ---------------------------------------------------------------------------

describe('readMirrorStateDir', () => {
  it('reads missing as measured absence', () => {
    expect(readMirrorStateDir(join(home, 'no-such-dir'))).toEqual({ state: 'missing' });
  });

  it('reads a file where the directory should be as missing (no records exist)', () => {
    const file = join(home, 'a-file');
    writeFileSync(file, 'x', 'utf8');
    expect(readMirrorStateDir(file)).toEqual({ state: 'missing' });
  });

  it('reads every *.json record and ignores dotfiles and non-json entries', () => {
    const dir = stateDirWith({
      [fileNameFor(REPO)]: JSON.stringify(record()),
      '.hidden.tmp': '{"v":1}',
      'notes.txt': 'hello',
      [fileNameFor('other/repo')]: JSON.stringify(record({ nameWithOwner: 'other/repo' })),
    });
    const read = readMirrorStateDir(dir);
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    expect(read.truncated).toBe(false);
    expect(read.files.map((f) => f.file)).toEqual([fileNameFor(REPO), fileNameFor('other/repo')]);
    expect(read.files.every((f) => f.ok)).toBe(true);
  });

  it('marks unparseable JSON unreadable but keeps contract-valid records ok', () => {
    const dir = stateDirWith({
      'torn__repo.json': 'this is not json',
      [fileNameFor('bad/two')]: JSON.stringify(record({ nameWithOwner: 'bad/two', lastSyncOk: 'maybe' })),
      [fileNameFor(REPO)]: JSON.stringify(record()),
    });
    const read = readMirrorStateDir(dir);
    if (read.state !== 'read') throw new Error('expected read');
    const torn = read.files.find((f) => f.file === 'torn__repo.json');
    expect(torn!.ok).toBe(false);
    expect(torn!.reason).toBe('not valid JSON');
    const two = read.files.find((f) => f.file === fileNameFor('bad/two'));
    expect(two!.ok).toBe(true);
    expect(two!.record!.lastSyncOk).toBeNull();
  });

  it('marks off-contract records (v !== 1, bad identity) unreadable', () => {
    const dir = stateDirWith({
      [fileNameFor('v2/repo')]: JSON.stringify(record({ v: 2, nameWithOwner: 'v2/repo' })),
      'weird__name.json': JSON.stringify(record({ nameWithOwner: 'weird/name.git' })),
    });
    const read = readMirrorStateDir(dir);
    if (read.state !== 'read') throw new Error('expected read');
    expect(read.files.every((f) => !f.ok && f.reason === 'fails the MirrorStateV1 contract')).toBe(true);
  });

  it('marks a basename that does not match the record identity unreadable', () => {
    const dir = stateDirWith({
      // Valid MirrorStateV1 content for ashlrai/phantom under a foreign name —
      // statePath would never produce this pairing, and readMirrorState
      // rejects it for every identity.
      'copy__phantom.json': JSON.stringify(record()),
      [fileNameFor(REPO)]: JSON.stringify(record({ lastSyncOk: true, lastError: null })),
    });
    const read = readMirrorStateDir(dir);
    if (read.state !== 'read') throw new Error('expected read');
    const copy = read.files.find((f) => f.file === 'copy__phantom.json');
    expect(copy!.ok).toBe(false);
    expect(copy!.reason).toBe('filename does not match the record identity');
    expect(read.files.find((f) => f.file === fileNameFor(REPO))!.ok).toBe(true);
  });

  it('rejects symlinks and oversized records', () => {
    const dir = join(home, '.ashlr', 'fleet', 'mirror-state');
    mkdirSync(dir, { recursive: true });
    const real = join(dir, fileNameFor(REPO));
    writeFileSync(real, JSON.stringify(record()), 'utf8');
    symlinkSync(real, join(dir, 'link__repo.json'));
    writeFileSync(join(dir, fileNameFor('huge/repo')), 'x'.repeat(MIRROR_STATE_RECORD_MAX_BYTES + 1), 'utf8');
    const read = readMirrorStateDir(dir);
    if (read.state !== 'read') throw new Error('expected read');
    const byFile = new Map(read.files.map((f) => [f.file, f]));
    expect(byFile.get(fileNameFor(REPO))!.ok).toBe(true);
    expect(byFile.get('link__repo.json')!.ok).toBe(false);
    expect(byFile.get(fileNameFor('huge/repo'))!.reason).toBe('record exceeds the size bound');
  });
});

// ---------------------------------------------------------------------------
// foldMirrorStateCells — pure
// ---------------------------------------------------------------------------

describe('foldMirrorStateCells', () => {
  it('emits nothing for missing and for a clean read', () => {
    expect(foldMirrorStateCells({ state: 'missing' }, { nowMs: NOW_MS })).toEqual([]);
    const read = readOf([okEntry(REPO, { lastSyncOk: true, lastError: null })]);
    expect(foldMirrorStateCells(read, { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits the unreadable cell for a directory-level failure', () => {
    const cells = foldMirrorStateCells({ state: 'unreadable', reason: 'cannot list the directory: EACCES' }, { nowMs: NOW_MS });
    expect(cells).toEqual([{ kind: 'unreadable', reason: 'cannot list the directory: EACCES', files: [] }]);
  });

  it('emits one unreadable cell naming contract-failing files', () => {
    const read = readOf([
      { file: 'bad__one.json', ok: false, record: null, reason: 'not valid JSON' },
      okEntry(REPO, { lastSyncOk: true, lastError: null }),
    ]);
    const cells = foldMirrorStateCells(read, { nowMs: NOW_MS });
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'unreadable' });
    expect((cells[0] as { files: string[] }).files).toEqual(['bad__one.json']);
  });

  it('emits a sync-failing cell for a fresh lastSyncOk:false record', () => {
    const cells = foldMirrorStateCells(readOf([okEntry(REPO)]), { nowMs: NOW_MS });
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.kind).toBe('sync-failing');
    if (cell.kind !== 'sync-failing') return;
    expect(cell.record.nameWithOwner).toBe(REPO);
    expect(cell.record.lastError).toContain('could not read Username');
    expect(cell.ageMs).toBe(60_000);
  });

  it('stays silent on lastSyncOk true/null and on missing or unparseable lastSyncAt', () => {
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncOk: true, lastError: null })]), { nowMs: NOW_MS })).toEqual([]);
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncOk: null })]), { nowMs: NOW_MS })).toEqual([]);
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: null })]), { nowMs: NOW_MS })).toEqual([]);
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: 'not a date' })]), { nowMs: NOW_MS })).toEqual([]);
  });

  it('stays silent on a stale failure — prep has not reached the mirror recently', () => {
    const stale = iso(MIRROR_STATE_ATTEMPT_FRESH_MS + 60_000);
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: stale })]), { nowMs: NOW_MS })).toEqual([]);
  });

  it('fires inside the freshness bound and tolerates the future skew', () => {
    const edge = iso(MIRROR_STATE_ATTEMPT_FRESH_MS - 1_000);
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: edge })]), { nowMs: NOW_MS })).toHaveLength(1);
    const future = new Date(NOW_MS + MIRROR_STATE_FUTURE_SKEW_MS - 1_000).toISOString();
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: future })]), { nowMs: NOW_MS })).toHaveLength(1);
    const tooFar = new Date(NOW_MS + MIRROR_STATE_FUTURE_SKEW_MS + 1_000).toISOString();
    expect(foldMirrorStateCells(readOf([okEntry(REPO, { lastSyncAt: tooFar })]), { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits one cell per failing mirror, sorted by canonical name', () => {
    const read = readOf([
      okEntry('zed/labs'),
      okEntry(REPO),
      okEntry('ok/repo', { lastSyncOk: true, lastError: null }),
    ]);
    const cells = foldMirrorStateCells(read, { nowMs: NOW_MS });
    const failing = cells.filter((c) => c.kind === 'sync-failing');
    expect(failing).toHaveLength(2);
    expect(failing.map((c) => (c as { record: { nameWithOwner: string } }).record.nameWithOwner)).toEqual([REPO, 'zed/labs']);
  });
});

// ---------------------------------------------------------------------------
// mirrorStateBacklogItems — repo gate, real dir read, item shape
// ---------------------------------------------------------------------------

describe('mirrorStateBacklogItems', () => {
  it('emits nothing for another repository or an empty repo', async () => {
    const dir = stateDirWith({ [fileNameFor(REPO)]: JSON.stringify(record()) });
    expect(await mirrorStateBacklogItems({ repo: 'someone/else', stateDir: dir, now: NOW })).toEqual([]);
    expect(await mirrorStateBacklogItems({ repo: '', stateDir: dir, now: NOW })).toEqual([]);
    expect(await mirrorStateBacklogItems({ repo: 'ashlrai/PHANTOM-x', stateDir: dir, now: NOW })).toEqual([]);
  });

  it('emits a grounded sync-failing item through an explicit state dir', async () => {
    const dir = stateDirWith({
      [fileNameFor(REPO)]: JSON.stringify(record({
        lastError: 'deps install failed: npm ci exited 1',
        deps: { status: 'failed', manager: 'npm', key: null, at: iso(60_000), nodeModulesIno: null, nodeModulesMtimeMs: null, error: 'npm ci exited 1' },
      })),
    });
    const items = await mirrorStateBacklogItems({ repo: REPO, stateDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('mirror-state');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.id).toMatch(/^mirrorstate-sync-failing-[0-9a-f]{16}$/);
    expect(item.prompt).toContain(REPO);
    expect(item.prompt).toContain('deps verdict is \'failed\'');
    expect(item.prompt).toContain('npm ci exited 1');
    expect(item.prompt).toContain('mirror-state');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('dedupes the sync-failing id across refreshes while the condition holds', async () => {
    const first = await mirrorStateBacklogItems({
      repo: REPO,
      stateDir: stateDirWith({ [fileNameFor(REPO)]: JSON.stringify(record()) }),
      now: NOW,
    });
    const moved = await mirrorStateBacklogItems({
      repo: REPO,
      stateDir: stateDirWith({ [fileNameFor(REPO)]: JSON.stringify(record({ lastError: 'a different failure', lastSyncAt: iso(30_000) })) }),
      now: NOW,
    });
    expect(first[0]!.id).toBe(moved[0]!.id);
    expect(moved[0]!.prompt).toContain('a different failure');
  });

  it('emits nothing when every record is healthy or the failure is stale', async () => {
    const healthy = stateDirWith({ [fileNameFor(REPO)]: JSON.stringify(record({ lastSyncOk: true, lastError: null })) });
    expect(await mirrorStateBacklogItems({ repo: REPO, stateDir: healthy, now: NOW })).toEqual([]);
    const staleDir = stateDirWith({ [fileNameFor(REPO)]: JSON.stringify(record({ lastSyncAt: iso(MIRROR_STATE_ATTEMPT_FRESH_MS + 60_000) })) });
    expect(await mirrorStateBacklogItems({ repo: REPO, stateDir: staleDir, now: NOW })).toEqual([]);
  });

  it('emits the unreadable item for contract-failing records under HOME', async () => {
    const dir = mirrorStateRoot();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'torn__repo.json'), '{"v":1,"nameWithOwner":"torn/repo",', 'utf8');
    writeFileSync(join(dir, fileNameFor(REPO)), JSON.stringify(record({ lastSyncOk: true, lastError: null })), 'utf8');
    const items = await mirrorStateBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('mirrorstate-unreadable');
    expect(items[0]!.prompt).toContain('torn__repo.json');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('reads the real mirror-state path under a relocated HOME', async () => {
    const dir = mirrorStateRoot();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileNameFor(REPO)), `${JSON.stringify(record())}\n`, 'utf8');
    const items = await mirrorStateBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lastSyncOk:false');
    expect(items[0]!.prompt).toContain('could not read Username');
  });

  it('emits nothing when the state directory does not exist', async () => {
    expect(await mirrorStateBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('scrubs recorded error text before quoting it in the prompt', async () => {
    const dir = stateDirWith({
      [fileNameFor(REPO)]: JSON.stringify(record({
        lastError: 'auth failed\nAUTHORIZATION: Bearer sekrit-token-value\nremote: denied',
      })),
    });
    const items = await mirrorStateBacklogItems({ repo: REPO, stateDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain('sekrit-token-value');
    expect(items[0]!.prompt).toContain('AUTHORIZATION: [redacted]');
  });

  it('emits at most the limit and states the file cap when the scan is truncated', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MIRROR_STATE_MAX_RECORDS + 5; i += 1) {
      const name = `repo${i}/x`;
      files[fileNameFor(name)] = JSON.stringify(record({ nameWithOwner: name }));
    }
    const dir = stateDirWith(files);
    const items = await mirrorStateBacklogItems({ repo: REPO, stateDir: dir, now: NOW, limit: 3 });
    expect(items).toHaveLength(3);
    expect(items.length).toBeLessThanOrEqual(MIRROR_STATE_BACKLOG_MAX_ITEMS);
    expect(items[0]!.prompt).toContain('file cap');
  });
});
