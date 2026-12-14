import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendTestSupplyCandidate,
  defaultTestSupplyCandidatesPath,
  readTestSupplyCandidatesFile,
  TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE,
  TEST_SUPPLY_CANDIDATES_MAX_BYTES,
} from '../src/core/driver/test-supply-candidates.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-test-supply-candidates-'));
  journalPath = join(dir, 'metrics', 'test-supply-candidates.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ROW = { v: 1, repo: 'phantom', file: 'src/x.test.ts', title: 'handles y' };

describe('readTestSupplyCandidatesFile', () => {
  it('reports absent for a missing file — the designed empty source', async () => {
    const read = readTestSupplyCandidatesFile(journalPath);
    expect(read).toEqual({ state: 'absent', cases: [], rows: 0, ignored: 0 });
  });

  it('reports not-file when a directory sits at the journal path', async () => {
    await mkdir(journalPath, { recursive: true });
    expect(readTestSupplyCandidatesFile(journalPath).state).toBe('not-file');
  });

  it('reports too-large past the 1 MiB bound', async () => {
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(journalPath, 'x'.repeat(TEST_SUPPLY_CANDIDATES_MAX_BYTES + 1));
    expect(readTestSupplyCandidatesFile(journalPath).state).toBe('too-large');
  });

  it('reads valid v:1 rows in file order and ignores malformed lines', async () => {
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(journalPath, [
      JSON.stringify(ROW),
      '',
      'not json at all',
      JSON.stringify({ ...ROW, v: 2, title: 'wrong version' }),
      JSON.stringify({ v: 1, repo: 'phantom', file: 'src/y.test.ts' }),
      JSON.stringify({ v: 1, repo: 'phantom', file: 'src/z.test.ts', title: 'third', at: '2026-12-01T00:00:00Z', source: 'review-signals' }),
      JSON.stringify([1, 2, 3]),
    ].join('\n') + '\n');
    const read = readTestSupplyCandidatesFile(journalPath);
    expect(read.state).toBe('read');
    expect(read.rows).toBe(6);
    expect(read.ignored).toBe(4);
    expect(read.cases).toEqual([
      { repo: 'phantom', file: 'src/x.test.ts', title: 'handles y', journal: true },
      { repo: 'phantom', file: 'src/z.test.ts', title: 'third', journal: true, source: 'review-signals' },
    ]);
  });

  it('ignores overlong lines rather than parsing them', async () => {
    await mkdir(join(dir, 'metrics'), { recursive: true });
    await writeFile(journalPath, `${JSON.stringify(ROW)}\n${'x'.repeat(5000)}\n`);
    const read = readTestSupplyCandidatesFile(journalPath);
    expect(read.cases).toHaveLength(1);
    expect(read.ignored).toBe(1);
  });
});

describe('appendTestSupplyCandidate', () => {
  it('appends v:1 rows the reader folds back, creating the metrics dir', async () => {
    appendTestSupplyCandidate(
      { repo: 'phantom', file: 'src/x.test.ts', title: 'handles y', source: 'review-signals' },
      { path: journalPath, now: new Date('2026-12-01T10:00:00.000Z') },
    );
    appendTestSupplyCandidate(
      { repo: 'phantom', file: 'src/x.test.ts', title: 'handles z' },
      { path: journalPath, now: new Date('2026-12-01T11:00:00.000Z') },
    );
    const read = readTestSupplyCandidatesFile(journalPath);
    expect(read.state).toBe('read');
    expect(read.cases).toEqual([
      { repo: 'phantom', file: 'src/x.test.ts', title: 'handles y', journal: true, source: 'review-signals' },
      { repo: 'phantom', file: 'src/x.test.ts', title: 'handles z', journal: true },
    ]);
    const text = await readFile(journalPath, 'utf8');
    expect(text).toContain('"source":"review-signals"');
    expect(text).toContain('"at":"2026-12-01T10:00:00.000Z"');
  });

  it('refuses empty or non-string fields', async () => {
    expect(() => appendTestSupplyCandidate({ repo: '', file: 'f', title: 't' }, { path: journalPath })).toThrow('repo');
    expect(() => appendTestSupplyCandidate({ repo: 'r', file: 'f', title: '' }, { path: journalPath })).toThrow('title');
  });
});

describe('defaultTestSupplyCandidatesPath', () => {
  it('resolves under the runs dir metrics path', () => {
    const previous = process.env['ASHLR_RUNS_DIR'];
    delete process.env['ASHLR_RUNS_DIR'];
    try {
      expect(defaultTestSupplyCandidatesPath('/home/x')).toBe(
        join('/home/x', '.ashlr-runs', TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE),
      );
      process.env['ASHLR_RUNS_DIR'] = '/tmp/runs-env';
      expect(defaultTestSupplyCandidatesPath('/home/x')).toBe(
        join('/tmp/runs-env', TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE),
      );
    } finally {
      if (previous === undefined) delete process.env['ASHLR_RUNS_DIR'];
      else process.env['ASHLR_RUNS_DIR'] = previous;
    }
  });
});
