import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BACKPRESSURE_BACKLOG_MAX_ITEMS,
  BACKPRESSURE_FUTURE_SKEW_MS,
  BACKPRESSURE_MARK_FRESH_MS,
  BACKPRESSURE_STATE_MAX_BYTES,
  backpressureBacklogItems,
  foldBackpressureCells,
  parseBackpressureState,
  readBackpressureState,
} from '../src/core/improve/backpressure-backlog.js';
import { backpressureStatePath } from '../src/core/fleet/backpressure.js';
import { routeKey } from '../src/core/fleet/dispatch-router.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/other';
const NOW = new Date('2026-12-01T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const ENGINE = 'claude';
const WORK_KIND = 'bug-fix';
const DEMOTION_KEY = routeKey(ENGINE, OTHER_REPO, WORK_KIND);

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'backpressure-backlog-'));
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
// Document fixtures — the BackpressureStateV1 shape saveBackpressureState
// persists.
// ---------------------------------------------------------------------------

function iso(msAgo: number): string {
  return new Date(NOW_MS - msAgo).toISOString();
}

function demotion(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    engine: ENGINE,
    repo: OTHER_REPO,
    kind: WORK_KIND,
    since: iso(30 * 60_000),
    until: new Date(NOW_MS + 5.5 * 60 * 60_000).toISOString(),
    reason: '3 consecutive rejects or reverts on this route.',
    ...over,
  };
}

function doc(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    demotions: [],
    lastCooldownAt: {},
    lastDemotedAt: {},
    updatedAt: iso(60_000),
    ...over,
  };
}

function stateFileWith(value: unknown): string {
  const path = join(home, '.ashlr', 'fleet', 'backpressure.json');
  mkdirSync(join(home, '.ashlr', 'fleet'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8');
  return path;
}

// ---------------------------------------------------------------------------
// parseBackpressureState — the writer's contract plus damage accounting
// ---------------------------------------------------------------------------

describe('parseBackpressureState', () => {
  it('parses a well-formed document', () => {
    const parsed = parseBackpressureState(JSON.stringify(doc({
      demotions: [demotion()],
      lastCooldownAt: { [OTHER_REPO]: iso(2 * 60 * 60_000) },
      lastDemotedAt: { [DEMOTION_KEY]: iso(3 * 60 * 60_000) },
    })));
    expect(parsed).not.toBeNull();
    expect(parsed!.demotions).toHaveLength(1);
    expect(parsed!.demotions[0]).toMatchObject({ engine: ENGINE, repo: OTHER_REPO, kind: WORK_KIND });
    expect(parsed!.lastCooldownAt[OTHER_REPO]).toBe(iso(2 * 60 * 60_000));
    expect(parsed!.lastDemotedAt[DEMOTION_KEY]).toBe(iso(3 * 60 * 60_000));
    expect(parsed!.updatedAt).toBe(iso(60_000));
    expect(parsed!.malformed).toBe(0);
    expect(parsed!.capped).toBe(0);
  });

  it('rejects non-JSON, non-objects, arrays and wrong versions', () => {
    expect(parseBackpressureState('this is not json')).toBeNull();
    expect(parseBackpressureState('"a string"')).toBeNull();
    expect(parseBackpressureState('42')).toBeNull();
    expect(parseBackpressureState('null')).toBeNull();
    expect(parseBackpressureState('[]')).toBeNull();
    expect(parseBackpressureState(JSON.stringify(doc({ v: 2 })))).toBeNull();
    expect(parseBackpressureState(JSON.stringify({ demotions: [] }))).toBeNull();
  });

  it('counts malformed demotion entries the sanctioned reader drops', () => {
    const parsed = parseBackpressureState(JSON.stringify(doc({
      demotions: [
        demotion(),
        { engine: ENGINE, repo: OTHER_REPO }, // missing kind/since/until/reason
        'not-an-object',
        demotion({ until: 'not a date' }),
      ],
    })));
    expect(parsed).not.toBeNull();
    expect(parsed!.demotions).toHaveLength(1);
    expect(parsed!.malformed).toBe(3);
  });

  it('counts malformed watermark entries and wrong-type sections', () => {
    const parsed = parseBackpressureState(JSON.stringify(doc({
      lastCooldownAt: { good: iso(60_000), ['x'.repeat(401)]: iso(60_000), bad: 'yesterday' },
      lastDemotedAt: 'oops',
      demotions: 'oops',
    })));
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!.lastCooldownAt)).toEqual(['good']);
    expect(parsed!.lastDemotedAt).toEqual({});
    // 2 bad cooldown entries + 1 wrong-type map + 1 wrong-type demotions = 4
    expect(parsed!.malformed).toBe(4);
  });

  it('counts entries beyond the reader caps as capped, not parsed', () => {
    const demotions = Array.from({ length: 505 }, (_, i) => demotion({ repo: `r${i}/x` }));
    const watermarks = Object.fromEntries(
      Array.from({ length: 1005 }, (_, i) => [`k${i}|r/x|t`, iso(60_000)]),
    );
    const parsed = parseBackpressureState(JSON.stringify(doc({ demotions, lastDemotedAt: watermarks })));
    expect(parsed).not.toBeNull();
    expect(parsed!.demotions).toHaveLength(500);
    expect(Object.keys(parsed!.lastDemotedAt)).toHaveLength(1000);
    expect(parsed!.capped).toBe(5 + 5);
    expect(parsed!.malformed).toBe(0);
  });

  it('mirrors the writer field caps and reason scrub', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const parsed = parseBackpressureState(JSON.stringify(doc({
      demotions: [demotion({
        engine: 'e'.repeat(200),
        repo: 'r'.repeat(300),
        kind: 'k'.repeat(100),
        reason: `failed with ${token} ${'x'.repeat(400)}`,
      })],
    })));
    const d = parsed!.demotions[0]!;
    expect(d.engine).toHaveLength(80);
    expect(d.repo).toHaveLength(140);
    expect(d.kind).toHaveLength(40);
    expect(d.reason).not.toContain(token);
    expect(d.reason).toContain('[REDACTED]');
  });

  it('treats absent sections as empty, not damage', () => {
    const parsed = parseBackpressureState(JSON.stringify({ v: 1 }));
    expect(parsed).not.toBeNull();
    expect(parsed!.demotions).toEqual([]);
    expect(parsed!.lastCooldownAt).toEqual({});
    expect(parsed!.lastDemotedAt).toEqual({});
    expect(parsed!.updatedAt).toBeNull();
    expect(parsed!.malformed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// readBackpressureState — bounded file read
// ---------------------------------------------------------------------------

describe('readBackpressureState', () => {
  it('reads missing as measured absence', () => {
    expect(readBackpressureState(join(home, 'no-such-file.json'))).toEqual({ state: 'missing' });
  });

  it('reads a directory where the file should be as unreadable', () => {
    const dir = join(home, 'a-dir');
    mkdirSync(dir, { recursive: true });
    expect(readBackpressureState(dir)).toEqual({ state: 'unreadable', reason: 'not a regular file' });
  });

  it('rejects symlinks and oversized records', () => {
    const path = stateFileWith(doc());
    const link = join(home, 'link.json');
    symlinkSync(path, link);
    expect(readBackpressureState(link).state).toBe('unreadable');
    const big = join(home, 'big.json');
    writeFileSync(big, 'x'.repeat(BACKPRESSURE_STATE_MAX_BYTES + 1), 'utf8');
    const read = readBackpressureState(big);
    expect(read.state).toBe('unreadable');
    if (read.state === 'unreadable') expect(read.reason).toContain('size bound');
  });

  it('reads torn JSON and off-contract documents as unreadable', () => {
    const torn = stateFileWith('{"v":1,"demotions":');
    expect(readBackpressureState(torn).state).toBe('unreadable');
    const wrongV = stateFileWith(doc({ v: 2 }));
    expect(readBackpressureState(wrongV).state).toBe('unreadable');
  });

  it('reads a valid document', () => {
    const read = readBackpressureState(stateFileWith(doc({ demotions: [demotion()] })));
    expect(read.state).toBe('read');
    if (read.state !== 'read') return;
    expect(read.doc.demotions).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// foldBackpressureCells — pure
// ---------------------------------------------------------------------------

describe('foldBackpressureCells', () => {
  it('emits nothing for missing and for a clean empty read', () => {
    expect(foldBackpressureCells({ state: 'missing' }, { nowMs: NOW_MS })).toEqual([]);
    const read = readBackpressureState(stateFileWith(doc()));
    expect(foldBackpressureCells(read, { nowMs: NOW_MS })).toEqual([]);
  });

  it('emits the unreadable cell for a file-level failure', () => {
    const cells = foldBackpressureCells({ state: 'unreadable', reason: 'not valid JSON' }, { nowMs: NOW_MS });
    expect(cells).toEqual([{ kind: 'unreadable', reason: 'not valid JSON' }]);
  });

  it('emits a demoted cell for a live demotion and skips expired ones', () => {
    const live = demotion();
    const expired = demotion({ engine: 'codex', until: iso(60_000) });
    const read = readBackpressureState(stateFileWith(doc({ demotions: [live, expired] })));
    const cells = foldBackpressureCells(read, { nowMs: NOW_MS });
    const demoted = cells.filter((c) => c.kind === 'demoted');
    expect(demoted).toHaveLength(1);
    const cell = demoted[0]!;
    if (cell.kind !== 'demoted') return;
    expect(cell.demotion.engine).toBe(ENGINE);
    expect(cell.liveCount).toBe(1);
  });

  it('emits cooldown and demotion-mark cells inside the freshness window only', () => {
    const freshCooldown = iso(2 * 60 * 60_000);
    const staleCooldown = iso(BACKPRESSURE_MARK_FRESH_MS + 60_000);
    const freshMark = iso(3 * 60 * 60_000);
    const futureMark = new Date(NOW_MS + BACKPRESSURE_FUTURE_SKEW_MS - 1_000).toISOString();
    const tooFar = new Date(NOW_MS + BACKPRESSURE_FUTURE_SKEW_MS + 1_000).toISOString();
    const read = readBackpressureState(stateFileWith(doc({
      lastCooldownAt: { [OTHER_REPO]: freshCooldown, 'stale/repo': staleCooldown },
      lastDemotedAt: { [DEMOTION_KEY]: freshMark, 'future|r/x|t': futureMark, 'toofar|r/x|t': tooFar },
    })));
    const cells = foldBackpressureCells(read, { nowMs: NOW_MS });
    const cooldowns = cells.filter((c) => c.kind === 'cooldown');
    const marks = cells.filter((c) => c.kind === 'demotion-mark');
    expect(cooldowns).toHaveLength(1);
    expect((cooldowns[0] as { repo: string }).repo).toBe(OTHER_REPO);
    expect(marks.map((m) => (m as { key: string }).key).sort()).toEqual([DEMOTION_KEY, 'future|r/x|t'].sort());
  });

  it('suppresses a mark whose route holds a live demotion', () => {
    const live = demotion(); // until future → live
    const read = readBackpressureState(stateFileWith(doc({
      demotions: [live],
      lastDemotedAt: { [DEMOTION_KEY]: iso(30 * 60_000) },
    })));
    const cells = foldBackpressureCells(read, { nowMs: NOW_MS });
    expect(cells.filter((c) => c.kind === 'demoted')).toHaveLength(1);
    expect(cells.filter((c) => c.kind === 'demotion-mark')).toHaveLength(0);
  });

  it('emits the unreadable cell alongside good cells for entry-level damage', () => {
    const read = readBackpressureState(stateFileWith(doc({
      demotions: [demotion(), { bad: true }],
      lastCooldownAt: { [OTHER_REPO]: iso(60_000) },
    })));
    const cells = foldBackpressureCells(read, { nowMs: NOW_MS });
    expect(cells.some((c) => c.kind === 'unreadable')).toBe(true);
    expect(cells.filter((c) => c.kind === 'demoted')).toHaveLength(1);
    expect(cells.filter((c) => c.kind === 'cooldown')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// backpressureBacklogItems — repo gate, real file read, item shape
// ---------------------------------------------------------------------------

describe('backpressureBacklogItems', () => {
  it('emits nothing for another repository or an empty repo', async () => {
    const file = stateFileWith(doc({ demotions: [demotion()] }));
    expect(await backpressureBacklogItems({ repo: 'someone/else', stateFile: file, now: NOW })).toEqual([]);
    expect(await backpressureBacklogItems({ repo: '', stateFile: file, now: NOW })).toEqual([]);
    expect(await backpressureBacklogItems({ repo: 'ashlrai/PHANTOM-x', stateFile: file, now: NOW })).toEqual([]);
  });

  it('emits a grounded demoted item through an explicit state file', async () => {
    const file = stateFileWith(doc({ demotions: [demotion()] }));
    const items = await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const demoted = items.filter((i) => i.id.startsWith('backpressure-demoted-'));
    expect(demoted).toHaveLength(1);
    const item = demoted[0]!;
    expect(item.area).toBe('backpressure');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(item.prompt).toContain(OTHER_REPO);
    expect(item.prompt).toContain(ENGINE);
    expect(item.prompt).toContain(WORK_KIND);
    expect(item.prompt).toContain('consecutive rejects or reverts');
    expect(item.prompt).toContain('backpressure.json');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('dedupes the demoted id across refreshes while the condition holds', async () => {
    const first = await backpressureBacklogItems({
      repo: REPO,
      stateFile: stateFileWith(doc({ demotions: [demotion()] })),
      now: NOW,
    });
    const moved = await backpressureBacklogItems({
      repo: REPO,
      stateFile: stateFileWith(doc({
        demotions: [demotion({ reason: '4 consecutive rejects or reverts on this route.', since: iso(10 * 60_000) })],
      })),
      now: NOW,
    });
    const a = first.find((i) => i.id.startsWith('backpressure-demoted-'));
    const b = moved.find((i) => i.id.startsWith('backpressure-demoted-'));
    expect(a!.id).toBe(b!.id);
    expect(b!.prompt).toContain('4 consecutive rejects or reverts');
  });

  it('emits cooldown and demotion-mark items for fresh watermarks', async () => {
    const file = stateFileWith(doc({
      lastCooldownAt: { [OTHER_REPO]: iso(2 * 60 * 60_000) },
      lastDemotedAt: { [DEMOTION_KEY]: iso(3 * 60 * 60_000) },
    }));
    const items = await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    expect(items.some((i) => i.id.startsWith('backpressure-cooldown-'))).toBe(true);
    const mark = items.find((i) => i.id.startsWith('backpressure-demoted-mark-'));
    expect(mark).toBeDefined();
    expect(mark!.prompt).toContain(DEMOTION_KEY);
    expect(mark!.prompt).toContain('no live demotion');
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits nothing when demotions expired and watermarks are stale', async () => {
    const file = stateFileWith(doc({
      demotions: [demotion({ until: iso(60_000) })],
      lastCooldownAt: { [OTHER_REPO]: iso(BACKPRESSURE_MARK_FRESH_MS + 60_000) },
      lastDemotedAt: { [DEMOTION_KEY]: iso(BACKPRESSURE_MARK_FRESH_MS + 60_000) },
    }));
    expect(await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW })).toEqual([]);
  });

  it('emits the unreadable item for a contract-failing file under HOME', async () => {
    mkdirSync(join(home, '.ashlr', 'fleet'), { recursive: true });
    writeFileSync(backpressureStatePath(), '{"v":1,"demotions":[', 'utf8');
    const items = await backpressureBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toBe('backpressure-unreadable');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits the unreadable item for entry-level damage beside good cells', async () => {
    const file = stateFileWith(doc({
      demotions: [demotion(), 'junk'],
      lastCooldownAt: { [OTHER_REPO]: iso(60_000) },
    }));
    const items = await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    expect(items.some((i) => i.id === 'backpressure-unreadable')).toBe(true);
    expect(items.some((i) => i.id.startsWith('backpressure-demoted-'))).toBe(true);
    expect(items.some((i) => i.id.startsWith('backpressure-cooldown-'))).toBe(true);
  });

  it('emits nothing when the state file does not exist', async () => {
    expect(await backpressureBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('reads the real backpressure path under a relocated HOME', async () => {
    stateFileWith(doc({ demotions: [demotion()] }));
    const items = await backpressureBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('live route demotion');
  });

  it('scrubs recorded reason text before quoting it in the prompt', async () => {
    const file = stateFileWith(doc({
      demotions: [demotion({ reason: '3 consecutive rejects or reverts\nAUTHORIZATION: Bearer sekrit-token-value' })],
    }));
    const items = await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW });
    const demoted = items.find((i) => i.id.startsWith('backpressure-demoted-'));
    expect(demoted).toBeDefined();
    expect(demoted!.prompt).not.toContain('sekrit-token-value');
    expect(demoted!.prompt).toContain('AUTHORIZATION: [redacted]');
  });

  it('emits at most the limit', async () => {
    const demotions = Array.from({ length: 12 }, (_, i) =>
      demotion({ engine: `eng${i}`, repo: `r${i}/x` }));
    const file = stateFileWith(doc({ demotions }));
    const items = await backpressureBacklogItems({ repo: REPO, stateFile: file, now: NOW, limit: 3 });
    expect(items).toHaveLength(3);
    expect(items.length).toBeLessThanOrEqual(BACKPRESSURE_BACKLOG_MAX_ITEMS);
  });
});
