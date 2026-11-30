import { mkdir, mkdtemp, rm, truncate, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  devinReviewSignalBacklogItems,
  devinReviewSignalCells,
  DEVIN_REVIEW_SIGNAL_MIN_DAYS,
  DEVIN_REVIEW_SIGNAL_MIN_PRS,
  DEVIN_REVIEW_SIGNAL_MIN_ROWS,
  DEVIN_REVIEW_SIGNAL_WINDOW_MS,
  foldDevinReviewSignalRows,
  parseDevinReviewSignalJournal,
  parseDevinReviewSignalEntry,
} from '../src/core/improve/devin-review-signal-backlog.js';
import { devinPrReviewKey } from '../src/core/devin/pr-review.js';
import { REVIEW_SIGNAL_JOURNAL_MAX_BYTES } from '../src/core/devin/store.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture timestamps are ISO-8601 UTC like the journal writer's `at`. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
/** Deterministic 40-hex headSha — the journal contract is 40-64 hex chars, so seeds hash, never repeat. */
const sha = (seed: string): string => {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (const c of seed) {
    h1 = Math.imul(h1 ^ c.charCodeAt(0), 2654435761) >>> 0;
    h2 = Math.imul(h2 ^ (c.charCodeAt(0) + 31), 1597334677) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + h1.toString(16).padStart(8, '0');
};

/**
 * One row in the writer's journaled shape — recordDevinReviewSignal's
 * row emits {v:1, at, repo, number, headSha, key, state, reason?,
 * findingsCount, findingsSampled, engine, model, family, seatId} with
 * key = devinPrReviewKey(repo, number, headSha).
 */
function signalRow(spec: {
  atMs?: number;
  repo?: string;
  number?: number;
  headSha?: string;
  state?: 'triggered' | 'refused';
  reason?: string;
  findingsCount?: number | null;
  findingsSampled?: number;
  engine?: string | null;
  model?: string | null;
  family?: string | null;
  seatId?: string | null;
  key?: string;
  extra?: Record<string, unknown>;
}): string {
  const atMs = spec.atMs ?? NOW_MS;
  const repo = spec.repo ?? 'ashlrai/phantom';
  const number = spec.number ?? 100;
  const headSha = spec.headSha ?? sha('a');
  const state = spec.state ?? 'refused';
  const findingsCount = spec.findingsCount === undefined ? null : spec.findingsCount;
  const findingsSampled = spec.findingsSampled ?? (findingsCount === null || findingsCount === 0 ? 0 : Math.min(findingsCount, 3));
  return J({
    v: 1,
    at: iso(atMs),
    repo,
    number,
    headSha,
    key: spec.key ?? devinPrReviewKey(repo, number, headSha),
    state,
    ...(spec.reason !== undefined ? { reason: spec.reason } : {}),
    findingsCount,
    findingsSampled,
    engine: spec.engine === undefined ? 'codex-cli' : spec.engine,
    model: spec.model === undefined ? 'gpt-5' : spec.model,
    family: spec.family === undefined ? 'openai' : spec.family,
    seatId: spec.seatId === undefined ? null : spec.seatId,
    ...spec.extra,
  });
}

/** A 'triggered' observation with a clean (zero) findings fetch — the healthy path. */
function cleanTriggered(spec: { atMs?: number; repo?: string; number?: number; headSha?: string } & Partial<Parameters<typeof signalRow>[0]>): string {
  return signalRow({ ...spec, state: 'triggered', findingsCount: 0, findingsSampled: 0 });
}

/** A 'triggered' observation whose findings fetch failed — findingsCount null. */
function unknownFindings(spec: { atMs?: number; repo?: string; number?: number; headSha?: string } & Partial<Parameters<typeof signalRow>[0]>): string {
  return signalRow({ ...spec, state: 'triggered', findingsCount: null, findingsSampled: 0 });
}

/** A 'triggered' observation with `count` recorded devin-bot findings. */
function findingsTriggered(spec: { atMs?: number; repo?: string; number?: number; headSha?: string; count?: number } & Partial<Parameters<typeof signalRow>[0]>): string {
  const count = spec.count ?? 2;
  return signalRow({ ...spec, state: 'triggered', findingsCount: count, findingsSampled: Math.min(count, 3) });
}

/** Recurring refused rows for one reason across days and PRs. */
function refusedSeries(opts: {
  reason: string;
  days: number;
  prs: number;
  perPr?: number;
  repo?: string;
  producer?: { engine?: string | null; model?: string | null; family?: string | null; seatId?: string | null };
}): string[] {
  const rows: string[] = [];
  const perPr = opts.perPr ?? 1;
  for (let p = 0; p < opts.prs; p++) {
    for (let d = 0; d < opts.days; d++) {
      for (let i = 0; i < perPr; i++) {
        rows.push(signalRow({
          atMs: NOW_MS - d * DAY - p * HOUR - i * HOUR,
          repo: opts.repo,
          number: 100 + p,
          headSha: sha(`${opts.reason}${p}${d}${i}`),
          state: 'refused',
          reason: opts.reason,
          findingsCount: null,
          findingsSampled: 0,
          ...opts.producer,
        }));
      }
    }
  }
  return rows;
}

/** Recurring findings-bearing 'triggered' rows for one producer across days and PRs. */
function producerSeries(opts: {
  days: number;
  prs: number;
  perPr?: number;
  repo?: string;
  count?: number;
  producer?: { engine?: string | null; model?: string | null; family?: string | null; seatId?: string | null };
  includeClean?: number;
  includeUnknown?: number;
}): string[] {
  const rows: string[] = [];
  const perPr = opts.perPr ?? 1;
  for (let p = 0; p < opts.prs; p++) {
    for (let d = 0; d < opts.days; d++) {
      for (let i = 0; i < perPr; i++) {
        rows.push(findingsTriggered({
          atMs: NOW_MS - d * DAY - p * HOUR - i * HOUR,
          repo: opts.repo,
          number: 200 + p,
          headSha: sha(`f${p}${d}${i}`),
          count: opts.count,
          ...opts.producer,
        }));
      }
    }
  }
  // Denominator rows: clean and unknown observations for the same producer.
  const producer = opts.producer ?? {};
  for (let i = 0; i < (opts.includeClean ?? 0); i++) {
    rows.push(cleanTriggered({ atMs: NOW_MS - HOUR - i * HOUR, repo: opts.repo, number: 300 + i, headSha: sha(`c${i}`), ...producer }));
  }
  for (let i = 0; i < (opts.includeUnknown ?? 0); i++) {
    rows.push(unknownFindings({ atMs: NOW_MS - 2 * HOUR - i * HOUR, repo: opts.repo, number: 400 + i, headSha: sha(`u${i}`), ...producer }));
  }
  return rows;
}

/** The production fold: one journal text for the target repo. */
function foldRows(text: string, repo = 'ashlrai/phantom', nowMs = NOW_MS) {
  return foldDevinReviewSignalRows(text, { nowMs, repo });
}

describe('parseDevinReviewSignalEntry', () => {
  it('accepts writer-shaped rows and rejects off-contract shapes', () => {
    const good = JSON.parse(signalRow({ state: 'triggered', findingsCount: 3, findingsSampled: 3, reason: undefined }));
    expect(parseDevinReviewSignalEntry(good)).toMatchObject({
      repo: 'ashlrai/phantom',
      repoKey: 'ashlrai/phantom',
      number: 100,
      state: 'triggered',
      findingsCount: 3,
      findingsSampled: 3,
      engine: 'codex-cli',
      model: 'gpt-5',
      family: 'openai',
      seatId: null,
      reason: null,
    });
    expect(parseDevinReviewSignalEntry(null)).toBeNull();
    expect(parseDevinReviewSignalEntry('x')).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, v: 2 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, repo: 'not-a-repo' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, repo: 'a/b/c' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, number: 0 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, number: 1.5 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, headSha: 'xyz' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, headSha: 'a'.repeat(39) })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, at: 'not a date' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, at: 123 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, state: 'planned' })).toBeNull();
    // 'refused' rows never carry findings — the writer reads them only on 'triggered'.
    expect(parseDevinReviewSignalEntry({ ...good, state: 'refused' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, key: 'bogus' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, key: `ASHLRAI/PHANTOM#100@${'a'.repeat(40)}` })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: 'x' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: -1 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: 1.5 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsSampled: -1 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsSampled: 21 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: null, findingsSampled: 2 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: 1, findingsSampled: 3 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, findingsCount: 3, findingsSampled: 0 })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, engine: 'x'.repeat(121) })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, engine: 'bad\nengine' })).toBeNull();
    expect(parseDevinReviewSignalEntry({ ...good, engine: '' })).toBeNull();
  });

  it('accepts refused rows with bounded reasons and rejects reason on triggered rows', () => {
    const refused = JSON.parse(signalRow({ state: 'refused', reason: 'daily-cap', findingsCount: null, findingsSampled: 0 }));
    expect(parseDevinReviewSignalEntry(refused)).toMatchObject({ state: 'refused', reason: 'daily-cap' });
    // A refused row may omit reason entirely — it folds to refused-other.
    const noReason = JSON.parse(signalRow({ state: 'refused', findingsCount: null, findingsSampled: 0 }));
    delete (noReason as Record<string, unknown>)['reason'];
    expect(parseDevinReviewSignalEntry(noReason)).toMatchObject({ state: 'refused', reason: null });
    const overlong = JSON.parse(signalRow({ state: 'refused', reason: 'x'.repeat(121), findingsCount: null, findingsSampled: 0 }));
    expect(parseDevinReviewSignalEntry(overlong)).toBeNull();
    const triggeredWithReason = JSON.parse(signalRow({ state: 'triggered', reason: 'daily-cap', findingsCount: 0, findingsSampled: 0 }));
    expect(parseDevinReviewSignalEntry(triggeredWithReason)).toBeNull();
  });
});

describe('parseDevinReviewSignalJournal', () => {
  it('counts malformed and off-contract lines without guessing', () => {
    const text = [
      signalRow({ state: 'refused', reason: 'request-failed' }),
      'not json at all',
      J({ v: 1, hello: 'world' }),
      cleanTriggered({ number: 101 }),
      '',
    ].join('\n');
    const parsed = parseDevinReviewSignalJournal(text);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.invalidRows).toBe(2);
  });
});

describe('foldDevinReviewSignalRows', () => {
  it('folds refused kinds, skips disabled, and classes triggered rows by findings state', () => {
    const rows = [
      // Healthy triggered rows — clean findings, no cell.
      cleanTriggered({ atMs: NOW_MS - HOUR, number: 1 }),
      cleanTriggered({ atMs: NOW_MS - 2 * HOUR, number: 2 }),
      // Adverse refused rows on two kinds.
      ...refusedSeries({ reason: 'request-failed', days: 2, prs: 2, perPr: 2 }),
      ...refusedSeries({ reason: 'quota-exhausted', days: 2, prs: 2 }),
      // Designed hold — never a cell no matter the recurrence.
      ...refusedSeries({ reason: 'disabled', days: 3, prs: 3, perPr: 2 }),
      // Findings fetch failures.
      unknownFindings({ atMs: NOW_MS - DAY, number: 50 }),
      unknownFindings({ atMs: NOW_MS - 2 * DAY, number: 51 }),
      unknownFindings({ atMs: NOW_MS - 3 * DAY, number: 52 }),
      // Producer findings.
      ...producerSeries({ days: 2, prs: 2, perPr: 2, includeClean: 3, includeUnknown: 2 }),
      'not json',
      J({ v: 9, key: 'x' }),
    ];
    const fold = foldRows(rows.join('\n'));
    // refused: 4 request-failed rows (2 prs × 2 days × ... perPr=2 → 8) — recompute:
    // refusedSeries days=2 prs=2 perPr=2 → 2*2*2 = 8 rows per kind.
    expect(fold.cells.get('refused-request-failed')!.rows).toBe(8);
    expect(fold.cells.get('refused-quota-exhausted')!.rows).toBe(4);
    expect(fold.cells.has('refused-other')).toBe(false);
    // findings-unknown is repo-scoped, not producer-scoped: the three
    // explicit rows plus the producer series' two unknown observations.
    expect(fold.cells.get('findings-unknown')!.rows).toBe(5);
    expect(fold.producers.size).toBe(1);
    const producer = [...fold.producers.values()][0]!;
    // Every 'triggered' row shares the default producer tuple: 2 clean
    // + 3 unknown (explicit) + 8 findings + 3 clean + 2 unknown (series).
    expect(producer.triggered).toBe(18);
    expect(producer.clean).toBe(5);
    expect(producer.unknown).toBe(5);
    expect(producer.findingsRows).toBe(8);
    expect(fold.invalidRows).toBe(2);
  });

  it('matches rows to the discovery repo case-insensitively and windows them', () => {
    const rows = [
      ...refusedSeries({ reason: 'missing-auth', days: 2, prs: 2, repo: 'AshlrAI/Phantom' }),
      ...refusedSeries({ reason: 'missing-auth', days: 2, prs: 2, repo: 'ashlrai/lexicon' }),
      ...refusedSeries({ reason: 'missing-auth', days: 1, prs: 1, repo: 'ashlrai/phantom' }).map((r) => r), // in-window anyway
      // Outside the window.
      signalRow({ atMs: NOW_MS - DEVIN_REVIEW_SIGNAL_WINDOW_MS - DAY, state: 'refused', reason: 'missing-auth', number: 900, headSha: sha('o') }),
      // Beyond the future-skew allowance.
      signalRow({ atMs: NOW_MS + DAY, state: 'refused', reason: 'missing-auth', number: 901, headSha: sha('p') }),
    ];
    const fold = foldRows(rows.join('\n'));
    // In-window target-repo rows: 4 (AshlrAI case) + 1 (the extra phantom row) = 5.
    expect(fold.rows).toBe(5);
    expect(fold.otherRepo).toBe(4);
    expect(fold.outsideWindow).toBe(2);
    expect(fold.cells.get('refused-missing-auth')!.rows).toBe(5);
  });

  it('keeps producer tuples distinct and null attribution honest', () => {
    const rows = [
      ...producerSeries({ days: 2, prs: 2, perPr: 2, producer: { engine: 'codex-cli', model: 'gpt-5', family: 'openai', seatId: 'seat-1' } }),
      ...producerSeries({ days: 2, prs: 2, perPr: 2, producer: { engine: 'grok-cli', model: null, family: null, seatId: null } }),
    ];
    const fold = foldRows(rows.join('\n'));
    expect(fold.producers.size).toBe(2);
    const cells = devinReviewSignalCells(fold);
    expect(cells.filter((c) => c.kind === 'producer-findings')).toHaveLength(2);
    const grok = cells.find((c) => c.producer?.engine === 'grok-cli')!;
    expect(grok.producer).toMatchObject({ engine: 'grok-cli', model: null, family: null, seatId: null });
  });
});

describe('devinReviewSignalCells', () => {
  it('emits cells only at the row/day/PR bars', () => {
    // Below bars: refused rows on one PR across days — one stubborn pull request is not a pattern.
    const onePr = refusedSeries({ reason: 'daily-cap', days: DEVIN_REVIEW_SIGNAL_MIN_DAYS + 1, prs: 1, perPr: 2 });
    const thinPr = foldRows(onePr.join('\n'));
    expect(thinPr.cells.get('refused-daily-cap')!.rows).toBeGreaterThanOrEqual(DEVIN_REVIEW_SIGNAL_MIN_ROWS);
    expect(thinPr.cells.get('refused-daily-cap')!.days.size).toBeGreaterThanOrEqual(DEVIN_REVIEW_SIGNAL_MIN_DAYS);
    expect(thinPr.cells.get('refused-daily-cap')!.prs.size).toBe(1);
    expect(devinReviewSignalCells(thinPr)).toEqual([]);

    // Below bars: rows across PRs but a single UTC day.
    const oneDay = refusedSeries({ reason: 'daily-cap', days: 1, prs: DEVIN_REVIEW_SIGNAL_MIN_PRS + 1, perPr: 2 });
    const sameDay = foldRows(oneDay.join('\n'));
    expect(sameDay.cells.get('refused-daily-cap')!.days.size).toBe(1);
    expect(devinReviewSignalCells(sameDay)).toEqual([]);

    // At the bars: refused + producer cells emit, refused ranked first.
    const good = foldRows([
      ...refusedSeries({ reason: 'quota-exhausted', days: DEVIN_REVIEW_SIGNAL_MIN_DAYS, prs: DEVIN_REVIEW_SIGNAL_MIN_PRS }),
      ...producerSeries({ days: DEVIN_REVIEW_SIGNAL_MIN_DAYS, prs: DEVIN_REVIEW_SIGNAL_MIN_PRS, perPr: 2, includeClean: 2 }),
    ].join('\n'));
    const cells = devinReviewSignalCells(good);
    expect(cells.map((c) => c.kind)).toEqual(['refused-quota-exhausted', 'producer-findings']);
    const [quota, producer] = cells;
    expect(quota).toMatchObject({ kind: 'refused-quota-exhausted' });
    expect(quota!.reasons.map((t) => t.text)).toContain('quota-exhausted');
    expect(producer).toMatchObject({ kind: 'producer-findings', triggered: 2 * DEVIN_REVIEW_SIGNAL_MIN_PRS * 2 + 2, clean: 2, unknownFindings: 0 });
    expect(producer!.findingCounts.length).toBeGreaterThan(0);
  });

  it('marks truncation as a lower bound on every cell', () => {
    const fold = foldRows(refusedSeries({ reason: 'request-failed', days: 3, prs: 2, perPr: 2 }).join('\n'));
    const cells = devinReviewSignalCells(fold, true);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.lowerBound).toBe(true);
    expect(devinReviewSignalCells(fold, false)[0]!.lowerBound).toBe(false);
  });
});

describe('devinReviewSignalBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    home = await mkdtemp(join(tmpdir(), 'devin-review-signal-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A journal file under the temp home carrying the given rows. */
  async function journal(name: string, rows: string[]): Promise<string> {
    const dir = join(home, 'devin');
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${name}.jsonl`);
    await writeFile(path, rows.join('\n') + '\n');
    return path;
  }

  it('emits one item per recurring cell with grounded prompts', async () => {
    const rows = [
      ...refusedSeries({ reason: 'request-failed', days: 2, prs: 2, perPr: 2 }),
      ...refusedSeries({ reason: 'quota-exhausted', days: 2, prs: 2 }),
      ...producerSeries({ days: 2, prs: 2, perPr: 2, includeClean: 2 }),
    ];
    const path = await journal('review-signals', rows);
    const items = await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW });
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.area)).toEqual(['devin-review-signal-quota', 'devin-review-signal-failed', 'devin-review-signal-producer']);
    for (const item of items) {
      expect(item.id).toMatch(/^devin-review-signal-(refused-quota-exhausted|refused-request-failed|producer-findings)-[0-9a-f]{16}$/);
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom' });
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('review-signals.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    const [quota, failed, producer] = items;
    expect(quota!.title).toContain('quota');
    expect(quota!.prompt).toContain('quota-exhausted');
    expect(quota!.prompt).toContain('weekly-capacity');
    expect(failed!.title).toContain('request failures');
    expect(failed!.prompt).toContain("reason 'request-failed'");
    expect(producer!.title).toContain('codex-cli');
    expect(producer!.prompt).toContain('engine');
    expect(producer!.prompt).toContain('triggered');
    expect(producer!.prompt).toContain('association');
  });

  it('emits nothing for missing, unreadable, foreign-repo or below-bar evidence', async () => {
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: join(home, 'nope', 'review-signals.jsonl'), now: NOW })).toEqual([]);

    // A directory instead of a file.
    const dirPath = join(home, 'devin', 'review-signals.jsonl');
    await mkdir(dirPath, { recursive: true });
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: dirPath, now: NOW })).toEqual([]);

    // Rows for another repository never emit for this target.
    const foreign = refusedSeries({ reason: 'request-failed', days: 3, prs: 3, perPr: 2, repo: 'ashlrai/lexicon' });
    const foreignPath = await journal('review-signals-foreign', foreign);
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: foreignPath, now: NOW })).toEqual([]);
    expect(await devinReviewSignalBacklogItems({ repo: '', journalPath: foreignPath, now: NOW })).toEqual([]);
    expect(await devinReviewSignalBacklogItems({ repo: 'not a repo', journalPath: foreignPath, now: NOW })).toEqual([]);
    // ...but they do emit for the repo they name.
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/lexicon', journalPath: foreignPath, now: NOW })).not.toEqual([]);

    // Below the bars: two PRs but only one UTC day of refusals.
    const thin = refusedSeries({ reason: 'request-failed', days: 1, prs: 3, perPr: 2 });
    const thinPath = await journal('review-signals-thin', thin);
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: thinPath, now: NOW })).toEqual([]);

    // A journal with only the healthy path emits nothing — clean
    // triggered rows, disabled refusals and findings-free observations.
    const healthy = [
      ...refusedSeries({ reason: 'disabled', days: 3, prs: 3, perPr: 2 }),
      cleanTriggered({ atMs: NOW_MS - DAY, number: 1 }),
      cleanTriggered({ atMs: NOW_MS - 2 * DAY, number: 2 }),
      cleanTriggered({ atMs: NOW_MS - 3 * DAY, number: 3 }),
      'not json at all',
    ];
    const healthyPath = await journal('review-signals-healthy', healthy);
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: healthyPath, now: NOW })).toEqual([]);
  });

  it('emits an oversize item for the fleet repo when the journal passes the writer bound', async () => {
    const path = join(home, 'devin', 'review-signals-oversize.jsonl');
    await mkdir(join(home, 'devin'), { recursive: true });
    // Sparse file one byte past the writer's append bound: readLedgerTail
    // reports truncated, which is exactly the condition recordDevinReviewSignal
    // skips appends on — reviews continue, capture goes dark.
    await writeFile(path, '');
    await truncate(path, REVIEW_SIGNAL_JOURNAL_MAX_BYTES + 1);
    const fleet = await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW });
    expect(fleet).toHaveLength(1);
    expect(fleet[0]!.id).toMatch(/^devin-review-signal-journal-oversize-[0-9a-f]{16}$/);
    expect(fleet[0]!.area).toBe('devin-review-signal-oversize');
    expect(fleet[0]!.prompt).toContain('append bound');
    expect(fleet[0]!.prompt).toContain('no-change');
    // The oversize condition is install-wide but repo-less: a non-fleet
    // target does not inherit it (and has no rows to fold either).
    expect(await devinReviewSignalBacklogItems({ repo: 'ashlrai/lexicon', journalPath: path, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = refusedSeries({ reason: 'request-failed', days: 3, prs: 2, perPr: 2 });
    const path = join(home, 'devin', 'review-signals-big.jsonl');
    await mkdir(join(home, 'devin'), { recursive: true });
    // Sparse padding past the bound, then the rows: the tail keeps the
    // newest bytes so the rows fold while truncated stays true.
    await writeFile(path, '');
    await truncate(path, REVIEW_SIGNAL_JOURNAL_MAX_BYTES + 1);
    await appendFile(path, rows.join('\n') + '\n');
    const items = await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW });
    // Oversize item plus the refused cell, all stating the lower bound.
    expect(items.map((i) => i.area)).toContain('devin-review-signal-oversize');
    expect(items.map((i) => i.area)).toContain('devin-review-signal-failed');
    const failed = items.find((i) => i.area === 'devin-review-signal-failed')!;
    expect(failed.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...refusedSeries({ reason: 'request-failed', days: 2, prs: 2, perPr: 2 }),
      ...refusedSeries({ reason: 'quota-exhausted', days: 2, prs: 2 }),
      ...refusedSeries({ reason: 'missing-auth', days: 3, prs: 3, perPr: 1, repo: 'ashlrai/lexicon' }),
    ];
    const path = await journal('review-signals-stable', rows);
    const opts = { repo: 'ashlrai/phantom', journalPath: path, now: NOW };
    const first = await devinReviewSignalBacklogItems(opts);
    const second = await devinReviewSignalBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    // Repo scoping: the lexicon rows mint their own ids under that repo.
    const other = await devinReviewSignalBacklogItems({ ...opts, repo: 'ashlrai/lexicon' });
    expect(other).toHaveLength(1);
    expect(other[0]!.id).not.toBe(first.find((i) => i.area === 'devin-review-signal-failed')!.id);
    const limited = await devinReviewSignalBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('gives distinct producers distinct item ids', async () => {
    const rows = [
      ...producerSeries({ days: 2, prs: 2, perPr: 2, producer: { engine: 'codex-cli', model: 'gpt-5', family: 'openai', seatId: null } }),
      ...producerSeries({ days: 2, prs: 2, perPr: 2, producer: { engine: 'grok-cli', model: null, family: null, seatId: 'seat-9' }, count: 4 }),
    ];
    const path = await journal('review-signals-producers', rows);
    const items = await devinReviewSignalBacklogItems({ repo: 'ashlrai/phantom', journalPath: path, now: NOW });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(items.map((i) => i.title).join(' ')).toContain('grok-cli');
    expect(items.map((i) => i.title).join(' ')).toContain('codex-cli');
  });

  it('appends devin-review-signal items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the window on the real clock, so these rows
    // are stamped relative to Date.now() rather than the fixed NOW_MS.
    // The journal's writer path is <ashlr home>/devin/review-signals.jsonl —
    // the relocated HOME is the temp dir.
    const realNow = Date.now();
    const at = (d: number, i = 0): number => realNow - d * DAY - i * HOUR;
    const dir = join(home, '.ashlr', 'devin');
    await mkdir(dir, { recursive: true });
    const liveRows = [
      ...refusedSeriesAt({ reason: 'request-failed', days: 3, prs: 2, at }),
      ...refusedSeriesAt({ reason: 'quota-exhausted', days: 3, prs: 2, at }),
    ];
    await writeFile(join(dir, 'review-signals.jsonl'), liveRows.join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const journalItems = first.items.filter((i) => i.id.startsWith('devin-review-signal-'));
    expect(journalItems).toHaveLength(2);
    expect(journalItems.map((i) => i.area)).toEqual(['devin-review-signal-quota', 'devin-review-signal-failed']);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(journalItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('devin-review-signal-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('devin-review-signal-'))).toHaveLength(2);
  });
});

/** refusedSeries stamped against the real clock for the discovery test. */
function refusedSeriesAt(opts: { reason: string; days: number; prs: number; at: (d: number, i?: number) => number }): string[] {
  const rows: string[] = [];
  for (let p = 0; p < opts.prs; p++) {
    for (let d = 0; d < opts.days; d++) {
      rows.push(signalRow({
        atMs: opts.at(d, p),
        number: 500 + p,
        headSha: sha(`${opts.reason}${p}${d}`),
        state: 'refused',
        reason: opts.reason,
        findingsCount: null,
        findingsSampled: 0,
      }));
    }
  }
  return rows;
}
