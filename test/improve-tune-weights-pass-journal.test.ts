import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendTuneWeightsPass,
  appendTuneWeightsPassError,
  tuneWeightsPassJournalPath,
  TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/tune-weights-pass-journal.js';
import type { TuneWeightsSyncResult } from '../src/core/router/tune-weights-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-tune-weights-journal-'));
  journalPath = join(dir, 'metrics', 'improve-tune-weights-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<TuneWeightsSyncResult> = {}): TuneWeightsSyncResult {
  return {
    state: 'ok',
    ledgerState: 'read',
    journalState: 'read',
    cohorts: 12,
    weightsProposed: 5,
    appended: 2,
    deduplicated: 3,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendTuneWeightsPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendTuneWeightsPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('ledger=read');
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('cohorts=12');
    expect(row!['detail']).toContain('weightsProposed=5');
    expect(row!['detail']).toContain('appended=2');
    expect(row!['detail']).toContain('deduplicated=3');
  });

  it('signals every non-read state on the outcome fold when the pass is unavailable', async () => {
    for (const state of ['missing', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendTuneWeightsPass(pass({
        state: 'unavailable',
        ledgerState: state,
        cohorts: null,
        weightsProposed: null,
        appended: null,
        deduplicated: null,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-ledger-${state}`]);
      expect(row!['detail']).toContain(`ledger=${state}`);
    }
  });

  it('signals unreadable, not-file and too-large on the weights journal when the append is blocked', async () => {
    for (const state of ['unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendTuneWeightsPass(pass({
        state: 'ledger-blocked',
        journalState: state,
        appended: null,
        deduplicated: null,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-journal-${state}`]);
    }
    // 'missing' never reaches ledger-blocked — a missing journal is the
    // clean first-run ledger the pass appends against.
    await rm(journalPath, { force: true });
    appendTuneWeightsPass(pass({ state: 'ok', journalState: 'missing', appended: 1, deduplicated: 4 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');
  });

  it('signals empty-cohorts only on a clean read that produced zero cohorts', async () => {
    appendTuneWeightsPass(pass({ cohorts: 0, weightsProposed: 0, appended: 0, deduplicated: 0 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-cohorts'] });

    // An unavailable pass already signalled src-ledger-* — the dark
    // channel is named, not double-counted as an empty fold.
    await rm(journalPath);
    appendTuneWeightsPass(pass({
      state: 'unavailable', ledgerState: 'unreadable', cohorts: null, weightsProposed: null, appended: null, deduplicated: null,
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-ledger-unreadable']);

    // A blocked pass never reaches the cohort verdict — the src-journal
    // signal already names the dark write boundary.
    await rm(journalPath);
    appendTuneWeightsPass(pass({ state: 'ledger-blocked', journalState: 'not-file', cohorts: 0, weightsProposed: 0, appended: null, deduplicated: null }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-journal-not-file']);

    // A skipped pass is a designed absence — no signal.
    await rm(journalPath);
    appendTuneWeightsPass(pass({ state: 'skipped', cohorts: null, weightsProposed: null, appended: null, deduplicated: null }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=skipped');
  });

  it('signals present-but-broken side sources in fold order and keeps designed absences silent', async () => {
    appendTuneWeightsPass(pass({
      sources: {
        // Adverse: present-but-broken reads signal in TUNE_WEIGHTS_SOURCE_NAMES order.
        authority: { state: 'broken', truncated: false },
        eval: { state: 'degraded', truncated: false },
        revertLedger: { state: 'unreadable', truncated: false },
        // Designed absences and clean reads never signal.
        spend: { state: 'missing', truncated: false },
        market: { state: 'read', truncated: true },
        emptyTags: { state: 'missing', truncated: false },
        routeShadow: { state: 'read', truncated: false },
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual([
      'src-eval-degraded',
      'src-revertLedger-unreadable',
      'src-authority-broken',
    ]);
    // The detail records every reported source state — the +T marker
    // flags the clipped market tail — plus 'unreported' for the keys
    // the fold never reported.
    const detail = row!['detail'] as string;
    expect(detail).toContain('eval:degraded');
    expect(detail).toContain('authority:broken');
    expect(detail).toContain('revertLedger:unreadable');
    expect(detail).toContain('spend:missing');
    expect(detail).toContain('market:read+T');
    expect(detail).toContain('routeShadow:read');
    expect(detail).toContain('jobCost:unreported');
  });

  it('records src=unreported when the pass never reached a reporting fold', async () => {
    appendTuneWeightsPass(pass(), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('src=unreported');
  });

  it('suppresses empty-cohorts when the work-market attribution read is present-but-broken', async () => {
    // Zero cohorts over a dark workMarket read may be an attribution
    // artifact — the src-workMarket-* signal names the real cause and
    // empty-cohorts stays silent.
    appendTuneWeightsPass(pass({
      cohorts: 0, weightsProposed: 0, appended: 0, deduplicated: 0,
      sources: { workMarket: { state: 'not-file', truncated: false } },
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-workMarket-not-file']);

    // A 'missing' workMarket read is a designed absence — the fallback
    // simply has nothing to offer — so empty-cohorts still signals.
    await rm(journalPath);
    appendTuneWeightsPass(pass({
      cohorts: 0, weightsProposed: 0, appended: 0, deduplicated: 0,
      sources: { workMarket: { state: 'missing', truncated: false } },
    }), { journalPath });
    const [row2] = await rows();
    expect(row2!['signals']).toEqual(['empty-cohorts']);
  });

  it('does not signal zero proposals when cohorts exist — refused cohorts are the fold working', async () => {
    // Every cohort below min_sample or a zero pool merge rate emits no
    // weight by design; cohorts > 0 means the fold saw real evidence.
    appendTuneWeightsPass(pass({ cohorts: 4, weightsProposed: 0, appended: 0, deduplicated: 0 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('weightsProposed=0');
  });

  it('journals a reported error as an error row without untrusted tallies', async () => {
    appendTuneWeightsPass(pass({
      state: 'error',
      error: 'cohort fold exploded: nope',
      ledgerState: 'not-read',
      journalState: 'not-read',
      cohorts: null,
      weightsProposed: null,
      appended: null,
      deduplicated: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('cohort fold exploded');
    expect(row!['detail']).not.toContain('cohorts=0');
    expect(row!['detail']).not.toContain('weightsProposed=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendTuneWeightsPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendTuneWeightsPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendTuneWeightsPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('tuneWeightsPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(tuneWeightsPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE));
  });
});
