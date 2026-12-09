import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CI_BOUNDARY_MAX_GH_READS } from '../src/core/fleet/ci-boundary-sync.js';
import type { CiBoundarySyncResult } from '../src/core/fleet/ci-boundary-sync.js';
import {
  appendCiBoundaryPass,
  appendCiBoundaryPassError,
  ciBoundaryPassJournalPath,
  CI_BOUNDARY_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/ci-boundary-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-ci-boundary-journal-'));
  journalPath = join(dir, 'metrics', 'improve-ci-boundary-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<CiBoundarySyncResult> = {}): CiBoundarySyncResult {
  return {
    state: 'ok',
    ledgerState: 'read',
    ledgerTruncated: false,
    stateFile: 'read',
    candidates: 4,
    stateJobs: 9,
    ghReads: 3,
    ghFailures: 0,
    stampedStart: 1,
    stampedComplete: 2,
    settled: 5,
    pending: 1,
    malformed: 0,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendCiBoundaryPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendCiBoundaryPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('ledger=read');
    expect(row!['detail']).toContain('stateFile=read');
    expect(row!['detail']).toContain('ghReads=3');
    expect(row!['detail']).toContain('stampedComplete=2');
    expect(row!['detail']).toContain('pending=1');
  });

  it('marks a truncated ledger tail in the detail without signalling it', async () => {
    appendCiBoundaryPass(pass({ ledgerTruncated: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('ledger=read+T');
  });

  it('signals every non-readable jobs-ledger state that blocks the pass', async () => {
    for (const state of ['unreadable', 'not-file'] as const) {
      await rm(journalPath, { force: true });
      appendCiBoundaryPass(pass({
        state: 'ledger-blocked',
        ledgerState: state,
        candidates: 0, stateJobs: 9,
        ghReads: 0, ghFailures: 0, stampedStart: 0, stampedComplete: 0,
        settled: 0, pending: 0, malformed: 0,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-ledger-${state}`]);
      expect(row!['detail']).toContain(`ledger=${state}`);
    }
  });

  it('signals a blocked pass whose ledger read state went unreported', async () => {
    appendCiBoundaryPass(pass({
      state: 'ledger-blocked',
      ledgerState: 'not-read',
      candidates: 0, stateJobs: 9,
      ghReads: 0, ghFailures: 0, stampedStart: 0, stampedComplete: 0,
      settled: 0, pending: 0, malformed: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['ledger-blocked'] });
    expect(row!['detail']).toContain('ledger=not-read');
  });

  it('signals a missing jobs ledger on a completed pass — dark evidence on an armed fleet', async () => {
    appendCiBoundaryPass(pass({
      ledgerState: 'missing', candidates: 0, stateJobs: 0,
      ghReads: 0, ghFailures: 0, stampedStart: 0, stampedComplete: 0,
      settled: 0, pending: 0, malformed: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-ledger-missing'] });
    expect(row!['detail']).toContain('ledger=missing');
  });

  it('signals degraded dedup state-file reads but not a missing one', async () => {
    for (const state of ['unreadable', 'not-file', 'degraded'] as const) {
      await rm(journalPath, { force: true });
      appendCiBoundaryPass(pass({ stateFile: state }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-statefile-${state}`]);
    }
    // 'missing' is the clean never-persisted state — designed absence.
    await rm(journalPath, { force: true });
    appendCiBoundaryPass(pass({ stateFile: 'missing' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('stateFile=missing');
  });

  it('signals gh-all-failed only when every gh read failed', async () => {
    appendCiBoundaryPass(pass({ ghReads: 3, ghFailures: 3 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toContain('gh-all-failed');

    // Partial failure is per-job evidence the state file's ghMisses records.
    await rm(journalPath, { force: true });
    appendCiBoundaryPass(pass({ ghReads: 4, ghFailures: 2 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).not.toContain('gh-all-failed');

    // Zero gh reads is a quiet pass, not an outage.
    await rm(journalPath, { force: true });
    appendCiBoundaryPass(pass({ ghReads: 0, ghFailures: 0, candidates: 0, pending: 0 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).not.toContain('gh-all-failed');
  });

  it('signals gh-cap-saturated only at the read budget with candidates still pending', async () => {
    appendCiBoundaryPass(pass({
      ghReads: CI_BOUNDARY_MAX_GH_READS, pending: 3, candidates: 45,
    }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toContain('gh-cap-saturated');

    // Budget hit but nothing left pending — throughput kept up.
    await rm(journalPath, { force: true });
    appendCiBoundaryPass(pass({ ghReads: CI_BOUNDARY_MAX_GH_READS, pending: 0 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).not.toContain('gh-cap-saturated');

    // Pending work but the budget was not exhausted — normal catch-up.
    await rm(journalPath, { force: true });
    appendCiBoundaryPass(pass({ ghReads: CI_BOUNDARY_MAX_GH_READS - 1, pending: 5 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).not.toContain('gh-cap-saturated');
  });

  it('signals malformed ledger lines on a completed pass', async () => {
    appendCiBoundaryPass(pass({ malformed: 2 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['ledger-malformed'] });
    expect(row!['detail']).toContain('malformed=2');
  });

  it('does not classify tally signals on a ledger-blocked pass', async () => {
    appendCiBoundaryPass(pass({
      state: 'ledger-blocked',
      ledgerState: 'unreadable',
      ghReads: 0, ghFailures: 0, malformed: 0, pending: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-ledger-unreadable']);
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendCiBoundaryPass(pass({
      state: 'error',
      error: 'jobs ledger append failed: EACCES',
      ledgerState: 'not-read',
      stateFile: 'not-read',
      candidates: 0, stateJobs: 0, ghReads: 0, ghFailures: 0,
      stampedStart: 0, stampedComplete: 0, settled: 0, pending: 0, malformed: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('jobs ledger append failed');
    expect(row!['detail']).not.toContain('ghReads=0');
    expect(row!['detail']).not.toContain('malformed=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendCiBoundaryPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendCiBoundaryPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendCiBoundaryPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('ciBoundaryPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(ciBoundaryPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', CI_BOUNDARY_PASS_JOURNAL_RELATIVE));
  });
});
