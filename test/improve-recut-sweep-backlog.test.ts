import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldRecutSweepRows,
  parseRecutSweepLedger,
  recutSweepBacklogItems,
  recutSweepCells,
  RECUT_SWEEP_CHURN_MIN_PRS,
  RECUT_SWEEP_CHURN_MIN_ROWS,
  RECUT_SWEEP_MIN_DAYS,
  RECUT_SWEEP_MIN_ROWS,
} from '../src/core/improve/recut-sweep-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-recut-sweep-')));
  process.env.HOME = home;
  process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const REPO = 'ashlrai/phantom';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

/** One journal row `days` before NOW (fractional hours via `hours`). */
const row = (days: number, pr: number, headSha: string, id?: string, hours = 0): string => {
  const at = new Date(NOW.getTime() - days * 86400_000 + hours * 3600_000).toISOString();
  return JSON.stringify({ at, pr, headSha, id: id ?? `RECUT${pr}${String(1100 + (days % 28)).padStart(4, '0')}` });
};

const ledgerText = (rows: string[]): string => `${rows.join('\n')}\n`;

const writeLedger = (content: string): string => {
  const dir = path.join(home, 'runs', 'queue');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'recut-sweep.jsonl');
  fs.writeFileSync(file, content);
  return file;
};

/** n mint rows for one PR spread across `days` distinct UTC days ending yesterday. */
const prSeries = (pr: number, days: number, perDay = 1, sha = SHA_A): string[] => {
  const rows: string[] = [];
  for (let d = 1; d <= days; d++) {
    for (let i = 0; i < perDay; i++) rows.push(row(d, pr, sha, undefined, i * 2));
  }
  return rows;
};

describe('parseRecutSweepLedger', () => {
  it('parses contract-valid rows and counts malformed lines', () => {
    const { rows, malformed } = parseRecutSweepLedger(ledgerText([
      row(1, 101, SHA_A),
      'not json',
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 102, headSha: SHA_B, id: 'RECUT1021123', extra: 'ignored' }),
      JSON.stringify([1, 2, 3]),
      '',
      '   ',
    ]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ pr: 101, headSha: SHA_A, id: expect.stringMatching(/^RECUT/) });
    expect(rows[1]).toMatchObject({ pr: 102, headSha: SHA_B });
    expect(malformed).toBe(2);
  });

  it('rejects rows outside the writer contract', () => {
    const bad = [
      JSON.stringify({ at: 'not-a-date', pr: 1, headSha: SHA_A, id: 'RECUT1' }),
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 0, headSha: SHA_A, id: 'RECUT0' }),
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 1.5, headSha: SHA_A, id: 'RECUT1' }),
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 7, headSha: 'abc', id: 'RECUT7' }),
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 7, headSha: SHA_A, id: 'bad id!' }),
      JSON.stringify({ at: '2026-11-22T00:00:00Z', pr: 7, headSha: SHA_A }),
      'null',
      '"string"',
    ];
    const { rows, malformed } = parseRecutSweepLedger(ledgerText(bad));
    expect(rows).toHaveLength(0);
    expect(malformed).toBe(bad.length);
  });
});

describe('foldRecutSweepRows + recutSweepCells', () => {
  it('emits a per-PR cell at the recurring bars and not below them', () => {
    const below = parseRecutSweepLedger(ledgerText(prSeries(55, RECUT_SWEEP_MIN_DAYS, 1)));
    expect(recutSweepCells(foldRecutSweepRows(below.rows, 0, NOW.getTime())).filter(c => c.kind === 'pr-recut')).toHaveLength(0);

    const at = parseRecutSweepLedger(ledgerText([
      ...prSeries(55, 1, RECUT_SWEEP_MIN_ROWS),
      row(2, 55, SHA_B),
    ]));
    const cells = recutSweepCells(foldRecutSweepRows(at.rows, 0, NOW.getTime()));
    const pr = cells.find(c => c.kind === 'pr-recut' && c.pr === 55);
    expect(pr).toBeDefined();
    expect(pr!.rows).toBe(RECUT_SWEEP_MIN_ROWS + 1);
    expect(pr!.days.size).toBe(RECUT_SWEEP_MIN_DAYS);
    expect(pr!.headShas.size).toBe(2);
  });

  it('ignores rows outside the window and beyond the future skew', () => {
    const old = row(30, 77, SHA_A);
    const future = row(-1, 77, SHA_A);
    const { rows } = parseRecutSweepLedger(ledgerText([old, future, ...prSeries(77, 2, 2)]));
    const fold = foldRecutSweepRows(rows, 0, NOW.getTime());
    const pr = [...fold.cells.values()].find(c => c.kind === 'pr-recut');
    expect(pr!.rows).toBe(4);
  });

  it('emits the churn cell only at volume across distinct PRs', () => {
    // Same rows spread across too few PRs: no churn cell.
    const few = parseRecutSweepLedger(ledgerText(prSeries(1, 3, 3).concat(prSeries(2, 3, 1))));
    const fewCells = recutSweepCells(foldRecutSweepRows(few.rows, 0, NOW.getTime()));
    expect(fewCells.filter(c => c.kind === 'recut-churn')).toHaveLength(0);

    // Enough rows, days and PRs: churn emits alongside per-PR cells.
    const prs = Array.from({ length: RECUT_SWEEP_CHURN_MIN_PRS }, (_, i) => 100 + i);
    const many = prs.flatMap((pr, i) => prSeries(pr, 2 + i, 2));
    expect(many.length).toBeGreaterThanOrEqual(RECUT_SWEEP_CHURN_MIN_ROWS);
    const fold = foldRecutSweepRows(parseRecutSweepLedger(ledgerText(many)).rows, 0, NOW.getTime());
    const churn = recutSweepCells(fold).find(c => c.kind === 'recut-churn');
    expect(churn).toBeDefined();
    expect(churn!.prs.size).toBe(RECUT_SWEEP_CHURN_MIN_PRS);
    expect(churn!.days.size).toBeGreaterThanOrEqual(RECUT_SWEEP_MIN_DAYS);
  });
});

describe('recutSweepBacklogItems', () => {
  it('returns no items for a missing, empty or quiet journal', async () => {
    expect(await recutSweepBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeLedger('');
    expect(await recutSweepBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeLedger(ledgerText(prSeries(9, 1, 1)));
    expect(await recutSweepBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('emits valid backlog items for recurring per-PR mints', async () => {
    writeLedger(ledgerText([...prSeries(42, 1, 2, SHA_A), row(2, 42, SHA_B), row(3, 42, SHA_C)]));
    const items = await recutSweepBacklogItems({ repo: REPO, now: NOW });
    expect(items.length).toBeGreaterThanOrEqual(1);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.area).toBe('recut-sweep');
      expect(item.priority).toBe(3);
      expect(item.repo).toBe(REPO);
    }
    const prItem = items.find(i => i.title.includes('#42'));
    expect(prItem).toBeDefined();
    expect(prItem!.id).toMatch(/^recut-sweep-pr-42-[0-9a-f]{16}$/);
    expect(prItem!.prompt).toContain('PR #42');
    expect(prItem!.prompt).toContain('metrics/jobs.jsonl');
    expect(prItem!.prompt).toContain('no-change');
  });

  it('emits the corrupt-lines item at the malformed bar', async () => {
    const corrupt = ['garbage', '{"bad":', '42', 'null'];
    writeLedger(ledgerText([...corrupt, ...prSeries(5, 1, 1)]));
    const items = await recutSweepBacklogItems({ repo: REPO, now: NOW });
    const corruptItem = items.find(i => i.id.startsWith('recut-sweep-corrupt-'));
    expect(corruptItem).toBeDefined();
    expect(corruptItem!.prompt).toContain('4 non-blank');
  });

  it('gates on the fleet repository name', async () => {
    writeLedger(ledgerText([...prSeries(42, 2, 2), row(3, 42, SHA_B)]));
    expect(await recutSweepBacklogItems({ repo: 'someone/else', now: NOW })).toEqual([]);
    expect(await recutSweepBacklogItems({ repo: 'ashlrai/phantom-fork', now: NOW })).toEqual([]);
    expect(await recutSweepBacklogItems({ repo: 'phantom', now: NOW })).not.toEqual([]);
  });

  it('reads <runsDir>/queue/recut-sweep.jsonl and honors injected text', async () => {
    const custom = path.join(home, 'custom-runs');
    fs.mkdirSync(path.join(custom, 'queue'), { recursive: true });
    fs.writeFileSync(path.join(custom, 'queue', 'recut-sweep.jsonl'), ledgerText([...prSeries(8, 2, 2), row(3, 8, SHA_B)]));
    const viaDir = await recutSweepBacklogItems({ repo: REPO, runsDir: custom, now: NOW });
    expect(viaDir.length).toBeGreaterThanOrEqual(1);

    const viaText = await recutSweepBacklogItems({
      repo: REPO, now: NOW,
      ledgerText: ledgerText([...prSeries(8, 2, 2), row(3, 8, SHA_B)]),
    });
    expect(viaText.map(i => i.id)).toEqual(viaDir.map(i => i.id));
  });

  it('marks truncated tails as lower bounds in prompts', async () => {
    // Out-of-window filler first, then the recurring rows last: the bounded
    // tail drops the filler head, keeps the live rows, and flags truncation.
    const filler = Array.from({ length: 4000 }, (_, i) => row(30 + (i % 3), 1000 + (i % 7), SHA_A));
    writeLedger(ledgerText([...filler, ...prSeries(42, 2, 3), row(3, 42, SHA_B)]));
    const items = await recutSweepBacklogItems({ repo: REPO, now: NOW });
    const prItem = items.find(i => i.title.includes('#42'));
    expect(prItem).toBeDefined();
    expect(prItem!.prompt).toContain('lower bound');
  });
});

describe('discoverBacklog wiring', () => {
  it('surfaces recut-sweep items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const savedRuns = process.env.ASHLR_RUNS_DIR;
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    try {
      writeLedger(ledgerText([...prSeries(42, 2, 2), row(3, 42, SHA_B)]));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const sweep = first.items.filter((i) => i.id.startsWith('recut-sweep-'));
      expect(sweep.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(first.errors.filter((e) => e.startsWith('recutSweepBacklogItems'))).toEqual([]);
      expect(appendUserBacklogItems(sweep)).toBe(sweep.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('recut-sweep-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('recut-sweep-'))).toHaveLength(sweep.length);
    } finally {
      if (savedRuns === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = savedRuns;
      vi.useRealTimers();
    }
  });
});
