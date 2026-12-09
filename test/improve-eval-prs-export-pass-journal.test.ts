import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendEvalPrsExportPass,
  appendEvalPrsExportPassError,
  evalPrsExportPassJournalPath,
  EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/eval-prs-export-pass-journal.js';
import type { EvalPrsExportReport } from '../src/core/fleet/eval-prs-export.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-eval-prs-journal-'));
  journalPath = join(dir, 'metrics', 'improve-eval-prs-export.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function report(over: Partial<EvalPrsExportReport> = {}): EvalPrsExportReport {
  return {
    schema: 'fleet.eval-prs-export.v1',
    generatedAt: '2026-12-01T10:00:00.000Z',
    apply: true,
    repos: [
      { repo: 'ashlrai/phantom', state: 'ok', rows: 12 },
      { repo: 'ashlrai/lexicon', state: 'ok', rows: 3 },
    ],
    rows: 15,
    fetchedRows: 15,
    droppedRows: 0,
    bytes: 4096,
    state: 'written',
    detail: null,
    path: join(dir, 'metrics', 'eval-prs.json'),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendEvalPrsExportPass', () => {
  it('journals a healthy written pass as an ok heartbeat row with tallies', async () => {
    appendEvalPrsExportPass(report(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=written');
    expect(row!['detail']).toContain('apply=true');
    expect(row!['detail']).toContain('repos=2');
    expect(row!['detail']).toContain('repoFailed=0');
    expect(row!['detail']).toContain('rows=15');
    expect(row!['detail']).toContain('fetched=15');
    expect(row!['detail']).toContain('dropped=0');
  });

  it('journals a gh-missing pass as a designed absence with no signal', async () => {
    appendEvalPrsExportPass(report({
      state: 'missing', detail: 'gh not available', repos: [], rows: 0, fetchedRows: 0, bytes: 0, path: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=missing');
    expect(row!['detail']).toContain('detail=gh not available');
  });

  it('signals export-degraded on a partial export and names the failed repos', async () => {
    appendEvalPrsExportPass(report({
      state: 'degraded',
      detail: 'one or more repo reads failed',
      repos: [
        { repo: 'ashlrai/phantom', state: 'ok', rows: 12 },
        { repo: 'ashlrai/lexicon', state: 'failed', rows: 0 },
        { repo: 'ashlrai/locus', state: 'failed', rows: 0 },
      ],
      rows: 12, fetchedRows: 12,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['export-degraded'] });
    expect(row!['detail']).toContain('repoFailed=2');
    expect(row!['detail']).toContain('failedRepos=ashlrai/lexicon,ashlrai/locus');
    expect(row!['detail']).toContain('detail=one or more repo reads failed');
  });

  it('caps the failed repo names quoted in detail', async () => {
    const repos = Array.from({ length: 8 }, (_, i) => ({
      repo: `ashlrai/repo-${i}`, state: i < 6 ? 'failed' as const : 'ok' as const, rows: i < 6 ? 0 : 4,
    }));
    appendEvalPrsExportPass(report({
      state: 'degraded', detail: 'one or more repo reads failed', repos, rows: 8, fetchedRows: 8,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('repoFailed=6');
    expect(row!['detail']).toContain('failedRepos=ashlrai/repo-0,ashlrai/repo-1,ashlrai/repo-2,ashlrai/repo-3,+2');
  });

  it('signals empty-export only on a clean read that produced zero rows', async () => {
    appendEvalPrsExportPass(report({
      repos: [{ repo: 'ashlrai/phantom', state: 'ok', rows: 0 }],
      rows: 0, fetchedRows: 0, bytes: 3,
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-export'] });

    // A degraded pass already signalled export-degraded — the dark
    // channel is named, not double-counted as an empty export.
    await rm(journalPath);
    appendEvalPrsExportPass(report({
      state: 'degraded', detail: 'one or more repo reads failed',
      repos: [{ repo: 'ashlrai/phantom', state: 'failed', rows: 0 }],
      rows: 0, fetchedRows: 0,
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['export-degraded']);

    // A dry-run preview over clean reads is the same empty evidence.
    await rm(journalPath);
    appendEvalPrsExportPass(report({
      state: 'dry-run', apply: false,
      repos: [{ repo: 'ashlrai/phantom', state: 'ok', rows: 0 }],
      rows: 0, fetchedRows: 0, path: null,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-export'] });
    expect(row!['detail']).toContain('apply=false');
  });

  it('journals a reported error as an error row without partial tallies', async () => {
    appendEvalPrsExportPass(report({
      state: 'error',
      detail: 'every repo read failed',
      repos: [
        { repo: 'ashlrai/phantom', state: 'failed', rows: 0 },
        { repo: 'ashlrai/lexicon', state: 'failed', rows: 0 },
      ],
      rows: 0, fetchedRows: 0, bytes: 0, path: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('every repo read failed');
    expect(row!['detail']).not.toContain('repos=2');
    expect(row!['detail']).not.toContain('rows=0');
    expect(row!['detail']).not.toContain('failedRepos=');
  });

  it('leaves repo tallies unreported on a report outside its contract', async () => {
    const partial = { state: 'written', rows: 4 } as unknown as EvalPrsExportReport;
    appendEvalPrsExportPass(partial, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=written');
    expect(row!['detail']).toContain('rows=4');
    expect(row!['detail']).not.toContain('repos=');
    expect(row!['detail']).not.toContain('repoFailed=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendEvalPrsExportPass(report({ state: 'error', detail: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendEvalPrsExportPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendEvalPrsExportPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('evalPrsExportPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(evalPrsExportPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE));
  });
});
