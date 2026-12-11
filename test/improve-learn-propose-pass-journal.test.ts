import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendLearnProposePass,
  appendLearnProposePassError,
  learnProposePassJournalPath,
  LEARN_PROPOSE_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/learn-propose-pass-journal.js';
import { PROPOSE_SOURCE_NAMES, type ProposeSourceName, type ProposeSourceRead } from '../src/core/learn/propose.js';
import type { HarnessProposeSyncResult } from '../src/core/learn/propose-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-learn-propose-journal-'));
  journalPath = join(dir, 'metrics', 'improve-learn-propose.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Every source reporting a clean read — the healthy-pass baseline. */
function allRead(): Record<ProposeSourceName, ProposeSourceRead> {
  return Object.fromEntries(
    PROPOSE_SOURCE_NAMES.map((name) => [name, { state: 'read' as const, truncated: false }]),
  ) as Record<ProposeSourceName, ProposeSourceRead>;
}

function sources(over: Partial<Record<ProposeSourceName, ProposeSourceRead>> = {}): Record<ProposeSourceName, ProposeSourceRead> {
  return { ...allRead(), ...over };
}

function pass(over: Partial<HarnessProposeSyncResult> = {}): HarnessProposeSyncResult {
  return {
    state: 'ok',
    jobs: 13,
    failed: 4,
    merged: 9,
    clusters: 2,
    proposed: 1,
    recorded: 1,
    refused: 0,
    openHypotheses: 1,
    laneHealthKnown: false,
    sources: allRead(),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendLearnProposePass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendLearnProposePass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('jobs=13');
    expect(row!['detail']).toContain('merged=9');
    expect(row!['detail']).toContain('recorded=1');
    expect(row!['detail']).toContain('open=1');
    expect(row!['detail']).toContain('jobs:read');
    expect(row!['detail']).toContain('emptyTags:read');
    // No lane-health snapshot reached the fold: clusters scored on shares.
    expect(row!['detail']).toContain('lane=share-fallback');
  });

  it('records lane=health when a lane-health snapshot scored the clusters', async () => {
    appendLearnProposePass(pass({ laneHealthKnown: true }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('lane=health');
    expect(row!['detail']).not.toContain('lane=share-fallback');
  });

  it('marks a truncated tail read in the detail without signalling it', async () => {
    appendLearnProposePass(pass({
      sources: sources({ jobs: { state: 'read', truncated: true } }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('jobs:read+T');
  });

  it('signals every non-read state on the two primary sources', async () => {
    appendLearnProposePass(pass({
      jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
      sources: sources({
        jobs: { state: 'missing', truncated: false },
        dispatchEvents: { state: 'not-file', truncated: false },
      }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-jobs-missing', 'src-dispatchEvents-not-file']);
    expect(row!['detail']).toContain('jobs:missing');
    expect(row!['detail']).toContain('dispatchEvents:not-file');
  });

  it('signals unreadable and not-file on side sources but never their missing state', async () => {
    appendLearnProposePass(pass({
      sources: sources({
        jobStops: { state: 'unreadable', truncated: false },
        mergeEvents: { state: 'not-file', truncated: false },
        // Designed absences: no reaper event, no red-master incident, no review yet.
        stuckJobs: { state: 'missing', truncated: false },
        redMaster: { state: 'missing', truncated: false },
        crossReview: { state: 'missing', truncated: false },
        emptyTags: { state: 'missing', truncated: false },
      }),
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-jobStops-unreadable', 'src-mergeEvents-not-file']);
    // The missing side ledgers still journal their states in detail.
    expect(row!['detail']).toContain('stuckJobs:missing');
    expect(row!['detail']).toContain('redMaster:missing');
  });

  it('signals empty-fold only when every fact-producing source read cleanly', async () => {
    appendLearnProposePass(pass({
      jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
      sources: allRead(),
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-fold'] });

    // A dark fact source explains the zero count — src-* carries it instead.
    await rm(journalPath);
    appendLearnProposePass(pass({
      jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
      sources: sources({ dispatchEvents: { state: 'missing', truncated: false } }),
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-dispatchEvents-missing']);

    // A pass that never reached the fold (no sources reported) is unknown,
    // not an empty fold.
    await rm(journalPath);
    appendLearnProposePass(pass({
      jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
      sources: undefined,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=unreported');
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendLearnProposePass(pass({
      state: 'error',
      error: 'ledger exploded: nope',
      jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
      sources: undefined,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('ledger exploded');
    // The zeroed tallies are untrusted — they must not print as measured.
    expect(row!['detail']).not.toContain('jobs=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendLearnProposePass(pass({
      state: 'error',
      error: `saw ${token}`,
      sources: undefined,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendLearnProposePassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendLearnProposePassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('learnProposePassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(learnProposePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', LEARN_PROPOSE_PASS_JOURNAL_RELATIVE));
  });
});
