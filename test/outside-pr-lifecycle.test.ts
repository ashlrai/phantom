/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldOutsidePrOutcomeJournal, syncOutsidePrLifecycleTelemetry,
} from '../src/core/metrics/outside-pr-lifecycle.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';
import { outsidePrOutcomeJournalPath } from '../src/core/fleet/outside-pr-outcome-ledger.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const MERGED_AT = '2026-10-28T15:30:00.000Z';
const RECORDED_AT = '2026-10-28T16:00:00.000Z';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const outcome = (over: Record<string, unknown> = {}) => line({
  v: 1,
  kind: 'fleet.outside-pr-outcome.v1',
  at: RECORDED_AT,
  repo: 'ashlrai/phantom',
  number: 42,
  title: 'Community fix',
  author: 'ext-contributor',
  agent: 'cursor',
  model: null,
  mergedAt: MERGED_AT,
  createdAt: '2026-10-27T10:00:00.000Z',
  reviews: { decision: 'APPROVED', latest: 1 },
  ci: 'success',
  diff: { additions: 12, deletions: 3, changedFiles: 2 },
  reverted: 'no',
  ...over,
});
const closed = (over: Record<string, unknown> = {}) => line({
  v: 1,
  kind: 'fleet.outside-pr-closed.v1',
  at: RECORDED_AT,
  repo: 'ashlrai/phantom',
  number: 43,
  title: 'Closed unmerged',
  author: 'ext-contributor',
  agent: null,
  model: null,
  closedAt: '2026-10-28T14:00:00.000Z',
  createdAt: null,
  reviews: null,
  ci: null,
  diff: null,
  ...over,
});
const scan = (over: Record<string, unknown> = {}) => line({
  v: 1,
  kind: 'fleet.outside-pr-scan.v1',
  at: RECORDED_AT,
  sourceState: 'healthy',
  windowDays: 30,
  since: '2026-09-28T00:00:00.000Z',
  revertLedger: 'read',
  repos: [],
  ...over,
});

let directory: string;
let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'outside-pr-lifecycle-')));
  chmodSync(directory, 0o700);
  home = join(directory, 'home');
  mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
  chmodSync(home, 0o700);
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(directory, { recursive: true, force: true });
});

const journalRows = () => readTelemetry();

describe('foldOutsidePrOutcomeJournal', () => {
  it('emits a pr.merged candidate carrying the journaled evidence', () => {
    const { candidates, folded, ignored, undated } = foldOutsidePrOutcomeJournal(outcome(), NOW_MS);
    expect(folded).toBe(1);
    expect(ignored).toBe(0);
    expect(undated).toBe(0);
    expect(candidates).toEqual([{
      kind: 'pr.merged',
      sessionId: 'outside-pr:ashlrai/phantom#42',
      agent: 'cursor',
      ts: MERGED_AT,
      pr: {
        repo: 'ashlrai/phantom', number: 42, deployedToProduction: true,
        additions: 12, deletions: 3, files: 2,
      },
    }]);
    expect(candidates[0]).not.toHaveProperty('model');
  });

  it('reports unknown agent and omits diff fields the journal never recorded', () => {
    const text = outcome({ agent: null, diff: null, reviews: null, ci: null });
    const { candidates } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(candidates[0]).toMatchObject({ agent: 'unknown' });
    expect(candidates[0]!.pr).not.toHaveProperty('additions');
    expect(candidates[0]!.pr).not.toHaveProperty('deletions');
    expect(candidates[0]!.pr).not.toHaveProperty('files');
    expect(candidates[0]!.pr).not.toHaveProperty('model');
  });

  it('canonicalises the repo the way every PR-identity consumer keys it', () => {
    const text = outcome({ repo: 'Ashlrai/Phantom' });
    const { candidates } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(candidates[0]!.pr.repo).toBe('ashlrai/phantom');
    expect(candidates[0]!.sessionId).toBe('outside-pr:ashlrai/phantom#42');
  });

  it('emits pr.reverted beside the merge only when the newest verdict is yes', () => {
    const yes = foldOutsidePrOutcomeJournal(outcome({ reverted: 'yes' }), NOW_MS);
    expect(yes.candidates.map((c) => c.kind)).toEqual(['pr.merged', 'pr.reverted']);
    expect(yes.candidates[1]).toMatchObject({
      kind: 'pr.reverted', sessionId: 'outside-pr:ashlrai/phantom#42',
      agent: 'cursor', ts: RECORDED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, additions: 12, deletions: 3, files: 2 },
    });
    expect(yes.candidates[1]!.pr).not.toHaveProperty('deployedToProduction');

    for (const verdict of ['no', 'unknown'] as const) {
      const held = foldOutsidePrOutcomeJournal(outcome({ reverted: verdict }), NOW_MS);
      expect(held.candidates.map((c) => c.kind)).toEqual(['pr.merged']);
    }
  });

  it('lets the newest journaled row per PR decide the verdict', () => {
    const flipped = [
      outcome({ reverted: 'no', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ reverted: 'yes', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const up = foldOutsidePrOutcomeJournal(flipped, NOW_MS);
    expect(up.candidates.map((c) => c.kind)).toEqual(['pr.merged', 'pr.reverted']);
    expect(up.candidates[1]!.ts).toBe('2026-10-28T18:00:00.000Z');

    const down = [
      outcome({ reverted: 'yes', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ reverted: 'no', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const cleared = foldOutsidePrOutcomeJournal(down, NOW_MS);
    expect(cleared.candidates.map((c) => c.kind)).toEqual(['pr.merged']);
  });

  it('skips rows whose mergedAt is missing, unparseable or future-dated', () => {
    const text = [
      outcome({ number: 1, mergedAt: 'not a date' }),
      outcome({ number: 2, mergedAt: '2026-10-29T00:00:00.000Z' }), // beyond the 60s skew
      outcome({ number: 3, mergedAt: '2026-10-28T20:00:30.000Z' }), // inside the skew
      'garbage line',
      '{"v":1,"kind":"unknown.kind"}',
    ].join('\n');
    const { candidates, folded, ignored, undated } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(3);
    expect(ignored).toBe(2);
    expect(undated).toBe(2);
    expect(candidates.map((c) => c.pr.number)).toEqual([3]);
  });

  it('ignores closed-without-merge and scan rows — no merge evidence, no row', () => {
    const text = [outcome(), closed(), scan(), closed({ number: 44 })].join('\n');
    const { candidates, folded } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(1);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.kind).toBe('pr.merged');
  });

  it('drops receipts stamped ahead of the read bound', () => {
    const text = outcome({ at: '2026-10-28T21:00:00.000Z' });
    const { candidates, folded } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(0);
    expect(candidates).toEqual([]);
  });
});

describe('syncOutsidePrLifecycleTelemetry', () => {
  it('appends pr.merged and pr.reverted rows and dedups on replay', async () => {
    const text = outcome({ reverted: 'yes' });
    const first = await syncOutsidePrLifecycleTelemetry({ journalText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows.map((e) => e.kind)).toEqual(['pr.merged', 'pr.reverted']);
    expect(rows[0]).toMatchObject({
      sessionId: 'outside-pr:ashlrai/phantom#42', agent: 'cursor',
      ts: MERGED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, deployedToProduction: true, additions: 12, deletions: 3, files: 2 },
    });
    expect(rows[0]).not.toHaveProperty('model');
    expect(rows[1]).toMatchObject({ kind: 'pr.reverted', ts: RECORDED_AT, pr: { repo: 'ashlrai/phantom', number: 42 } });
    expect(rows[1]).not.toHaveProperty('pr.deployedToProduction');

    const second = await syncOutsidePrLifecycleTelemetry({ journalText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(2);
    expect(journalRows().filter((e) => e.kind.startsWith('pr.'))).toHaveLength(2);
  });

  it('reads the journal from the runs dir when no text is injected', async () => {
    const runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(outsidePrOutcomeJournalPath(runsDir), outcome() + '\n');
    const result = await syncOutsidePrLifecycleTelemetry({ runsDir, now: NOW });
    expect(result.state).toBe('read');
    expect(result.journalPath).toBe(outsidePrOutcomeJournalPath(runsDir));
    expect(result.recorded).toBe(1);
    expect(journalRows().filter((e) => e.kind === 'pr.merged')).toHaveLength(1);
  });

  it('reports missing journal state without writing', async () => {
    const result = await syncOutsidePrLifecycleTelemetry({ runsDir: join(directory, 'empty-runs'), now: NOW });
    expect(result.state).toBe('missing');
    expect(result.recorded).toBe(0);
    expect(existsSync(metricsFile())).toBe(false);
  });

  it('passes through a non-file journal state without writing', async () => {
    const runsDir = join(directory, 'runs');
    mkdirSync(outsidePrOutcomeJournalPath(runsDir), { recursive: true });
    const result = await syncOutsidePrLifecycleTelemetry({ runsDir, now: NOW });
    expect(result.state).toBe('not-file');
    expect(result.recorded).toBe(0);
    expect(existsSync(metricsFile())).toBe(false);
  });

  it('fails closed when the telemetry journal cannot be read for dedup', async () => {
    const file = metricsFile();
    mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
    writeFileSync(file, 'x'.repeat(64 * 1024 * 1024 + 1));
    const result = await syncOutsidePrLifecycleTelemetry({ journalText: outcome(), now: NOW });
    expect(result.state).toBe('telemetry-unreadable');
    expect(result.recorded).toBe(0);
  });

  it('joins recorded red-master incidents onto pr.merged only', async () => {
    const counts = new Map([['ashlrai/phantom#42', 2]]);
    const result = await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ reverted: 'yes' }), now: NOW, redMasterCulpritCounts: counts,
    });
    expect(result.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows[0]).toMatchObject({ kind: 'pr.merged', pr: { followUpFixes: 2 } });
    expect(rows[1]).toMatchObject({ kind: 'pr.reverted' });
    expect(rows[1]).not.toHaveProperty('pr.followUpFixes');
  });

  it('leaves followUpFixes absent for repos the red-master journal cannot vouch for', async () => {
    const counts = new Map([['ashlrai/phantom#42', 2]]);
    await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ repo: 'ashlrai/lexicon' }), now: NOW, redMasterCulpritCounts: counts,
    });
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows[0]).toMatchObject({ pr: { repo: 'ashlrai/lexicon', number: 42 } });
    expect(rows[0]).not.toHaveProperty('pr.followUpFixes');
  });
});
