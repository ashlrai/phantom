import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RESTOCK_BOLD_FLOOR,
  RESTOCK_RUN_MIN_DAYS,
  RESTOCK_RUN_MIN_DRIFT_ROWS,
  RESTOCK_RUN_MIN_ROWS,
  RESTOCK_RUN_TAIL_BYTES,
  RESTOCK_RUN_WINDOW_HOURS,
  foldRestockRunEvents,
  restockRunBacklogItems,
  restockRunCells,
} from '../src/core/improve/restock-run-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
/** dispatch-events.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DD HH:MM:SS' local-as-UTC shape. */
const stamp = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/** The picks parenthetical every well-formed row carries — the writer's CODEX lane list with counts, joined by ', '. */
const PICKS = 'codex-personal=2, devin=1, codex-local=0, omlx=0, claude-api=0, claude=0';

/** One restock run verdict in the writer's shape (restock.py → runs-root dispatch-events.log). */
function runLine(fields: { queued?: number; picks?: string; bold?: number; sec?: number; unpark?: number; parkedDep?: number }, msAgo: number): string {
  const queued = fields.queued ?? 3;
  const picks = fields.picks ?? PICKS;
  const bold = fields.bold ?? 0.5;
  const sec = fields.sec ?? 0;
  const unpark = fields.unpark ?? 0;
  const parkedDep = fields.parkedDep ?? 0;
  return `${stamp(msAgo)} RESTOCK queued ${queued} (${picks}) bold=${bold.toFixed(2)} sec=${sec} unpark=${unpark} parked_dep=${parkedDep}`;
}
/** A gate-trimmed run: picks out-number the claims the allowance admitted. */
const TRIMMED = (msAgo: number, picksTotal = 6, queued = 2) =>
  runLine({ queued, picks: `codex-personal=${picksTotal - 2}, devin=2, codex-local=0, omlx=0, claude-api=0, claude=0`, bold: 0.5 }, msAgo);
/** A bold-starved run: the READY census reads under the writer's 0.30 floor. */
const LOW_BOLD = (bold: number, msAgo: number) => runLine({ bold }, msAgo);
/** A security-hold run: the pass parked `n` READY lines as HOLD-SECURITY. */
const SEC_HOLD = (n: number, msAgo: number) => runLine({ sec: n }, msAgo);
/** A quiet run: claims landed, no trim, healthy bold, nothing held. */
const CLEAN = (msAgo: number) => runLine({}, msAgo);
const DRIFT = (body: string, msAgo: number) => `${stamp(msAgo)} ${body}`;

/**
 * n qualifying rows for one kind spread across `days` distinct UTC
 * days ending today — the recurring shape a persistent verdict
 * produces (the producer logs one row per mutating run).
 */
function series(kind: 'trimmed' | 'lowbold' | 'sechold', rows: number, days: number): string[] {
  const out: string[] = [];
  const make = kind === 'trimmed' ? TRIMMED : kind === 'lowbold' ? (msAgo: number) => LOW_BOLD(0.1 + (out.length % 5) * 0.04, msAgo) : (msAgo: number) => SEC_HOLD(1 + (out.length % 3), msAgo);
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < Math.ceil(rows / days); i++) {
      if (out.length >= rows) break;
      out.push(make(d * DAY + i * 600_000));
    }
  }
  return out;
}

describe('foldRestockRunEvents', () => {
  it('parses RESTOCK rows into per-kind cells and skips non-family lines', () => {
    const rows = [
      TRIMMED(3_600_000),
      LOW_BOLD(0.2, 7_200_000),
      SEC_HOLD(2, DAY + 3_600_000),
      CLEAN(3_800_000),
      TRIMMED(RESTOCK_RUN_WINDOW_HOURS * 3_600_000 + 3_600_000), // outside window
      TRIMMED(-3_600_000), // future timestamp
      `${stamp(3_600_000)} RESTOCK`, // bare family token — malformed
      `${stamp(3_600_000)} RESTOCK `, // family prefix, empty body — malformed
      `${stamp(3_600_000)} RESTOCKfoo queued 1 (devin=1) bold=0.50 sec=0 unpark=0 parked_dep=0`, // lookalike prefix — not the family
      `${stamp(3_600_000)} RESTOCKED queued 1 (devin=1) bold=0.50 sec=0 unpark=0 parked_dep=0`, // lookalike verb — not the family
      `${stamp(3_600_000)} SELF_SUPPLY fast free=4 added=0`, // other feed's uppercase line — skipped
      `${stamp(3_600_000)} QUEUE_GATE allow=5 depth=3 target=10 src=dispatchd`, // other feed — skipped
      `${stamp(3_600_000)} codex-local unhealthy (http://127.0.0.1:8123/v1/models); codex-local jobs requeued this tick`, // lowercase line — skipped
      'not an event line',
      '',
    ].join('\n');
    const fold = foldRestockRunEvents(rows, NOW_MS, RESTOCK_RUN_WINDOW_HOURS);

    const trimmed = fold.cells.find((c) => c.cellKey === 'gate-trimmed');
    expect(trimmed).toMatchObject({ kind: 'gate-trimmed', runs: 1 });
    expect(trimmed!.picksTotal).toBe(6);
    expect(trimmed!.queuedTotal).toBe(2);
    expect(trimmed!.trimmedTotal).toBe(4);

    const lowBold = fold.cells.find((c) => c.cellKey === 'bold-starved');
    expect(lowBold).toMatchObject({ kind: 'bold-starved', runs: 1, underFloor: 1, underFloorNonzero: 1, zeroReads: 0 });
    expect(lowBold!.boldMin).toBeCloseTo(0.2);
    expect(lowBold!.boldMax).toBeCloseTo(0.2);

    const secHeld = fold.cells.find((c) => c.cellKey === 'sec-held');
    expect(secHeld).toMatchObject({ kind: 'sec-held', runs: 1, secTotal: 2, secMax: 2 });

    // Window census counts only the in-window well-formed rows: TRIMMED + LOW_BOLD + SEC_HOLD + CLEAN.
    expect(fold.runs).toBe(4);
    expect(fold.queuedTotal).toBe(2 + 3 + 3 + 3);
    expect(fold.picksTotal).toBe(6 + 3 + 3 + 3);
    expect(fold.trimmedRuns).toBe(1);
    expect(fold.trimmedTotal).toBe(4);
    expect(fold.underFloorRuns).toBe(1);
    expect(fold.nonzeroUnderRuns).toBe(1);
    expect(fold.zeroReads).toBe(0);
    expect(fold.secRuns).toBe(1);
    expect(fold.secTotal).toBe(2);
    expect(fold.unparkTotal).toBe(0);
    expect(fold.parkedDepTotal).toBe(0);
    // Two bare/empty family rows are malformed; non-family rows are not malformed accounting.
    expect(fold.malformedLines).toBe(2);
  });

  it('tracks zero bold reads separately from nonzero under-floor reads', () => {
    const rows = [LOW_BOLD(0, 3_600_000), LOW_BOLD(0.25, DAY + 3_600_000), CLEAN(DAY * 2 + 3_600_000)].join('\n');
    const fold = foldRestockRunEvents(rows, NOW_MS, RESTOCK_RUN_WINDOW_HOURS);
    const cell = fold.cells.find((c) => c.cellKey === 'bold-starved')!;
    expect(cell.runs).toBe(2);
    expect(cell.underFloor).toBe(2);
    expect(cell.underFloorNonzero).toBe(1);
    expect(cell.zeroReads).toBe(1);
    expect(fold.underFloorRuns).toBe(2);
    expect(fold.nonzeroUnderRuns).toBe(1);
    expect(fold.zeroReads).toBe(1);
    // The healthy-bold run still counts toward the census and the bold range.
    expect(fold.runs).toBe(3);
    expect(fold.boldMax).toBeCloseTo(0.5);
  });

  it('lands family bodies outside the pinned grammar or count contract in the drift cell', () => {
    const rows = [
      `${stamp(3_600_000)} RESTOCK queued 9 (devin=1) bold=0.50 sec=0 unpark=0 parked_dep=0`, // queued above the pick sum — contract violation
      `${stamp(7_200_000)} RESTOCK queued 1 (codex-personal=1, codex-personal=1) bold=0.50 sec=0 unpark=0 parked_dep=0`, // repeated lane key
      `${stamp(9_000_000)} RESTOCK queued 1 (devin=1) bold=1.50 sec=0 unpark=0 parked_dep=0`, // bold above 1
      `${stamp(10_800_000)} RESTOCK queued 1 (Bad_Lane=1) bold=0.50 sec=0 unpark=0 parked_dep=0`, // lane outside the naming shape
      `${stamp(12_600_000)} RESTOCK queued 1 () bold=0.50 sec=0 unpark=0 parked_dep=0`, // empty parenthetical
      `${stamp(14_400_000)} RESTOCK queued 1 (devin=1) bold=0.5 sec=0 unpark=0 parked_dep=0`, // bold not %.2f — grammar miss
      `${stamp(16_200_000)} RESTOCK queued 1 (devin=1) bold=0.50 sec=0 unpark=0 parked_dep=0 extra=1`, // trailing field
      `${stamp(18_000_000)} RESTOCK frobnicate the queue`, // unrecognizable body
      `${stamp(19_800_000)} RESTOCK queued 0 (devin=0) bold=0.50 sec=0 unpark=2 parked_dep=1`, // valid: mutating run, nothing claimed
    ].join('\n');
    const fold = foldRestockRunEvents(rows, NOW_MS, RESTOCK_RUN_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.kind).toBe('unrecognized');
    expect(drift.runs).toBe(8);
    expect(drift.samples.length).toBeGreaterThan(0);
    // The one contract-clean row still counts toward the census.
    expect(fold.runs).toBe(1);
    expect(fold.unparkTotal).toBe(2);
    expect(fold.parkedDepTotal).toBe(1);
    expect(fold.malformedLines).toBe(0);
    // No typed cells — the drift rows carry no qualifying evidence.
    expect(fold.cells.filter((c) => c.kind !== 'unrecognized')).toEqual([]);
  });

  it('bounds drift samples and keeps first/last seen ISO bounds', () => {
    const rows = [
      `${stamp(9_000_000)} RESTOCK odd drift one`,
      `${stamp(3_600_000)} RESTOCK odd drift two`,
      `${stamp(3_700_000)} RESTOCK odd drift one`,
      ...Array.from({ length: 4 }, (_, i) => CLEAN(4_000_000 + i * 1000)),
    ];
    const fold = foldRestockRunEvents(rows.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS);
    const drift = fold.cells.find((c) => c.cellKey === 'fleet:unrecognized')!;
    expect(drift.runs).toBe(3);
    expect(drift.samples).toEqual(['RESTOCK odd drift one', 'RESTOCK odd drift two']);
    expect(drift.firstSeen! < drift.lastSeen!).toBe(true);
  });
});

describe('restockRunCells', () => {
  it('emits each kind cell when its qualifying rows reach the row bar across distinct days', () => {
    const rows = [
      ...series('trimmed', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
      ...series('lowbold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
      ...series('sechold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
    ];
    const cells = restockRunCells(foldRestockRunEvents(rows.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey).sort()).toEqual(['bold-starved', 'gate-trimmed', 'sec-held']);
  });

  it('does not emit below the row or day bars', () => {
    // Under the row bar: a few verdicts is ordinary operation.
    const few = series('trimmed', RESTOCK_RUN_MIN_ROWS - 1, RESTOCK_RUN_MIN_DAYS);
    expect(restockRunCells(foldRestockRunEvents(few.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS))).toEqual([]);

    // Under the day bar: enough rows, one UTC day only — a single incident.
    const oneDay = series('sechold', RESTOCK_RUN_MIN_ROWS + 3, 1);
    expect(restockRunCells(foldRestockRunEvents(oneDay.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS))).toEqual([]);

    // Clean runs alone never emit — a healthy producer is context, not a pattern.
    const clean = [CLEAN(3_600_000), CLEAN(DAY + 3_600_000), CLEAN(DAY * 2 + 3_600_000)];
    const foldClean = foldRestockRunEvents(clean.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS);
    expect(foldClean.runs).toBe(3);
    expect(restockRunCells(foldClean)).toEqual([]);
  });

  it('emits the drift cell on the generic row/day bars', () => {
    const rows = Array.from({ length: RESTOCK_RUN_MIN_DRIFT_ROWS * RESTOCK_RUN_MIN_DAYS }, (_, i) =>
      DRIFT('RESTOCK odd drift', (i % RESTOCK_RUN_MIN_DAYS) * DAY + i * 60_000));
    const cells = restockRunCells(foldRestockRunEvents(rows.join('\n'), NOW_MS, RESTOCK_RUN_WINDOW_HOURS));
    expect(cells.map((c) => c.cellKey)).toEqual(['fleet:unrecognized']);
  });
});

describe('restockRunBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'restock-run-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose root dispatch-events.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for gate-trimmed runs that recur across days and quotes the trim context', async () => {
    const dir = await runsDir('runs-trimmed', series('trimmed', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS));
    const items = await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'restock-run' });
    expect(item!.id).toMatch(/^fleet-restock-run-[0-9a-f]{16}$/);
    expect(item!.title).toContain('queue gate');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('RESTOCK');
    expect(item!.prompt).toContain('dispatch-events.log');
    expect(item!.prompt).toContain('restock.py');
    expect(item!.prompt).toContain('queue_gate.allowance');
    expect(item!.prompt).toContain('denied');
    expect(item!.prompt).toContain('lower bound');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('truncated at the bounded read');
  });

  it('emits an item for a bold-starved stock and names the empty-stock ambiguity', async () => {
    const dir = await runsDir('runs-bold', series('lowbold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS));
    const items = await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('bold floor');
    expect(items[0]!.prompt).toContain('bet=bold');
    expect(items[0]!.prompt).toContain('empty');
    expect(items[0]!.prompt).toContain(String(RESTOCK_BOLD_FLOOR));
  });

  it('emits an item for recurring HOLD-SECURITY parks and points at the standing rows', async () => {
    const dir = await runsDir('runs-sec', series('sechold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS));
    const items = await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('HOLD-SECURITY');
    expect(items[0]!.prompt).toContain('router-queue.md');
    expect(items[0]!.prompt).toContain('SEC');
  });

  it('emits an item for RESTOCK drift recurring across days', async () => {
    const rows = Array.from({ length: RESTOCK_RUN_MIN_DRIFT_ROWS * RESTOCK_RUN_MIN_DAYS }, (_, i) =>
      DRIFT('RESTOCK odd drift', (i % RESTOCK_RUN_MIN_DAYS) * DAY + i * 60_000));
    const dir = await runsDir('runs-drift', rows);
    const items = await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('outside the writer');
    expect(items[0]!.prompt).toContain('RESTOCK odd drift');
  });

  it('emits nothing for missing evidence, another repository, or below-bar patterns', async () => {
    expect(await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    expect(await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of verdicts is ordinary operation, not a pattern.
    const quiet = series('trimmed', RESTOCK_RUN_MIN_ROWS - 1, RESTOCK_RUN_MIN_DAYS);
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Clean runs alone never emit.
    const clean = [CLEAN(3_600_000), CLEAN(DAY + 3_600_000), CLEAN(DAY * 2 + 3_600_000)];
    const dirClean = await runsDir('runs-clean', clean);
    expect(await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirClean, now: NOW })).toEqual([]);

    expect(await restockRunBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await restockRunBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series('trimmed', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS);
    // Pad the journal past the 8 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(RESTOCK_RUN_TAIL_BYTES + 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'dispatch-events.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await restockRunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('truncated at the bounded read'))).toBe(true);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows = [
      ...series('trimmed', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
      ...series('lowbold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
      ...series('sechold', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS),
      ...Array.from({ length: RESTOCK_RUN_MIN_DRIFT_ROWS * RESTOCK_RUN_MIN_DAYS }, (_, i) =>
        DRIFT('RESTOCK odd drift', (i % RESTOCK_RUN_MIN_DAYS) * DAY + i * 60_000)),
    ];
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await restockRunBacklogItems(opts);
    const second = await restockRunBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
    const limited = await restockRunBacklogItems({ ...opts, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first.map((i) => i.id)).toContain(limited[0]!.id);
  });

  it('appends restock-run items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      await writeFile(join(runs, 'dispatch-events.log'), series('trimmed', RESTOCK_RUN_MIN_ROWS, RESTOCK_RUN_MIN_DAYS).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const items = first.items.filter((i) => i.id.startsWith('fleet-restock-run-'));
      expect(items).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(items)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-restock-run-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-restock-run-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
