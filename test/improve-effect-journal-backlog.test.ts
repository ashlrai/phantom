import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EFFECT_JOURNAL_MAX_ITEMS,
  EFFECT_JOURNAL_MIN_UNATTESTED,
  EFFECT_JOURNAL_MIN_UNRESOLVED,
  EFFECT_JOURNAL_READ_LIMIT,
  effectJournalBacklogItems,
  foldEffectJournal,
} from '../src/core/improve/effect-journal-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';
import type {
  EffectJournalReadResult,
  EffectRecord,
  EffectSafety,
} from '../src/core/util/effect-journal.js';

vi.mock('../src/core/improve/effect-journal-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/effect-journal-backlog.js')>();
  return { ...actual, effectJournalBacklogItems: vi.fn(actual.effectJournalBacklogItems) };
});

const realFeed = (await vi.importActual<typeof import('../src/core/improve/effect-journal-backlog.js')>(
  '../src/core/improve/effect-journal-backlog.js',
)).effectJournalBacklogItems;
const feedMock = vi.mocked(effectJournalBacklogItems);

const REPO = 'ashlrai/phantom';
const NOW = () => Date.parse('2026-06-01T12:00:00.000Z');
/** Far enough before NOW to be stale under EFFECT_JOURNAL_STALE_MS. */
const OLD = '2026-01-01T00:00:00.000Z';
/** Inside the staleness bound at NOW — a possibly in-flight call. */
const RECENT = '2026-06-01T11:30:00.000Z';

let home: string;
let previousHome: string | undefined;
let previousAshlrHome: string | undefined;

beforeEach(() => {
  feedMock.mockReset();
  feedMock.mockImplementation(realFeed);
  previousHome = process.env.HOME;
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'effect-journal-backlog-'));
  process.env.HOME = home;
  delete process.env.ASHLR_HOME;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures — full EffectRecord shapes; the fold reads phase, resolution,
// safety, toolName and preparedAt only.
// ---------------------------------------------------------------------------

function journalRecord(
  phase: 'prepared' | 'committed' | 'resolved',
  spec: Record<string, unknown> = {},
): EffectRecord {
  const safety = (spec['safety'] as EffectSafety | undefined) ?? 'write';
  const base = {
    schemaVersion: 1 as const,
    effectId: 'a'.repeat(64),
    scopeHash: 'b'.repeat(64),
    generationHash: 'c'.repeat(64),
    taskHash: 'd'.repeat(64),
    ordinal: 1,
    toolName: 'write_file',
    toolCallHash: 'e'.repeat(64),
    argumentDigest: 'f'.repeat(64),
    safety,
    identityPolicy: safety === 'write' ? ('generation-bound' as const) : ('scope-bound' as const),
    ownerHash: '0'.repeat(64),
    preparedAt: OLD,
    attestation: '1'.repeat(64),
  };
  if (phase === 'prepared') {
    return { ...base, phase, revision: 1 as const, ...spec } as unknown as EffectRecord;
  }
  if (phase === 'committed') {
    return {
      ...base,
      phase,
      revision: 2 as const,
      committedAt: '2026-01-01T00:01:00.000Z',
      outcomeDigest: '2'.repeat(64),
      preparedAttestation: '3'.repeat(64),
      ...spec,
    } as unknown as EffectRecord;
  }
  return {
    ...base,
    phase,
    revision: 2 as const,
    resolution: 'abandoned',
    resolvedAt: '2026-01-01T00:02:00.000Z',
    evidenceDigest: '4'.repeat(64),
    preparedAttestation: '3'.repeat(64),
    ...spec,
  } as unknown as EffectRecord;
}

function journalRead(
  records: EffectRecord[],
  over: Partial<EffectJournalReadResult> = {},
): EffectJournalReadResult {
  return { records, sourceState: 'healthy', invalidRecords: 0, limitExceeded: false, ...over };
}

const stalePrepared = (n: number, spec: Record<string, unknown> = {}): EffectRecord[] =>
  Array.from({ length: n }, () => journalRecord('prepared', spec));

// ---------------------------------------------------------------------------
// foldEffectJournal — phase/resolution tallies and staleness proof.
// ---------------------------------------------------------------------------

describe('foldEffectJournal', () => {
  it('tallies phases, dispositions, stale prepared records, safety and tools', () => {
    const fold = foldEffectJournal(journalRead([
      journalRecord('prepared', { preparedAt: OLD, toolName: 'write_file', safety: 'write' }),
      journalRecord('prepared', { preparedAt: OLD, toolName: 'append_note', safety: 'append', identityPolicy: 'scope-bound' }),
      journalRecord('prepared', { preparedAt: RECENT, toolName: 'in_flight_tool' }),
      journalRecord('prepared', { preparedAt: 'not-a-date', toolName: 'mystery_tool' }),
      journalRecord('prepared', { preparedAt: '2027-01-01T00:00:00.000Z', toolName: 'future_tool' }),
      journalRecord('committed'),
      journalRecord('resolved', { resolution: 'abandoned' }),
      journalRecord('resolved', { resolution: 'attested-no-effect' }),
      journalRecord('resolved', { resolution: 'attested-committed' }),
    ]), NOW());

    expect(fold.sourceState).toBe('healthy');
    expect(fold.total).toBe(9);
    expect(fold.byPhase).toEqual({ prepared: 5, committed: 1, resolved: 3 });
    // Only the two OLD prepared records are stale: RECENT is inside the
    // bound, 'not-a-date' is unknown-age, the future timestamp cannot be
    // proven old.
    expect(fold.stalePrepared).toBe(2);
    expect(fold.unknownAgePrepared).toBe(1);
    expect(fold.staleBySafety).toEqual({ append: 1, proposal: 0, write: 1, exec: 0 });
    expect(fold.staleTools).toEqual([
      { tool: 'append_note', count: 1 },
      { tool: 'write_file', count: 1 },
    ]);
    expect(fold.oldestStaleAt).toBe(OLD);
    expect(fold.abandoned).toBe(1);
    expect(fold.noEffect).toBe(1);
    expect(fold.committedResolutions).toBe(1);
    expect(fold.invalidRecords).toBe(0);
    expect(fold.limitExceeded).toBe(false);
  });

  it('orders top tools by count then name and carries read flags through', () => {
    const fold = foldEffectJournal(journalRead([
      journalRecord('prepared', { toolName: 'beta_tool' }),
      journalRecord('prepared', { toolName: 'alpha_tool' }),
      journalRecord('prepared', { toolName: 'beta_tool' }),
      journalRecord('prepared', { toolName: 'beta_tool' }),
    ], { invalidRecords: 2, limitExceeded: true, sourceState: 'degraded' }), NOW());
    expect(fold.staleTools[0]).toEqual({ tool: 'beta_tool', count: 3 });
    expect(fold.staleTools).toEqual([
      { tool: 'beta_tool', count: 3 },
      { tool: 'alpha_tool', count: 1 },
    ]);
    expect(fold.invalidRecords).toBe(2);
    expect(fold.limitExceeded).toBe(true);
    expect(fold.sourceState).toBe('degraded');
  });
});

// ---------------------------------------------------------------------------
// effectJournalBacklogItems — emit bars, repo gate, honesty rules.
// ---------------------------------------------------------------------------

describe('effectJournalBacklogItems', () => {
  it('emits the unresolved cell only at the stale-prepared bar, fleet repo only', async () => {
    const quiet = journalRead(stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED - 1));
    expect(await effectJournalBacklogItems({ repo: REPO, readJournal: () => quiet, now: NOW })).toEqual([]);

    const firing = journalRead([
      ...stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED, { toolName: 'write_file', safety: 'write' }),
      journalRecord('prepared', { preparedAt: RECENT, toolName: 'in_flight' }),
      journalRecord('committed'),
    ]);
    expect(await effectJournalBacklogItems({ repo: 'someone/else', readJournal: () => firing, now: NOW })).toEqual([]);
    expect(await effectJournalBacklogItems({ repo: 'not a repo', readJournal: () => firing, now: NOW })).toEqual([]);

    const items = await effectJournalBacklogItems({ repo: 'AshlrAI/Phantom', readJournal: () => firing, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      repo: 'AshlrAI/Phantom',
      area: 'effect-journal-unresolved',
      priority: 3,
    });
    expect(items[0]!.id).toMatch(/^effect-journal-unresolved-[0-9a-f]{16}$/);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
    expect(items[0]!.prompt).toContain(String(EFFECT_JOURNAL_MIN_UNRESOLVED));
    expect(items[0]!.prompt).toContain('write_file');
    expect(items[0]!.prompt).toContain('in flight');
  });

  it('counts only proven-stale prepared records toward the unresolved bar', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      readJournal: () => journalRead([
        journalRecord('prepared', { preparedAt: RECENT }),
        journalRecord('prepared', { preparedAt: 'garbage' }),
        journalRecord('prepared', { preparedAt: '2027-06-01T00:00:00.000Z' }),
        ...stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED),
      ]),
    });
    expect(items.map((i) => i.area)).toEqual(['effect-journal-unresolved']);
    expect(items[0]!.prompt).toContain('unparseable timestamps');
  });

  it('emits the unattested cell at the non-committed resolution bar', async () => {
    const below = journalRead([
      journalRecord('resolved', { resolution: 'abandoned' }),
      journalRecord('resolved', { resolution: 'attested-no-effect' }),
      journalRecord('resolved', { resolution: 'attested-committed' }),
    ]);
    expect(await effectJournalBacklogItems({ repo: REPO, readJournal: () => below, now: NOW })).toEqual([]);

    const firing = journalRead([
      journalRecord('resolved', { resolution: 'abandoned' }),
      journalRecord('resolved', { resolution: 'abandoned' }),
      journalRecord('resolved', { resolution: 'attested-no-effect' }),
      journalRecord('resolved', { resolution: 'attested-committed' }),
    ]);
    const items = await effectJournalBacklogItems({ repo: REPO, readJournal: () => firing, now: NOW });
    expect(items.map((i) => i.area)).toEqual(['effect-journal-unattested']);
    expect(items[0]!.prompt).toContain('2');
    expect(items[0]!.prompt).toContain('abandoned');
    expect(items[0]!.prompt).toContain('attested-no-effect');
    expect(EFFECT_JOURNAL_MIN_UNATTESTED).toBe(3);
  });

  it('emits the invalid cell on a single proven-invalid record', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      readJournal: () => journalRead([journalRecord('committed')], { invalidRecords: 1, sourceState: 'degraded' }),
    });
    expect(items.map((i) => i.area)).toEqual(['effect-journal-invalid']);
    expect(items[0]!.prompt).toContain('1 invalid record');
  });

  it('emits the over-bound cell on limitExceeded and states lower bounds', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      readJournal: () => journalRead(stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED), {
        limitExceeded: true,
        sourceState: 'degraded',
      }),
    });
    const areas = items.map((i) => i.area).sort();
    expect(areas).toEqual(['effect-journal-over-bound', 'effect-journal-unresolved']);
    const overBound = items.find((i) => i.area === 'effect-journal-over-bound')!;
    expect(overBound.prompt).toContain('lower bounds');
    expect(overBound.prompt).toContain(String(EFFECT_JOURNAL_READ_LIMIT));
  });

  it('stays silent for a missing journal and a degraded read without proven damage', async () => {
    expect(await effectJournalBacklogItems({
      repo: REPO,
      readJournal: () => journalRead([], { sourceState: 'missing' }),
      now: NOW,
    })).toEqual([]);
    // Degraded with zero invalid records and no limit breach is
    // environmental (lock wait, key) — unknown stays unknown.
    expect(await effectJournalBacklogItems({
      repo: REPO,
      readJournal: () => journalRead([], { sourceState: 'degraded' }),
      now: NOW,
    })).toEqual([]);
    // A throwing read degrades to no items, never into discovery.
    expect(await effectJournalBacklogItems({
      repo: REPO,
      readJournal: () => { throw new Error('journal lock stuck'); },
      now: NOW,
    })).toEqual([]);
  });

  it('emits all four cells together under the item cap', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      readJournal: () => journalRead([
        ...stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED),
        journalRecord('resolved', { resolution: 'abandoned' }),
        journalRecord('resolved', { resolution: 'attested-no-effect' }),
        journalRecord('resolved', { resolution: 'abandoned' }),
      ], { invalidRecords: 2, limitExceeded: true, sourceState: 'degraded' }),
    });
    expect(items.map((i) => i.area).sort()).toEqual([
      'effect-journal-invalid',
      'effect-journal-over-bound',
      'effect-journal-unattested',
      'effect-journal-unresolved',
    ]);
    expect(items).toHaveLength(EFFECT_JOURNAL_MAX_ITEMS);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3 });
      expect(item.id).toMatch(/^effect-journal-[a-z-]+-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
    }
  });

  it('honors the item limit option', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      limit: 2,
      readJournal: () => journalRead([
        ...stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED),
        journalRecord('resolved', { resolution: 'abandoned' }),
        journalRecord('resolved', { resolution: 'attested-no-effect' }),
        journalRecord('resolved', { resolution: 'abandoned' }),
      ], { invalidRecords: 1, limitExceeded: true, sourceState: 'degraded' }),
    });
    expect(items).toHaveLength(2);
  });

  it('never emits record digests or hashes into prompts', async () => {
    const items = await effectJournalBacklogItems({
      repo: REPO,
      now: NOW,
      readJournal: () => journalRead(stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED, {
        toolCallHash: '9'.repeat(64),
        argumentDigest: '8'.repeat(64),
        attestation: '7'.repeat(64),
      })),
    });
    expect(items).toHaveLength(1);
    for (const secret of ['9'.repeat(64), '8'.repeat(64), '7'.repeat(64), 'e'.repeat(64), 'f'.repeat(64)]) {
      expect(items[0]!.prompt).not.toContain(secret);
    }
  });

  it('derives stable ids across refreshes', async () => {
    const read = () => journalRead(stalePrepared(EFFECT_JOURNAL_MIN_UNRESOLVED));
    const first = await effectJournalBacklogItems({ repo: REPO, readJournal: read, now: NOW });
    const second = await effectJournalBacklogItems({ repo: REPO, readJournal: read, now: NOW });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first[0]!.id).not.toBe(
      (await effectJournalBacklogItems({ repo: 'ashlrai/other', readJournal: read, now: NOW }))[0]?.id ?? '',
    );
  });

  it('yields nothing through the default reader when the journal is absent', async () => {
    // test/setup relocates HOME, so ~/.ashlr/effect-journal does not
    // exist here — the real readEffectJournal reports 'missing'.
    const items = await realFeed({ repo: REPO });
    expect(items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// discoverBacklog wiring — the feed is registered and dedupes downstream.
// ---------------------------------------------------------------------------

describe('discoverBacklog wiring [improve-effect-journal-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('appends feed items through discovery and dedupes on refresh', async () => {
    const sentinel = {
      id: 'effect-journal-unresolved-deadbeefdeadbeef',
      title: 'Phantom\'s effect journal holds tool effects stuck unresolved',
      prompt: 'Sentinel prompt naming the effect-journal evidence.',
      area: 'effect-journal-unresolved',
      priority: 3 as const,
      repo: REPO,
    };
    feedMock.mockResolvedValueOnce([sentinel]);
    const first = await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
    const feedItems = first.items.filter((item) => item.id === sentinel.id);
    expect(feedItems).toHaveLength(1);
    expect(first.items.every((item) => validBacklogItem(item) !== null)).toBe(true);
    expect(first.errors.some((e) => e.startsWith('effectJournalBacklogItems:'))).toBe(false);
    expect(appendUserBacklogItems(feedItems)).toBe(1);
    feedMock.mockResolvedValueOnce([sentinel]);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((item) => item.id === sentinel.id))).toBe(0);
    expect(readUserBacklogItems().filter((item) => item.id === sentinel.id)).toHaveLength(1);
  });
});
