import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stuckFixesBacklogItems, foldStuckFixCells } from '../src/core/improve/stuck-fixes-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';
import type { StuckFixRow } from '../src/core/fleet/stuck-fixes.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-stuckfixes-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-26T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (msAgo: number): string => new Date(NOW.getTime() - msAgo).toISOString();

const REPO = 'ashlrai/phantom';
const JOB = (n: number): string => `FIXUP-MAIN-ashlrai-phantom-${n.toString(16).padStart(7, '0')}`;

interface JobRow {
  job?: string;
  repo?: string;
  pr_url?: string;
  phase?: string;
  ts?: string;
}

const prRow = (job: string, repo: string, pr: number, msAgo: number): JobRow => ({
  job, repo, pr_url: `https://github.com/${repo}/pull/${pr}`, phase: 'pr-open', ts: iso(msAgo),
});
const terminal = (job: string, msAgo: number, state = 'MERGED'): JobRow => ({
  job, phase: state, ts: iso(msAgo),
});

const lines = (rows: JobRow[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

const writeJobs = (rows: JobRow[]): string => {
  const dir = path.join(home, '.ashlr-runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'jobs.jsonl');
  fs.writeFileSync(p, lines(rows));
  return p;
};

/** Three stuck repairs on three distinct UTC days — the recurring cell. */
const recurringRows = (): JobRow[] => [
  prRow(JOB(1), REPO, 11, 3 * DAY),
  prRow(JOB(2), REPO, 12, 2 * DAY),
  prRow(JOB(3), REPO, 13, DAY),
];

describe('stuckFixesBacklogItems', () => {
  it('emits one item per recurring evidence repo', async () => {
    writeJobs(recurringRows());
    const items = await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^stuck-fixes-[0-9a-f]{16}$/);
    expect(item.area).toBe('main-guardian');
    expect(item.repo).toBe(REPO);
    expect(item.prompt).toContain('3 distinct FIXUP-MAIN');
    expect(item.prompt).toContain('stuck-fixes --json');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays silent for a non-fleet target repo', async () => {
    writeJobs(recurringRows());
    expect(await stuckFixesBacklogItems({ repo: 'ashlrai/lexicon', homeDir: home, now: NOW })).toEqual([]);
    expect(await stuckFixesBacklogItems({ repo: 'someone/else', homeDir: home, now: NOW })).toEqual([]);
  });

  it('stays silent under the recurring bars', async () => {
    // Two jobs on two days — below STUCK_FIXES_MIN_JOBS.
    writeJobs([prRow(JOB(1), REPO, 11, 3 * DAY), prRow(JOB(2), REPO, 12, 2 * DAY)]);
    expect(await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW })).toEqual([]);
    // Three jobs but all published the same UTC day.
    writeJobs([prRow(JOB(1), REPO, 11, 5 * HOUR), prRow(JOB(2), REPO, 12, 4 * HOUR), prRow(JOB(3), REPO, 13, 3 * HOUR)]);
    expect(await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW })).toEqual([]);
  });

  it('excludes jobs that reached a terminal verdict', async () => {
    writeJobs([...recurringRows(), terminal(JOB(1), 2 * DAY)]);
    // JOB(1) now has a MERGED row — only two stuck jobs remain, under the bar.
    expect(await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW })).toEqual([]);
  });

  it('keys cells on the evidence repo, not the target', async () => {
    writeJobs([
      prRow(JOB(1), 'ashlrai/lexicon', 21, 3 * DAY),
      prRow(JOB(2), 'ashlrai/lexicon', 22, 2 * DAY),
      prRow(JOB(3), 'ashlrai/lexicon', 23, DAY),
    ]);
    const items = await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.repo).toBe('ashlrai/lexicon');
    expect(items[0]!.prompt).toContain('ashlrai/lexicon');
  });

  it('yields no items on a missing or malformed ledger', async () => {
    expect(await stuckFixesBacklogItems({ repo: REPO, homeDir: home, now: NOW })).toEqual([]);
    const p = path.join(home, 'bad.jsonl');
    fs.writeFileSync(p, 'not json\n{bad\n');
    expect(await stuckFixesBacklogItems({ repo: REPO, jobsPath: p, now: NOW })).toEqual([]);
  });
});

describe('foldStuckFixCells', () => {
  const row = (repo: string | null, publishedAt: string, n = 1, ageMinutes = 60): StuckFixRow => ({
    job: JOB(n), repo, prUrl: `https://github.com/x/y/pull/${n}`, publishedAt, ageMinutes,
  });

  it('groups by repo and applies the recurring bars', () => {
    const cells = foldStuckFixCells([
      row('ashlrai/phantom', '2026-11-24T00:00:00Z', 1),
      row('ashlrai/phantom', '2026-11-25T00:00:00Z', 2),
      row('ashlrai/phantom', '2026-11-25T01:00:00Z', 3),
      row(null, '2026-11-25T02:00:00Z', 4),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.repo).toBe('ashlrai/phantom');
    expect(cells[0]!.rows).toHaveLength(3);
    expect(cells[0]!.days).toEqual(['2026-11-24', '2026-11-25']);
  });

  it('returns no cells when every group is under the bars', () => {
    expect(foldStuckFixCells([row('ashlrai/phantom', '2026-11-25T00:00:00Z')])).toEqual([]);
    expect(foldStuckFixCells([])).toEqual([]);
  });
});
