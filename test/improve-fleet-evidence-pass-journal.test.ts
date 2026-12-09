import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendEmptyTagSyncPass,
  appendFleetEvidencePassError,
  appendModelCapSyncPass,
  FLEET_EVIDENCE_SYNC_NAMES,
  fleetEvidencePassJournalPath,
  fleetEvidencePassJournalRelative,
} from '../src/core/improve/fleet-evidence-pass-journal.js';
import type { FleetEvidenceSyncName } from '../src/core/improve/fleet-evidence-pass-journal.js';
import type { EmptyTagSyncResult } from '../src/core/fleet/empty-tag-sync.js';
import type { ModelCapSyncResult } from '../src/core/fleet/model-cap-sync.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-fleet-evidence-journal-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function emptyTagPass(over: Partial<EmptyTagSyncResult> = {}): EmptyTagSyncResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    truncated: false,
    tagsState: 'read',
    candidates: 6,
    alreadyTagged: 2,
    classified: 4,
    deferred: 0,
    recorded: 4,
    dupcheckOutcomes: 6,
    ...over,
  };
}

function modelCapPass(over: Partial<ModelCapSyncResult> = {}): ModelCapSyncResult {
  return {
    state: 'read',
    jobsPath: '/runs/metrics/jobs.jsonl',
    truncated: false,
    capsState: 'read',
    candidates: 9,
    processed: 9,
    deferred: 0,
    capsFound: 1,
    marksWritten: 1,
    clearsApplied: 0,
    wrote: true,
    ...over,
  };
}

async function rowsFor(name: FleetEvidenceSyncName): Promise<Array<Record<string, unknown>>> {
  const path = fleetEvidencePassJournalPath(name, dir);
  return (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendEmptyTagSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendEmptyTagSyncPass(emptyTagPass(), { runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rowsFor('empty-tag-sync');
    expect(row).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok', signals: [] });
    expect(row!['detail']).toContain('candidates=6');
    expect(row!['detail']).toContain('classified=4');
    expect(row!['detail']).toContain('recorded=4');
    expect(row!['detail']).toContain('dupcheck=6');
    expect(row!['detail']).toContain('src=jobs:read tags:read');
  });

  it('signals the gated tags ledger on every adverse state while missing stays designed', async () => {
    appendEmptyTagSyncPass(emptyTagPass({ tagsState: 'unreadable', candidates: 0, alreadyTagged: 0, classified: 0, recorded: 0, dupcheckOutcomes: 0 }), { runsDir: dir });
    const [row] = await rowsFor('empty-tag-sync');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-tags-unreadable']);
    expect(row!['detail']).toContain('tags:unreadable');

    await rm(fleetEvidencePassJournalPath('empty-tag-sync', dir));
    appendEmptyTagSyncPass(emptyTagPass({ tagsState: 'missing' }), { runsDir: dir });
    const [missing] = await rowsFor('empty-tag-sync');
    expect(missing).toMatchObject({ state: 'ok', signals: [] });
    expect(missing!['detail']).toContain('tags:missing');
  });

  it('signals jobs-ledger degradation on every non-read state including missing', async () => {
    appendEmptyTagSyncPass(emptyTagPass({
      state: 'missing', tagsState: 'not-read',
      candidates: 0, alreadyTagged: 0, classified: 0, deferred: 0, recorded: 0, dupcheckOutcomes: 0,
    }), { runsDir: dir });
    const [row] = await rowsFor('empty-tag-sync');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-jobs-missing']);
    expect(row!['detail']).toContain('jobs:missing');
    expect(row!['detail']).toContain('tags:not-read');
  });

  it('journals a reported error with the carried error text and no zeroed tallies', async () => {
    appendEmptyTagSyncPass(emptyTagPass({
      state: 'error', tagsState: 'not-read', error: 'appendFile EACCES: denied',
      candidates: 0, alreadyTagged: 0, classified: 0, deferred: 0, recorded: 0, dupcheckOutcomes: 0,
    }), { runsDir: dir });
    const [row] = await rowsFor('empty-tag-sync');
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('EACCES');
    expect(row!['detail']).not.toContain('candidates=0');
  });
});

describe('appendModelCapSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with cap tallies', async () => {
    appendModelCapSyncPass(modelCapPass(), { runsDir: dir });
    const [row] = await rowsFor('model-cap-sync');
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('candidates=9');
    expect(row!['detail']).toContain('capsFound=1');
    expect(row!['detail']).toContain('marksWritten=1');
    expect(row!['detail']).toContain('wrote=true');
    expect(row!['detail']).toContain('src=jobs:read caps:read');
  });

  it('signals the gated caps ledger on unreadable while missing stays designed', async () => {
    appendModelCapSyncPass(modelCapPass({ capsState: 'unreadable', candidates: 0, processed: 0, capsFound: 0, marksWritten: 0, wrote: false }), { runsDir: dir });
    const [row] = await rowsFor('model-cap-sync');
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-caps-unreadable']);
    expect(row!['detail']).toContain('caps:unreadable');

    await rm(fleetEvidencePassJournalPath('model-cap-sync', dir));
    appendModelCapSyncPass(modelCapPass({ capsState: 'missing' }), { runsDir: dir });
    const [missing] = await rowsFor('model-cap-sync');
    expect(missing).toMatchObject({ state: 'ok', signals: [] });
    expect(missing!['detail']).toContain('caps:missing');
  });

  it('signals jobs-ledger too-large and pass-error on a reported error', async () => {
    appendModelCapSyncPass(modelCapPass({ state: 'too-large', capsState: 'not-read', candidates: 0, processed: 0, capsFound: 0, marksWritten: 0, wrote: false }), { runsDir: dir });
    const [row] = await rowsFor('model-cap-sync');
    expect(row!['signals']).toEqual(['src-jobs-too-large']);

    await rm(fleetEvidencePassJournalPath('model-cap-sync', dir));
    appendModelCapSyncPass(modelCapPass({
      state: 'error', capsState: 'not-read', error: 'rename EXDEV',
      candidates: 0, processed: 0, capsFound: 0, marksWritten: 0, wrote: false,
    }), { runsDir: dir });
    const [err] = await rowsFor('model-cap-sync');
    expect(err).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(err!['detail']).toContain('EXDEV');
  });
});

describe('appendFleetEvidencePassError', () => {
  it('journals a thrown pass as an error row under the named sync', async () => {
    appendFleetEvidencePassError('model-cap-sync', 'module blew up: nope', {
      runsDir: dir, now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rowsFor('model-cap-sync');
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
    // The other sync's journal was never touched.
    await expect(readFile(fleetEvidencePassJournalPath('empty-tag-sync', dir), 'utf8')).rejects.toThrow();
  });
});

describe('journal paths', () => {
  it('derives one improve-<job>.jsonl per sync under runsDir/metrics', () => {
    expect(FLEET_EVIDENCE_SYNC_NAMES).toEqual(['empty-tag-sync', 'model-cap-sync']);
    for (const name of FLEET_EVIDENCE_SYNC_NAMES) {
      expect(fleetEvidencePassJournalRelative(name)).toBe(join('metrics', `improve-${name}.jsonl`));
      expect(fleetEvidencePassJournalPath(name, '/tmp/runs')).toBe(join('/tmp/runs', 'metrics', `improve-${name}.jsonl`));
    }
  });
});
