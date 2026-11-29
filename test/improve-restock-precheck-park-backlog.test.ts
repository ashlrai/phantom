import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseRestockPrecheckParkDocument,
  restockPrecheckParkBacklogItems,
  restockPrecheckParkCells,
  RESTOCK_PRECHECK_PARK_CHRONIC_COUNT,
  RESTOCK_PRECHECK_PARK_RELATIVE,
} from '../src/core/improve/restock-precheck-park-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const KEY = 'a'.repeat(64);
/** One writer-shaped entry: park at `parkSec`, count n → retry_at = park + backoff(n). */
function entry(count: number, parkSec: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const backoff = Math.min(3600, 60 * 2 ** (count - 1));
  return { key: KEY, count, retry_at: parkSec + backoff, ...extra };
}
function doc(entries: Record<string, unknown>): string {
  return JSON.stringify(entries);
}

describe('parseRestockPrecheckParkDocument', () => {
  it('validates the writer contract and derives the recorded park time', () => {
    const parkSec = 1_700_000_000;
    const parsed = parseRestockPrecheckParkDocument(doc({
      'RQ-ONE': entry(5, parkSec, { code: 13, reason: 'files_and_tests_exist' }),
      'RQ-TWO': entry(7, parkSec + 60, { code: 11, reason: 'open_pr' }),
    }));
    expect(parsed.malformed).toBe(0);
    expect(parsed.entries).toHaveLength(2);
    const one = parsed.entries.find((e) => e.job === 'RQ-ONE')!;
    expect(one).toMatchObject({
      count: 5, code: 13, reason: 'files_and_tests_exist',
      retryAtMs: (parkSec + 960) * 1000, lastParkAtMs: parkSec * 1000,
    });
    const two = parsed.entries.find((e) => e.job === 'RQ-TWO')!;
    expect(two.count).toBe(7);
    expect(two.lastParkAtMs).toBe((parkSec + 60) * 1000); // count 7 → one-hour rung
  });

  it('tolerates absent code/reason and sanitizes recorded text', () => {
    const parsed = parseRestockPrecheckParkDocument(doc({
      'RQ-BARE': entry(3, 1_700_000_000),
      'RQ-MESSY': entry(4, 1_700_000_100, { code: 12, reason: 'line one\nline two ' + 'x'.repeat(300) }),
    }));
    expect(parsed.malformed).toBe(0);
    const bare = parsed.entries.find((e) => e.job === 'RQ-BARE')!;
    expect(bare.code).toBeNull();
    expect(bare.reason).toBe('unrecorded reason');
    const messy = parsed.entries.find((e) => e.job === 'RQ-MESSY')!;
    expect(messy.reason).not.toContain('\n');
    expect(messy.reason.length).toBeLessThanOrEqual(120);
  });

  it('skips and counts off-contract entries and documents', () => {
    const parsed = parseRestockPrecheckParkDocument(doc({
      'RQ-GOOD': entry(2, 1_700_000_000),
      'bad job!': entry(2, 1_700_000_000),
      'RQ-NOCOUNT': { key: KEY, retry_at: 1_700_000_000 },
      'RQ-BADCOUNT': { key: KEY, count: 8, retry_at: 1_700_000_000 },
      'RQ-ZERORETRY': { key: KEY, count: 2, retry_at: -5 },
      'RQ-STRINGCOUNT': { key: KEY, count: '2', retry_at: 1_700_000_000 },
      'RQ-NOTREC': 'nope',
    }));
    expect(parsed.entries.map((e) => e.job)).toEqual(['RQ-GOOD']);
    expect(parsed.malformed).toBe(6);
    expect(parseRestockPrecheckParkDocument('not json').entries).toEqual([]);
    expect(parseRestockPrecheckParkDocument('[1,2]').entries).toEqual([]);
    expect(parseRestockPrecheckParkDocument('{}').entries).toEqual([]);
  });
});

describe('restockPrecheckParkCells', () => {
  const park = (count: number, code: number | null, reason: string, job: string, sec: number) => ({
    job, count, code, reason,
    retryAtMs: (sec + Math.min(3600, 60 * 2 ** (count - 1))) * 1000,
    lastParkAtMs: sec * 1000,
  });

  it('emits a job cell only at the ladder cap', () => {
    const cells = restockPrecheckParkCells([
      park(RESTOCK_PRECHECK_PARK_CHRONIC_COUNT, 13, 'files_and_tests_exist', 'RQ-MID', 100),
      park(7, 11, 'open_pr', 'RQ-CAP', 200),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'job', job: 'RQ-CAP', count: 7 });
  });

  it('emits a signature cell only for two or more distinct chronic jobs', () => {
    const solo = restockPrecheckParkCells([
      park(6, 13, 'symbols_defined', 'RQ-ONLY', 100),
      park(2, 13, 'symbols_defined', 'RQ-FRESH', 100),
    ]);
    expect(solo).toEqual([]);
    const pair = restockPrecheckParkCells([
      park(5, 13, 'symbols_defined', 'RQ-A', 100),
      park(6, 13, 'symbols_defined', 'RQ-B', 200),
      park(5, 11, 'open_pr', 'RQ-C', 300), // different signature: stays silent
    ]);
    expect(pair).toHaveLength(1);
    expect(pair[0]).toMatchObject({ kind: 'reason', code: '13', reason: 'symbols_defined', count: 2, maxCount: 6 });
    expect(pair[0]!.jobs.sort()).toEqual(['RQ-A', 'RQ-B']);
  });

  it('splits signatures on code as well as reason', () => {
    const cells = restockPrecheckParkCells([
      park(5, 11, 'open_pr', 'RQ-A', 100),
      park(5, 12, 'open_pr', 'RQ-B', 100),
      park(5, 11, 'open_pr', 'RQ-C', 100),
    ]);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'reason', code: '11', count: 2 });
  });
});

describe('restockPrecheckParkBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const PARK_SEC = 1_700_000_000;

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'restock-precheck-park-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir holding queue/restock-precheck-parked.json (or a custom parkPath file). */
  async function runsDir(name: string, parkJson?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'queue'), { recursive: true });
    if (parkJson !== undefined) await writeFile(join(dir, RESTOCK_PRECHECK_PARK_RELATIVE), parkJson);
    return dir;
  }

  it('emits a job item for an entry at the ladder cap', async () => {
    const dir = await runsDir('runs-cap', doc({
      'RQ-STUCK': entry(7, PARK_SEC, { code: 13, reason: 'files_and_tests_exist' }),
      'RQ-SHALLOW': entry(2, PARK_SEC, { code: 11, reason: 'open_pr' }),
    }));
    const items = await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'restock-precheck-park' });
    expect(item.id).toMatch(/^fleet-restock-precheck-park-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('RQ-STUCK');
    expect(item.prompt).toContain('RQ-STUCK');
    expect(item.prompt).toContain('restock-precheck-parked.json');
    expect(item.prompt).toContain('files_and_tests_exist');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('snapshot');
    expect(item.prompt).not.toContain('RQ-SHALLOW');
  });

  it('emits a signature item for a recurring (code, reason) pair', async () => {
    const dir = await runsDir('runs-sig', doc({
      'RQ-A': entry(5, PARK_SEC, { code: 13, reason: 'symbols_defined' }),
      'RQ-B': entry(6, PARK_SEC + 500, { code: 13, reason: 'symbols_defined' }),
      'RQ-C': entry(5, PARK_SEC, { code: 11, reason: 'open_pr' }),
    }));
    const items = await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toContain('symbols_defined');
    expect(item.prompt).toContain('RQ-A');
    expect(item.prompt).toContain('RQ-B');
    expect(item.prompt).not.toContain('RQ-C');
    expect(item.prompt).toContain('2 distinct jobs');
  });

  it('stays silent on shallow parks, empty or malformed documents, and missing files', async () => {
    const shallow = await runsDir('runs-shallow', doc({
      'RQ-A': entry(4, PARK_SEC, { code: 13, reason: 'x' }),
      'RQ-B': entry(4, PARK_SEC, { code: 13, reason: 'x' }),
    }));
    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: shallow })).toEqual([]);

    const empty = await runsDir('runs-empty', '{}');
    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty })).toEqual([]);

    const malformed = await runsDir('runs-malformed', '{"RQ-A": broken');
    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: malformed })).toEqual([]);

    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such') })).toEqual([]);
  });

  it('emits nothing for another repository and honours ASHLR_RUNS_DIR', async () => {
    const dir = await runsDir('runs-repo', doc({ 'RQ-CAP': entry(7, PARK_SEC, { code: 13, reason: 'x' }) }));
    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/other', runsDir: dir })).toEqual([]);
    expect(await restockPrecheckParkBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir })).toHaveLength(1);

    const envDir = join(home, 'env-runs');
    await mkdir(join(envDir, 'queue'), { recursive: true });
    await writeFile(join(envDir, RESTOCK_PRECHECK_PARK_RELATIVE), doc({ 'RQ-CAP': entry(7, PARK_SEC, { code: 13, reason: 'x' }) }));
    process.env.ASHLR_RUNS_DIR = envDir;
    const viaEnv = await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom' });
    expect(viaEnv).toHaveLength(1);
    // An explicit runsDir wins over the environment.
    const explicit = await runsDir('runs-explicit', '{}');
    expect(await restockPrecheckParkBacklogItems({ repo: 'ashlrai/phantom', runsDir: explicit })).toEqual([]);
  });

  it('honours the parkPath override and derives a stable id across refreshes', async () => {
    const parkFile = join(home, 'custom-park.json');
    await writeFile(parkFile, doc({ 'RQ-CAP': entry(7, PARK_SEC, { code: 13, reason: 'x' }) }));
    const opts = { repo: 'ashlrai/phantom', parkPath: parkFile };
    const first = await restockPrecheckParkBacklogItems(opts);
    const second = await restockPrecheckParkBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    // A different cell identity derives a different id.
    await writeFile(parkFile, doc({ 'RQ-CAP2': entry(7, PARK_SEC, { code: 13, reason: 'x' }) }));
    const third = await restockPrecheckParkBacklogItems(opts);
    expect(third[0]!.id).not.toBe(first[0]!.id);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'queue'), { recursive: true });
    await writeFile(join(runs, RESTOCK_PRECHECK_PARK_RELATIVE), doc({
      'RQ-STUCK': entry(7, Math.floor(Date.now() / 1000), { code: 13, reason: 'files_and_tests_exist' }),
    }));
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const parkItems = first.items.filter((i) => i.id.startsWith('fleet-restock-precheck-park-'));
    expect(parkItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(parkItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-restock-precheck-park-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-restock-precheck-park-'))).toHaveLength(1);
  });
});
