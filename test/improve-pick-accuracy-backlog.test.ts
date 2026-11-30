import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldPickAccuracyCells,
  foldPickAccuracyJournal,
  pickAccuracyBacklogItems,
} from '../src/core/improve/pick-accuracy-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-pickacc-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-26T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** ms timestamp `msAgo` before NOW. */
const ago = (msAgo: number): number => NOW.getTime() - msAgo;

const REPO = 'ashlrai/phantom';
const PICK = (n: number): string => `RQ-PICK-${n.toString(16).padStart(4, '0')}`;

interface GradeRow {
  pickId?: string;
  window?: string;
  gradedAt?: number;
  predicted?: number;
  realized?: number;
  hit?: boolean;
  features?: Record<string, number>;
}

/** A grade row exactly as runPickGrader writes it. */
const grade = (
  pickId: string,
  window: '24h' | '7d',
  gradedAtMs: number,
  predicted: number,
  realized: number,
  hit?: boolean,
): GradeRow => ({
  pickId, window, gradedAt: gradedAtMs, predicted, realized,
  // hit defaults to the writer's own rule: same side of 0.5.
  hit: hit ?? (predicted >= 0.5) === (realized >= 0.5),
  features: { mergeRate: predicted },
});

const lines = (rows: Array<object | string>): string =>
  rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

/**
 * Twelve 24h grades over three days, all misses with small errors: the
 * predicted side-of-0.5 call disagrees with realized more often than it
 * agrees while |predicted − realized| stays under the uninformative bound —
 * isolates the anti-predictive cell.
 */
const antiPredictive24h = (): string => lines([
  grade(PICK(1), '24h', ago(3 * DAY), 0.55, 0.43, false),
  grade(PICK(2), '24h', ago(3 * DAY + HOUR), 0.45, 1.0, false),
  grade(PICK(3), '24h', ago(2 * DAY), 0.55, 0.43, false),
  grade(PICK(4), '24h', ago(2 * DAY + HOUR), 0.45, 1.0, false),
  grade(PICK(5), '24h', ago(DAY), 0.55, 0.43, false),
  grade(PICK(6), '24h', ago(DAY + HOUR), 0.45, 1.0, false),
  grade(PICK(7), '24h', ago(20 * HOUR), 0.55, 0.43, false),
  grade(PICK(8), '24h', ago(19 * HOUR), 0.45, 1.0, false),
  grade(PICK(9), '24h', ago(10 * HOUR), 0.55, 0.43, false),
  grade(PICK(10), '24h', ago(9 * HOUR), 0.45, 1.0, false),
  grade(PICK(11), '24h', ago(5 * HOUR), 0.55, 0.43, false),
  grade(PICK(12), '24h', ago(4 * HOUR), 0.45, 1.0, false),
]);

/**
 * Twelve 7d grades over three days, all hits with large errors: predicted
 * and realized agree on the 0.5 side but sit far apart — isolates the
 * uncalibrated cell.
 */
const uncalibrated7d = (): string => lines([
  grade(PICK(1), '7d', ago(3 * DAY), 0.55, 1.0, true),
  grade(PICK(2), '7d', ago(3 * DAY + HOUR), 0.0, 0.43, true),
  grade(PICK(3), '7d', ago(2 * DAY), 0.45, 0.0, true),
  grade(PICK(4), '7d', ago(2 * DAY + HOUR), 0.55, 1.0, true),
  grade(PICK(5), '7d', ago(DAY), 0.0, 0.43, true),
  grade(PICK(6), '7d', ago(DAY + HOUR), 0.45, 0.0, true),
  grade(PICK(7), '7d', ago(20 * HOUR), 0.55, 1.0, true),
  grade(PICK(8), '7d', ago(19 * HOUR), 0.0, 0.43, true),
  grade(PICK(9), '7d', ago(10 * HOUR), 0.45, 0.0, true),
  grade(PICK(10), '7d', ago(9 * HOUR), 0.55, 1.0, true),
  grade(PICK(11), '7d', ago(5 * HOUR), 0.0, 0.43, true),
  grade(PICK(12), '7d', ago(4 * HOUR), 0.45, 0.0, true),
]);

/** Twelve healthy 24h grades: hits with small errors — nothing adverse. */
const healthy24h = (): string => lines(
  Array.from({ length: 12 }, (_, i) =>
    grade(PICK(i + 1), '24h', ago((i + 1) * 5 * HOUR), 0.7, 1.0, true)),
);

describe('pickAccuracyBacklogItems', () => {
  it('turns an anti-predictive 24h window into a valid priority-3 backlog item', async () => {
    const items = await pickAccuracyBacklogItems({
      repo: REPO, gradesText: antiPredictive24h(), now: NOW,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^pick-accuracy-anti-predictive-24h-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'pick-grading' });
    expect(item.title).toContain('missing merges');
    expect(item.prompt).toContain('12 in-window grades');
    expect(item.prompt).toContain('0 hit(s)');
    expect(item.prompt).toContain('0% hit rate');
    expect(item.prompt).toContain('4 distinct UTC day(s)');
    expect(item.prompt).toContain('grades.jsonl');
    expect(item.prompt).toContain('weights.json');
    expect(item.prompt).toContain('learnFleetOutcomes');
    expect(item.prompt).toContain('no-change');
  });

  it('turns an uncalibrated 7d window into a valid priority-3 backlog item', async () => {
    const items = await pickAccuracyBacklogItems({
      repo: REPO, gradesText: uncalibrated7d(), now: NOW,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^pick-accuracy-uncalibrated-7d-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'pick-grading' });
    expect(item.title).toContain('far from realized');
    expect(item.prompt).toContain('12 in-window grades');
    expect(item.prompt).toContain('mean |predicted − realized| of 0.44');
    expect(item.prompt).toContain('uninformative-predictor bound');
    expect(item.prompt).toContain('no-change');
  });

  it('emits both kinds for one window and both windows independently', async () => {
    // Big misses trip both bars at once: hit=false (opposite sides of 0.5)
    // and |predicted − realized| ≈ 0.9 ≥ the uninformative bound.
    const bigMisses = (window: '24h' | '7d'): string => lines(
      Array.from({ length: 12 }, (_, i) =>
        grade(PICK(200 + i), window, ago((i + 1) * 5 * HOUR), i % 2 === 0 ? 0.9 : 0.1, i % 2 === 0 ? 0.0 : 1.0, false)),
    );
    // One window, both kinds → two items in fixed order.
    const oneWindow = await pickAccuracyBacklogItems({ repo: REPO, gradesText: bigMisses('24h'), now: NOW });
    expect(oneWindow.map((i) => i.id)).toEqual([
      expect.stringMatching(/^pick-accuracy-anti-predictive-24h-/),
      expect.stringMatching(/^pick-accuracy-uncalibrated-24h-/),
    ]);
    // Both windows adverse → the four-cell bound.
    const both = await pickAccuracyBacklogItems({
      repo: REPO,
      gradesText: lines([...bigMisses('24h').trimEnd().split('\n'), ...bigMisses('7d').trimEnd().split('\n')]),
      now: NOW,
    });
    expect(both).toHaveLength(4);
    expect(both.map((i) => i.id)).toEqual([
      expect.stringMatching(/^pick-accuracy-anti-predictive-24h-/),
      expect.stringMatching(/^pick-accuracy-uncalibrated-24h-/),
      expect.stringMatching(/^pick-accuracy-anti-predictive-7d-/),
      expect.stringMatching(/^pick-accuracy-uncalibrated-7d-/),
    ]);
  });

  it('keeps cells quiet below the grade or day bar and on healthy accuracy', async () => {
    // Fewer than PICK_ACCURACY_MIN_GRADES in-window grades — a rate cannot mean anything.
    const few = lines(antiPredictive24h().trimEnd().split('\n').slice(0, 8));
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: few, now: NOW })).toEqual([]);
    // Enough grades but all on one UTC day.
    const oneDay = lines(
      Array.from({ length: 12 }, (_, i) =>
        grade(PICK(i + 1), '24h', ago(i * HOUR), i % 2 === 0 ? 0.55 : 0.45, i % 2 === 0 ? 0.43 : 1.0, false)),
    );
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: oneDay, now: NOW })).toEqual([]);
    // Healthy accuracy — hits with small errors.
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: healthy24h(), now: NOW })).toEqual([]);
    // Hit rate exactly at the floor is not below it; mae under the bar is not at it.
    // All twelve rows stay inside the window and span three days, so only the
    // rates — not the grade or day bars — keep this quiet.
    const borderline = lines(
      Array.from({ length: 12 }, (_, i) =>
        grade(PICK(i + 1), '24h', ago((i + 1) * 5 * HOUR), 0.6, i % 2 === 0 ? 1.0 : 0.43, i % 2 === 0)),
    );
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: borderline, now: NOW })).toEqual([]);
  });

  it('ignores grades outside the evidence window and malformed rows', async () => {
    // All adverse rows older than the 7-day window — context, never evidence.
    const stale = lines(
      Array.from({ length: 12 }, (_, i) =>
        grade(PICK(i + 1), '24h', ago(8 * DAY + i * HOUR), 0.55, 0.43, false)),
    );
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: stale, now: NOW })).toEqual([]);
    // A journal that is only malformed lines proves nothing.
    expect(await pickAccuracyBacklogItems({
      repo: REPO, gradesText: 'garbage\n{"pickId":1}\n{"pickId":"x","window":"24h","gradedAt":"soon"}\n', now: NOW,
    })).toEqual([]);
  });

  it('stays silent when the grades journal is missing or unreadable', async () => {
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: null, now: NOW })).toEqual([]);
    expect(await pickAccuracyBacklogItems({
      repo: REPO, gradesPath: path.join(home, 'absent-grades.jsonl'), now: NOW,
    })).toEqual([]);
    // A path that is not a file cannot prove what the accuracy was.
    const gradesDir = path.join(home, 'grades-dir');
    fs.mkdirSync(gradesDir, { recursive: true });
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesPath: gradesDir, now: NOW })).toEqual([]);
  });

  it('yields nothing for empty input, bad repo or a non-fleet repository', async () => {
    const grades = antiPredictive24h();
    expect(await pickAccuracyBacklogItems({ repo: '', gradesText: grades, now: NOW })).toEqual([]);
    expect(await pickAccuracyBacklogItems({ repo: 'not-a-repo', gradesText: grades, now: NOW })).toEqual([]);
    expect(await pickAccuracyBacklogItems({ repo: 'ashlrai/lexicon', gradesText: grades, now: NOW })).toEqual([]);
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: '', now: NOW })).toEqual([]);
    expect(await pickAccuracyBacklogItems({ repo: REPO, gradesText: '\n\n', now: NOW })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const grades = antiPredictive24h();
    const first = await pickAccuracyBacklogItems({ repo: REPO, gradesText: grades, now: NOW });
    const second = await pickAccuracyBacklogItems({ repo: REPO, gradesText: grades, now: NOW });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // A different adverse window keeps its own id.
    const grown = lines([...grades.trimEnd().split('\n'), ...uncalibrated7d().trimEnd().split('\n')]);
    const third = await pickAccuracyBacklogItems({ repo: REPO, gradesText: grown, now: NOW });
    expect(third.map((i) => i.id)).toContain(first[0]!.id);
  });

  it('reads the default grades journal under the OS home', async () => {
    const picksDir = path.join(home, '.ashlr', 'picks');
    fs.mkdirSync(picksDir, { recursive: true });
    fs.writeFileSync(path.join(picksDir, 'grades.jsonl'), antiPredictive24h());
    const items = await pickAccuracyBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^pick-accuracy-anti-predictive-24h-/);
  });
});

describe('pick accuracy fold purity', () => {
  it('foldPickAccuracyJournal tallies per-window hits, mae and day spread', () => {
    const fold = foldPickAccuracyJournal(lines([
      grade('RQ-1', '24h', ago(DAY), 0.6, 1.0, true),
      grade('RQ-2', '24h', ago(2 * DAY), 0.4, 0.0, true),
      grade('RQ-3', '24h', ago(8 * DAY), 0.9, 0.0, false), // outside window
      grade('RQ-4', '7d', ago(DAY), 0.2, 1.0, false),
      'garbage',
      { pickId: 'RQ-5', window: '12h', gradedAt: ago(DAY) },
      { pickId: 'RQ-6', window: '24h', gradedAt: ago(DAY), predicted: 1.4, realized: 0.5, hit: true }, // out of [0,1]
    ]), NOW.getTime());
    expect(fold.rows).toBe(4);
    expect(fold.malformed).toBe(3);
    expect(fold.outsideWindow).toBe(1);
    expect(fold.inWindow).toBe(3);
    const d24 = fold.windows['24h'];
    expect(d24.grades).toBe(2);
    expect(d24.hits).toBe(2);
    expect(d24.hitRate).toBe(1);
    // |0.6-1.0| + |0.4-0.0| = 0.4 + 0.4 → mae 0.4
    expect(d24.mae).toBeCloseTo(0.4, 5);
    expect(d24.days.size).toBe(2);
    const d7 = fold.windows['7d'];
    expect(d7.grades).toBe(1);
    expect(d7.hitRate).toBe(0);
    expect(d7.mae).toBeCloseTo(0.8, 5);
  });

  it('foldPickAccuracyCells applies the grade, day and kind bars', () => {
    // Anti-predictive 24h clears; healthy 7d does not.
    const fold = foldPickAccuracyJournal(
      lines([...antiPredictive24h().trimEnd().split('\n'), ...healthy24h().trimEnd().split('\n').map((l) => l.replace('"24h"', '"7d"'))]),
      NOW.getTime(),
    );
    const cells = foldPickAccuracyCells(fold);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'anti-predictive', window: '24h' });
    // Uncalibrated 7d alone.
    const fold2 = foldPickAccuracyJournal(uncalibrated7d(), NOW.getTime());
    const cells2 = foldPickAccuracyCells(fold2);
    expect(cells2).toHaveLength(1);
    expect(cells2[0]).toMatchObject({ kind: 'uncalibrated', window: '7d' });
    // Nothing adverse → no cells.
    expect(foldPickAccuracyCells(foldPickAccuracyJournal(healthy24h(), NOW.getTime()))).toHaveLength(0);
  });
});

describe('pick accuracy items through discovery', () => {
  it('appends pick-accuracy items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_HOME = path.join(home, 'ashlr-home');
      fs.mkdirSync(process.env.ASHLR_HOME, { recursive: true });
      const picksDir = path.join(home, '.ashlr', 'picks');
      fs.mkdirSync(picksDir, { recursive: true });
      fs.writeFileSync(path.join(picksDir, 'grades.jsonl'), antiPredictive24h());
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const acc = first.items.filter((i) => i.id.startsWith('pick-accuracy-'));
      expect(acc).toHaveLength(1);
      expect(acc[0]!.id).toMatch(/^pick-accuracy-anti-predictive-24h-/);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(acc)).toBe(acc.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('pick-accuracy-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('pick-accuracy-'))).toHaveLength(acc.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
