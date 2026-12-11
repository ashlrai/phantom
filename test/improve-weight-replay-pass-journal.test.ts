import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendWeightReplayPass,
  appendWeightReplayPassError,
  weightReplayPassJournalPath,
  WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/weight-replay-pass-journal.js';
import type { WeightReplaySyncResult } from '../src/core/router/weight-replay-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-weight-replay-journal-'));
  journalPath = join(dir, 'metrics', 'improve-weight-replay-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<WeightReplaySyncResult> = {}): WeightReplaySyncResult {
  return {
    state: 'ok',
    ledgerState: 'read',
    journalState: 'read',
    journalTruncated: false,
    datasetJobs: 27,
    evidenceSha: 'a'.repeat(64),
    appended: 0,
    duplicate: true,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendWeightReplayPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendWeightReplayPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('ledger=read');
    expect(row!['detail']).toContain('journal=read');
    expect(row!['detail']).toContain('datasetJobs=27');
    expect(row!['detail']).toContain('duplicate=true');
  });

  it('marks a truncated journal tail in the detail without signalling it', async () => {
    appendWeightReplayPass(pass({ journalTruncated: true, appended: 1, duplicate: false }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=read+T');
    expect(row!['detail']).toContain('appended=1');
  });

  it('signals every non-read state on the outcome fold when the pass is unavailable', async () => {
    for (const state of ['missing', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendWeightReplayPass(pass({
        state: 'unavailable',
        ledgerState: state,
        datasetJobs: null,
        evidenceSha: null,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-ledger-${state}`]);
      expect(row!['detail']).toContain(`ledger=${state}`);
    }
  });

  it('signals unreadable and not-file on the replay journal when the append is blocked', async () => {
    for (const state of ['unreadable', 'not-file'] as const) {
      await rm(journalPath, { force: true });
      appendWeightReplayPass(pass({
        state: 'ledger-blocked',
        journalState: state,
        datasetJobs: 27,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-journal-${state}`]);
    }
    // 'missing' never reaches ledger-blocked — a missing journal is the
    // clean first-run ledger the pass appends against.
    await rm(journalPath, { force: true });
    appendWeightReplayPass(pass({ state: 'ok', journalState: 'missing', appended: 1, duplicate: false }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('journal=missing');
  });

  it('signals present-but-broken side sources in row order and keeps designed absences silent', async () => {
    appendWeightReplayPass(pass({
      sources: {
        // Adverse: present-but-broken reads signal in WEIGHT_REPLAY_SOURCE_NAMES order.
        authority: { state: 'broken', truncated: false },
        eval: { state: 'degraded', truncated: false },
        revert_ledger: { state: 'unreadable', truncated: false },
        router_weights: { state: 'not-file', truncated: false },
        // Designed absences and clean reads never signal.
        spend: { state: 'missing', truncated: false },
        market: { state: 'read', truncated: true },
        empty_tags: { state: 'missing', truncated: false },
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual([
      'src-eval-degraded',
      'src-revert_ledger-unreadable',
      'src-authority-broken',
      'src-router_weights-not-file',
    ]);
    // The detail records every reported source state — the +T marker
    // flags the clipped market tail — plus 'unreported' for the keys
    // the row never reported.
    const detail = row!['detail'] as string;
    expect(detail).toContain('eval:degraded');
    expect(detail).toContain('authority:broken');
    expect(detail).toContain('revert_ledger:unreadable');
    expect(detail).toContain('router_weights:not-file');
    expect(detail).toContain('spend:missing');
    expect(detail).toContain('market:read+T');
    expect(detail).toContain('job_cost:unreported');
  });

  it('records src=unreported when the pass never built a row', async () => {
    appendWeightReplayPass(pass(), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('src=unreported');
  });

  it('suppresses empty-dataset when the market join is present-but-broken', async () => {
    // Zero dataset jobs over a dark market read may be an artifact —
    // market_lane is the fallback arm `chosen` needs — so the
    // src-market-* signal names the real cause and empty-dataset
    // stays silent.
    appendWeightReplayPass(pass({
      datasetJobs: 0,
      sources: { market: { state: 'unreadable', truncated: false } },
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-market-unreadable']);

    // A 'missing' market read is a designed absence — the join simply
    // has nothing to offer — so empty-dataset still signals.
    await rm(journalPath);
    appendWeightReplayPass(pass({
      datasetJobs: 0,
      sources: { market: { state: 'missing', truncated: false } },
    }), { journalPath });
    const [row2] = await rows();
    expect(row2!['signals']).toEqual(['empty-dataset']);
  });

  it('signals empty-dataset only on a clean read that produced zero dataset jobs', async () => {
    appendWeightReplayPass(pass({ datasetJobs: 0 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-dataset'] });

    // An unavailable pass already signalled src-ledger-* — the dark
    // channel is named, not double-counted as an empty fold.
    await rm(journalPath);
    appendWeightReplayPass(pass({
      state: 'unavailable', ledgerState: 'unreadable', datasetJobs: null, evidenceSha: null,
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-ledger-unreadable']);

    // A skipped pass is a designed absence — no signal.
    await rm(journalPath);
    appendWeightReplayPass(pass({ state: 'skipped', datasetJobs: null, evidenceSha: null, appended: 0, duplicate: false }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=skipped');
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendWeightReplayPass(pass({
      state: 'error',
      error: 'outcome fold exploded: nope',
      ledgerState: 'not-read',
      journalState: 'not-read',
      datasetJobs: null,
      evidenceSha: null,
      appended: 0,
      duplicate: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('outcome fold exploded');
    expect(row!['detail']).not.toContain('datasetJobs=0');
    expect(row!['detail']).not.toContain('appended=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendWeightReplayPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendWeightReplayPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendWeightReplayPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('weightReplayPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(weightReplayPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', WEIGHT_REPLAY_PASS_JOURNAL_RELATIVE));
  });
});
