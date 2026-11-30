import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSelfrunEvidence,
  parseSelfrunJournal,
  selfrunBacklogItems,
  SELFRUN_MIN_DAYS,
  SELFRUN_MIN_FAILS,
  SELFRUN_WINDOW_MS,
} from '../src/core/improve/selfrun-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
/** selfrun.log stamp `msAgo` milliseconds before NOW_MS, in the writer's 'YYYY-MM-DDTHH:MM:SS+zzzz' shape (UTC offset). */
const stamp = (msAgo: number): string => `${new Date(NOW_MS - msAgo).toISOString().slice(0, 19)}+0000`;

/** One journal line in the writer's shape: '<stamp> <step> <verdict> <detail>'. */
function line(step: string, verdict: string, detail: string, msAgo: number): string {
  return `${stamp(msAgo)} ${step} ${verdict} ${detail}`;
}

function failLine(step: string, detail: string, msAgo: number): string {
  return line(step, 'fail', detail, msAgo);
}

function okLine(step: string, msAgo: number, detail = 'exit=0'): string {
  return line(step, 'ok', detail, msAgo);
}

function skipLine(step: string, msAgo: number): string {
  return line(step, 'skip', 'interval', msAgo);
}

/**
 * n fail lines for one step/kind spread across `days` distinct UTC days
 * ending today, so each day's block stays inside its own UTC day.
 */
function failSeries(step: string, detail: string, days: number, perDay: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(failLine(step, detail, d * DAY + i * 600_000));
    }
  }
  return rows;
}

describe('parseSelfrunJournal', () => {
  it('keeps on-contract lines and resolves the stamp offset to a true instant', () => {
    const rows = [
      line('restock', 'ok', 'exit=0', 3_600_000),
      line('metrics', 'skip', 'interval', 7_200_000),
      line('restock', 'fail', 'sha_mismatch', 5_000_000),
      line('metrics', 'fail', 'rc=1,scrub_hit:jobs.jsonl', 6_000_000),
      line('close', 'fail', 'watchdog_timeout', 8_000_000),
      // A -0500 stamp for the same instant as NOW_MS: 07:00-0500 == 12:00Z.
      '2026-11-28T07:00:00-0500 gitlink ok exit=0',
      // Colon-form offset is the same contract family: 12:00+01:00 == 11:00Z == NOW-1h.
      '2026-11-28T12:00:00+01:00 hold ok hold=0',
      '',
    ].join('\n');
    const { lines, invalidRows } = parseSelfrunJournal(rows);
    expect(invalidRows).toBe(0);
    expect(lines).toHaveLength(7);
    const gitlink = lines.find((l) => l.step === 'gitlink')!;
    expect(gitlink.atMs).toBe(NOW_MS);
    const hold = lines.find((l) => l.step === 'hold')!;
    expect(hold.atMs).toBe(NOW_MS - 3_600_000);
    const metrics = lines.find((l) => l.step === 'metrics' && l.verdict === 'fail')!;
    expect(metrics.detail).toBe('rc=1,scrub_hit:jobs.jsonl');
  });

  it('counts timestamped rows that fail the writer contract and ignores foreign text', () => {
    const rows = [
      'not a journal line',
      'partial append without stamp',
      '2026-11-28T03:42:11-0500', // stamp only, no step/verdict
      '2026-11-28T03:42:11-0500 bogusstep ok exit=0', // foreign step name
      '2026-11-28T03:42:11-0500 restock warn exit=0', // unknown verdict
      '2026-11-28T03:42:11-0500 restock fail rc=1 bad detail', // detail outside the writer charset
      '2026-02-30T10:00:00+0000 restock fail rc=1', // impossible calendar day
      '2026-11-28T24:00:00+0000 restock fail rc=1', // impossible clock hour
      '2026-11-28T03:42:11+2500 restock fail rc=1', // impossible offset
      '',
    ].join('\n');
    const { lines, invalidRows } = parseSelfrunJournal(rows);
    expect(lines).toHaveLength(0);
    expect(invalidRows).toBe(7);
  });
});

describe('foldSelfrunEvidence', () => {
  it('folds in-window fail verdicts into per-(step, kind) cells and tracks ok context', () => {
    const rows = [
      ...failSeries('restock', 'sha_mismatch', 2, 2),
      okLine('restock', 3_600_000),
      okLine('restock', 7_200_000),
      skipLine('metrics', 1_000_000),
      failLine('metrics', 'rc=1,files=0', 4_000_000),
      failLine('metrics', 'rc=2,files=0', 4_600_000),
    ];
    const { lines } = parseSelfrunJournal(rows.join('\n'));
    const fold = foldSelfrunEvidence(lines, { nowMs: NOW_MS });
    // restock pin cell meets the bars; the metrics rc cell is below them.
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]).toMatchObject({ step: 'restock', kind: 'pin', fails: 4 });
    expect(fold.cells[0]!.days.size).toBe(2);
    expect(fold.allCells.get('metrics:rc')).toMatchObject({ fails: 2 });
    expect(fold.allCells.get('metrics:rc')!.rcCodes).toEqual(new Set(['1', '2']));
    const restockStat = fold.stepStats.get('restock')!;
    expect(restockStat.oks).toBe(2);
    expect(restockStat.lastOkMs).toBe(NOW_MS - 3_600_000);
    expect(fold.records).toBe(rows.length);
    expect(fold.outsideWindow).toBe(0);
  });

  it('classifies fail details into pin, rc and other kinds', () => {
    const rows = [
      ...failSeries('restock', 'sha_mismatch,exit=9', SELFRUN_MIN_DAYS, Math.ceil(SELFRUN_MIN_FAILS / SELFRUN_MIN_DAYS)),
      ...failSeries('metrics', 'rc=1,scrub_hit:jobs.jsonl', SELFRUN_MIN_DAYS, Math.ceil(SELFRUN_MIN_FAILS / SELFRUN_MIN_DAYS)),
      ...failSeries('gitlink', 'watchdog_timeout', SELFRUN_MIN_DAYS, Math.ceil(SELFRUN_MIN_FAILS / SELFRUN_MIN_DAYS)),
    ];
    const { lines } = parseSelfrunJournal(rows.join('\n'));
    const fold = foldSelfrunEvidence(lines, { nowMs: NOW_MS });
    const kinds = new Map(fold.cells.map((c) => [`${c.step}:${c.kind}`, c]));
    expect(kinds.get('restock:pin')!.fails).toBeGreaterThanOrEqual(SELFRUN_MIN_FAILS);
    expect(kinds.get('metrics:rc')!.rcCodes).toEqual(new Set(['1']));
    expect(kinds.get('gitlink:other')!.samples).toContain('watchdog_timeout');
    // Sorted by fail count descending — the three series tie, so step order breaks it.
    expect(fold.cells.map((c) => c.step)).toEqual(['gitlink', 'metrics', 'restock']);
  });

  it('excludes out-of-window and future-skewed lines and counts them', () => {
    const rows = [
      ...failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2),
      failLine('restock', 'sha_mismatch', SELFRUN_WINDOW_MS + DAY), // outside window
      failLine('restock', 'sha_mismatch', -3_600_000), // beyond the 60s future skew
      failLine('restock', 'sha_mismatch', -30_000), // inside the skew allowance
    ];
    const { lines } = parseSelfrunJournal(rows.join('\n'));
    const fold = foldSelfrunEvidence(lines, { nowMs: NOW_MS });
    expect(fold.outsideWindow).toBe(2);
    const cell = fold.allCells.get('restock:pin')!;
    expect(cell.fails).toBe(5); // 4 series + 1 inside skew
    expect(cell.days.size).toBe(2);
  });
});

describe('selfrunBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'selfrun-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose selfrun/selfrun.log carries the given lines. */
  async function runsDir(name: string, rows: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'selfrun'), { recursive: true });
    await writeFile(join(dir, 'selfrun', 'selfrun.log'), rows.join('\n') + '\n');
    return dir;
  }

  it('emits an item for a step whose sha-pin refusals recur across days', async () => {
    const rows = failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2);
    const dir = await runsDir('runs-pin', rows);
    const items = await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'selfrun-tick' });
    expect(item!.id).toMatch(/^fleet-selfrun-[0-9a-f]{16}$/);
    expect(item!.title).toContain('restock');
    expect(item!.title).toContain('sha-pin');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('restock');
    expect(item!.prompt).toContain('selfrun/selfrun.log');
    expect(item!.prompt).toContain('sha_mismatch');
    expect(item!.prompt).toContain('PIN_RESTOCK_SH');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits an item for a step whose nonzero exits recur across days', async () => {
    const rows = [
      ...failSeries('metrics', 'rc=1,files=0', SELFRUN_MIN_DAYS, 2),
      okLine('metrics', 3_600_000, 'files=4'),
      skipLine('metrics', 1_800_000),
    ];
    const dir = await runsDir('runs-rc', rows);
    const items = await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('metrics');
    expect(items[0]!.title).toContain('nonzero');
    expect(items[0]!.prompt).toContain('rc=N');
    expect(items[0]!.prompt).toContain('files=0');
    expect(items[0]!.prompt).toContain('scrub_hit');
    expect(items[0]!.prompt).toContain('1 ok verdict');
  });

  it('emits separate items for different fail kinds on the same step', async () => {
    const rows = [
      ...failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2),
      ...failSeries('restock', 'rc=1,exit=1', SELFRUN_MIN_DAYS, 2),
    ];
    const dir = await runsDir('runs-both', rows);
    const items = await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    expect(items.map((i) => i.title).join(' ')).toContain('sha-pin');
    expect(items.map((i) => i.title).join(' ')).toContain('nonzero');
  });

  it('emits nothing for missing evidence, another repository, or below-bar fails', async () => {
    expect(await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', []);
    // An empty file still reads — no lines, no items.
    expect(await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of fails is an ordinary bad tick, not recurring evidence.
    const quiet = [failLine('restock', 'sha_mismatch', 3_600_000), okLine('restock', 7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet);
    expect(await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Enough fails, one UTC day only.
    const oneDay = failSeries('restock', 'sha_mismatch', 1, SELFRUN_MIN_FAILS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay);
    expect(await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // ok and skip verdicts alone never emit.
    const clean = [okLine('restock', 3_600_000), skipLine('metrics', 1_800_000), okLine('gitlink', 7_200_000)];
    const dirClean = await runsDir('runs-clean', clean);
    expect(await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirClean, now: NOW })).toEqual([]);

    expect(await selfrunBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await selfrunBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('honours the journalPath override and the item limit', async () => {
    const rows = failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2);
    const dir = await runsDir('runs-limit', rows);
    const journal = join(dir, 'selfrun', 'selfrun.log');
    const direct = await selfrunBacklogItems({ repo: 'ashlrai/phantom', journalPath: journal, now: NOW });
    expect(direct).toHaveLength(1);
    const limited = await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const rows = failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2);
    const dir = await runsDir('runs-stable', rows);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await selfrunBacklogItems(opts);
    const second = await selfrunBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2);
    // Pad the journal past the 4 MiB tail so the read reports truncated.
    const pad = 'x'.repeat(5 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', []);
    await writeFile(join(dir, 'selfrun', 'selfrun.log'), pad + '\n' + rows.join('\n') + '\n');
    const items = await selfrunBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('appends selfrun items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'selfrun'), { recursive: true });
      await writeFile(join(runs, 'selfrun', 'selfrun.log'), failSeries('restock', 'sha_mismatch', SELFRUN_MIN_DAYS, 2).join('\n') + '\n');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const selfrunItems = first.items.filter((i) => i.id.startsWith('fleet-selfrun-'));
      expect(selfrunItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(selfrunItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-selfrun-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-selfrun-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
