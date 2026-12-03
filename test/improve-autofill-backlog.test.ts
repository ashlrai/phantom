import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  autofillBacklogItems,
  autofillCells,
  foldAutofillEvents,
  AUTOFILL_MIN_DAYS,
  AUTOFILL_MIN_ROWS,
  AUTOFILL_TAIL_BYTES,
  AUTOFILL_WINDOW_HOURS,
} from '../src/core/improve/autofill-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** Journal stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');
/** The event's own ISO ts `msAgo` before NOW_MS — the window and day clock. */
const ts = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

interface EventFields {
  lane?: string;
  drafted?: number;
  applied?: number;
  skipped?: number;
  reason?: string;
  tsMsAgo?: number;
  stampMsAgo?: number;
  schema?: string;
}

/** One AUTOFILL row in the writer's shape: '<stamp> AUTOFILL <json> src=autofill'. */
function autofillLine(fields: EventFields = {}, msAgo = 3_600_000): string {
  const e = {
    schema: fields.schema ?? 'queue.autofill.event.v1',
    ts: ts(fields.tsMsAgo ?? msAgo),
    lane: fields.lane ?? 'claude',
    drafted: fields.drafted ?? 0,
    applied: fields.applied ?? 0,
    skipped: fields.skipped ?? 0,
    reason: fields.reason ?? 'hourly cap',
  };
  return `${stamp(fields.stampMsAgo ?? msAgo)} AUTOFILL ${JSON.stringify(e)} src=autofill`;
}

/** n identical refusal rows for a lane spread across `days` distinct UTC days. */
function refusalSeries(lane: string, kind: string, days: number, rowsPerDay: number, reason: string): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rowsPerDay; i++) {
      rows.push(autofillLine({ lane, reason }, d * DAY + i * 3_600_000));
    }
  }
  return rows;
}

describe('foldAutofillEvents', () => {
  it('keeps only in-window AUTOFILL rows whose payloads parse under the producer contract', () => {
    const rows = [
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_600_000),
      autofillLine({ lane: 'codex-local', reason: 'autofill off' }, 7_200_000),
      autofillLine({ lane: 'devin', drafted: 2, applied: 2, skipped: 1, reason: 'Lane has 0 of 4 ready; drafted 2.' }, 5_000_000), // fed — context, not a cell
      autofillLine({ lane: 'agy', reason: 'hourly cap' }, AUTOFILL_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      autofillLine({ lane: 'agy', reason: 'hourly cap' }, -3_600_000), // future event ts
      `${stamp(3_600_000)} LEADER {"kind":"tick"}`, // other planner row: ignored, not malformed
      `${stamp(3_600_000)} AUTOFILL {not json} src=autofill`, // JSON miss — drift
      autofillLine({ lane: 'Bad Lane!', reason: 'hourly cap' }, 3_800_000), // lane fails LANE_NAME — drift
      autofillLine({ lane: 'claude', drafted: 2, applied: 1, reason: 'partial' }, 3_900_000), // applied∉{0,drafted} — drift
      `${stamp(3_600_000)} AUTOFILL`, // bare verb — malformed
      `${stamp(3_600_000)} AUTOFILL   `, // whitespace tail — malformed
      'not an event line',
      `${stamp(3_600_000)} corrupt lowercase-kind`, // timestamped but fails the event shape
      '',
    ].join('\n');
    const fold = foldAutofillEvents(rows, NOW_MS, AUTOFILL_WINDOW_HOURS);
    const cap = fold.cells.find((c) => c.cellKey === 'claude:cap');
    expect(cap).toMatchObject({ kind: 'cap', lane: 'claude', rows: 1, drafted: 0, applied: 0 });
    const off = fold.cells.find((c) => c.cellKey === 'codex-local:off');
    expect(off).toMatchObject({ kind: 'off', lane: 'codex-local', rows: 1 });
    // The fed row lands in per-lane recovery context, never a cell.
    expect(fold.fed.get('devin')).toMatchObject({ rows: 1 });
    expect(fold.cells.find((c) => c.cellKey.startsWith('devin:'))).toBeUndefined();
    // Drift lands in the single unrecognized cell, never a typed cell.
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized');
    expect(drift).toMatchObject({ kind: 'unrecognized', rows: 3 });
    expect(drift!.samples.length).toBeGreaterThan(0);
    // The bare and whitespace-only AUTOFILL bodies; the lowercase-kind
    // row is another feed's evidence and is skipped, not malformed.
    expect(fold.malformedLines).toBe(2);
  });

  it('classifies each bounded refusal literal into its kind', () => {
    const rows = [
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_600_000),
      autofillLine({ lane: 'claude', reason: 'autofill off' }, 4_600_000),
      autofillLine({ lane: 'claude', reason: 'autofill state unknown' }, 5_600_000),
      autofillLine({ lane: 'claude', reason: 'The lane has no slot target.' }, 6_600_000),
      autofillLine({ lane: 'claude', reason: 'autofill failed: queue store locked' }, 7_600_000),
      autofillLine({ lane: 'claude', reason: 'Lane has 2 of 4 ready; drafted 0, 2 short (no more new bets found).' }, 8_600_000),
    ].join('\n');
    const fold = foldAutofillEvents(rows, NOW_MS, AUTOFILL_WINDOW_HOURS);
    const kinds = fold.cells.map((c) => c.cellKey).sort();
    expect(kinds).toEqual([
      'claude:cap', 'claude:failed', 'claude:no-target', 'claude:off',
      'claude:state-unknown', 'claude:unfed',
    ]);
    const failed = fold.cells.find((c) => c.cellKey === 'claude:failed')!;
    expect(failed.reasons[0]!.reason).toBe('autofill failed: queue store locked');
  });

  it('windows on the event ISO ts, not the journal stamp', () => {
    // Stamp inside the window, event ts outside: not evidence.
    const stale = autofillLine({ lane: 'claude', reason: 'hourly cap', tsMsAgo: AUTOFILL_WINDOW_HOURS * 3_600_000 + DAY }, 3_600_000);
    // Stamp outside, event ts inside: still evidence (the producer's clock is authoritative).
    const skewed = autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_600_000);
    const skewedLine = skewed.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, stamp(AUTOFILL_WINDOW_HOURS * 3_600_000 + DAY));
    const fold = foldAutofillEvents([stale, skewedLine].join('\n'), NOW_MS, AUTOFILL_WINDOW_HOURS);
    const cap = fold.cells.find((c) => c.cellKey === 'claude:cap');
    expect(cap).toMatchObject({ rows: 1 });
    expect(cap!.firstSeen).toBe(ts(3_600_000));
  });

  it('keeps first/last seen ISO bounds and bounded reason tallies', () => {
    const rows = [
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 9_000_000),
      autofillLine({ lane: 'claude', reason: 'autofill off' }, 3_600_000),
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_700_000),
    ].join('\n');
    const fold = foldAutofillEvents(rows, NOW_MS, AUTOFILL_WINDOW_HOURS);
    const cap = fold.cells.find((c) => c.cellKey === 'claude:cap')!;
    expect(cap.rows).toBe(2);
    expect(cap.reasons).toHaveLength(1);
    expect(cap.reasons[0]).toMatchObject({ reason: 'hourly cap', rows: 2 });
    expect(cap.firstSeen! < cap.lastSeen!).toBe(true);
  });
});

describe('autofillCells', () => {
  it('emits cells on the recorded-event bar across distinct UTC days', () => {
    const rows = refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap');
    const cells = autofillCells(foldAutofillEvents(rows.join('\n'), NOW_MS, AUTOFILL_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['claude:cap']);
  });

  it('does not emit cells below the row or day bars', () => {
    // Under the row bar.
    const few = [
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_600_000),
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, DAY + 100_000),
    ];
    expect(autofillCells(foldAutofillEvents(few.join('\n'), NOW_MS, AUTOFILL_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough rows, one UTC day only.
    const oneDay = Array.from({ length: AUTOFILL_MIN_ROWS + 1 }, (_, i) =>
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, i * 600_000));
    expect(autofillCells(foldAutofillEvents(oneDay.join('\n'), NOW_MS, AUTOFILL_WINDOW_HOURS))).toEqual([]);
  });

  it('emits the drift cell on the recorded-row bar', () => {
    const rows = Array.from({ length: AUTOFILL_MIN_ROWS * AUTOFILL_MIN_DAYS }, (_, i) =>
      `${stamp((i % AUTOFILL_MIN_DAYS) * DAY + i * 60_000)} AUTOFILL {broken-${i}} src=autofill`);
    const cells = autofillCells(foldAutofillEvents(rows.join('\n'), NOW_MS, AUTOFILL_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['fleet:unrecognized']);
  });
});

describe('autofillBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'autofill-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose queue/dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for recurring cap refusals on a starved lane', async () => {
    const rows = refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap');
    const dir = await runsDir('runs-cap', rows);
    const items = await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'autofill' });
    expect(item!.id).toMatch(/^fleet-autofill-[0-9a-f]{16}$/);
    expect(item!.title).toContain('claude');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('AUTOFILL');
    expect(item!.prompt).toContain('hourly cap');
    expect(item!.prompt).toContain('queue/dispatch-events.log');
    expect(item!.prompt).toContain('lower bound');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits an item for the off-flag refusal and names the kill switch', async () => {
    const rows = refusalSeries('devin', 'off', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'autofill off');
    const dir = await runsDir('runs-off', rows);
    const items = await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('autofill.off');
    expect(items[0]!.prompt).toContain('devin');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('quotes fed rows as the lane\'s recovery context', async () => {
    const rows = [
      ...refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap'),
      autofillLine({ lane: 'claude', drafted: 2, applied: 2, skipped: 0, reason: 'Lane has 0 of 4 ready; drafted 2.' }, DAY + 500_000),
    ];
    const dir = await runsDir('runs-fed', rows);
    const items = await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('fed AUTOFILL row(s) for claude');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of refusals is an ordinary bad patch, not a pattern.
    const quiet = [
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, 3_600_000),
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, DAY + 100_000),
    ];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Refusals below the distinct-day bar.
    const oneDay = Array.from({ length: AUTOFILL_MIN_ROWS + 2 }, (_, i) =>
      autofillLine({ lane: 'claude', reason: 'hourly cap' }, i * 600_000));
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // Fed-only evidence is recovery context, never a cell.
    const fedOnly = Array.from({ length: 6 }, (_, i) =>
      autofillLine({ lane: 'claude', drafted: 1, applied: 1, reason: 'fed' }, i * DAY));
    const dirFed = await runsDir('runs-fed-only', fedOnly);
    expect(await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirFed, now: NOW })).toEqual([]);

    expect(await autofillBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await autofillBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap');
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(AUTOFILL_TAIL_BYTES + 1024);
    const dir = join(home, 'runs-trunc');
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'queue', 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await autofillBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap'),
      ...refusalSeries('devin', 'off', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'autofill off'),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await autofillBacklogItems(opts);
    const second = await autofillBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first).toHaveLength(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await autofillBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends autofill items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'queue'), { recursive: true });
      await writeFile(join(runs, 'queue', 'dispatch-events.log'), refusalSeries('claude', 'cap', AUTOFILL_MIN_DAYS, AUTOFILL_MIN_ROWS, 'hourly cap').join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-autofill-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-autofill-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-autofill-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
