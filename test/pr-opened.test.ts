/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldJobsLedgerPrOpened, foldOutsidePrOpenedJournal, syncPrOpenedTelemetry,
} from '../src/core/metrics/pr-opened.js';
import { metricsFile, readTelemetry } from '../src/core/metrics/telemetry.js';
import { outsidePrOutcomeJournalPath } from '../src/core/fleet/outside-pr-outcome-ledger.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const OPEN_TS = '2026-10-28T09:00:00-0400'; // 13:00Z
const OPEN_ISO = '2026-10-28T13:00:00.000Z';
const MERGED_AT = '2026-10-28T15:30:00.000Z';
const PR_URL = 'https://github.com/ashlrai/phantom/pull/42';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const claim = (job: string, lane = 'devin', ts = '2026-10-28T08:00:00-0400') =>
  line({ event: 'claim', job, repo: 'ashlrai/phantom', lane, tier: 'mid', ts });
const launch = (job: string, lane = 'devin', model = 'swe-2', ts = '2026-10-28T10:00:00-0400') =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane, model, tier: 'work', ts });
const publish = (job: string, url = PR_URL, ts = OPEN_TS, extra: Record<string, unknown> = {}) =>
  line({ event: 'publish', job, repo: 'ashlrai/phantom', url, ts, ...extra });
const outcome = (job: string, state: string, url = PR_URL, ts = '2026-10-28T15:31:00.000Z', extra: Record<string, unknown> = {}) =>
  line({ event: 'outcome', job, state, url, ts, ...extra });

const journalOutcome = (over: Record<string, unknown> = {}) => line({
  v: 1,
  kind: 'fleet.outside-pr-outcome.v1',
  at: '2026-10-28T16:00:00.000Z',
  repo: 'ashlrai/phantom',
  number: 77,
  title: 'Community fix',
  author: 'ext-contributor',
  agent: 'cursor',
  model: null,
  mergedAt: MERGED_AT,
  createdAt: '2026-10-27T10:00:00.000Z',
  reviews: null,
  ci: 'success',
  diff: null,
  reverted: 'no',
  ...over,
});
const journalClosed = (over: Record<string, unknown> = {}) => line({
  v: 1,
  kind: 'fleet.outside-pr-closed.v1',
  at: '2026-10-28T16:00:00.000Z',
  repo: 'ashlrai/phantom',
  number: 78,
  title: 'Closed unmerged',
  author: 'ext-contributor',
  agent: null,
  model: null,
  closedAt: '2026-10-28T14:00:00.000Z',
  createdAt: '2026-10-26T08:00:00.000Z',
  reviews: null,
  ci: null,
  diff: null,
  ...over,
});

let directory: string;
let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'pr-opened-')));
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

describe('foldJobsLedgerPrOpened', () => {
  it('emits a pr.opened candidate from claim, launch and a publish receipt', () => {
    const text = [claim('RQ-A'), launch('RQ-A'), publish('RQ-A')].join('\n');
    const { candidates, opened, ambiguous } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(opened).toBe(1);
    expect(ambiguous).toBe(0);
    expect(candidates).toEqual([{
      kind: 'pr.opened', sessionId: 'RQ-A', agent: 'devin', model: 'swe-2',
      ts: OPEN_ISO,
      pr: { repo: 'ashlrai/phantom', number: 42 },
    }]);
  });

  it('accepts PUBLISHED-phase and OPEN-state rows as open evidence', () => {
    const text = [
      claim('RQ-A'),
      line({ job: 'RQ-A', state: 'PUBLISHED', url: PR_URL, ts: '2026-10-28T11:00:00-0400' }),
      claim('RQ-B'),
      outcome('RQ-B', 'OPEN', 'https://github.com/ashlrai/phantom/pull/43', '2026-10-28T12:00:00-0400'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates.map((c) => [c.sessionId, c.pr.number, c.ts])).toEqual([
      ['RQ-A', 42, '2026-10-28T15:00:00.000Z'],
      ['RQ-B', 43, '2026-10-28T16:00:00.000Z'],
    ]);
  });

  it('never treats a resolved row as a fresh open claim', () => {
    const text = [
      claim('RQ-A'), publish('RQ-A'),
      claim('RQ-B'), outcome('RQ-B', 'MERGED', 'https://github.com/ashlrai/phantom/pull/43'),
      claim('RQ-C'), outcome('RQ-C', 'CLOSED', 'https://github.com/ashlrai/phantom/pull/44'),
      claim('RQ-D'), publish('RQ-D', 'https://github.com/ashlrai/phantom/pull/45', OPEN_TS, { state: 'MERGED' }),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrOpened(text, NOW_MS);
    // RQ-B/C resolved rows are merge/close evidence; RQ-D's publish-spelled
    // row under a MERGED phase is a resolution too — only RQ-A opened.
    expect(candidates.map((c) => c.sessionId)).toEqual(['RQ-A']);
  });

  it('withholds opens whose PR claim is contested by a second job', () => {
    const text = [
      claim('RQ-A'), publish('RQ-A'),
      claim('RQ-B'),
      line({ event: 'note', job: 'RQ-B', url: PR_URL, ts: '2026-10-28T12:00:00.000Z' }),
    ].join('\n');
    const { candidates, opened, ambiguous } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates).toEqual([]);
    expect(opened).toBe(1);
    expect(ambiguous).toBe(1);
  });

  it('withholds an open receipt that names more than one PR', () => {
    const text = [
      claim('RQ-A'),
      line({
        event: 'publish', job: 'RQ-A', ts: OPEN_TS,
        url: PR_URL, html_url: 'https://github.com/ashlrai/phantom/pull/99',
      }),
    ].join('\n');
    const { candidates, ambiguous } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates).toEqual([]);
    expect(ambiguous).toBe(1);
  });

  it('keeps the earliest open stamp when a job republishes', () => {
    const text = [
      claim('RQ-A'),
      publish('RQ-A', PR_URL, '2026-10-28T14:00:00.000Z'),
      publish('RQ-A', PR_URL, '2026-10-28T11:00:00.000Z'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.ts).toBe('2026-10-28T11:00:00.000Z');
  });

  it('ignores batch sessions, node-pool rows, undated and future-dated receipts', () => {
    const text = [
      claim('RQ-BATCH-1'), publish('RQ-BATCH-1', 'https://github.com/ashlrai/phantom/pull/50'),
      line({ schema: 'phm-node-runner.v1', job: 'node-1', url: 'https://github.com/ashlrai/phantom/pull/51', event: 'publish', ts: OPEN_TS }),
      claim('RQ-A'), publish('RQ-A', PR_URL, OPEN_TS, { launched: false }),
      claim('RQ-B'), line({ event: 'publish', job: 'RQ-B', url: 'https://github.com/ashlrai/phantom/pull/52' }),
      claim('RQ-C'), publish('RQ-C', 'https://github.com/ashlrai/phantom/pull/53', '2026-10-29T00:00:00.000Z'),
      claim('RQ-D'), publish('RQ-D', 'https://github.com/ashlrai/phantom/pull/54', '2026-10-28T19:00:00.000Z'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates.map((c) => c.sessionId)).toEqual(['RQ-D']);
    expect(candidates[0]!.pr.number).toBe(54);
  });

  it('reports unknown agent when lane evidence conflicts and omits model when lanes share none', () => {
    const text = [
      claim('RQ-A', 'devin'),
      line({ event: 'launch', job: 'RQ-A', lane: 'codex-cmp', ts: '2026-10-28T10:00:00-0400' }),
      publish('RQ-A'),
    ].join('\n');
    const { candidates } = foldJobsLedgerPrOpened(text, NOW_MS);
    expect(candidates[0]).toMatchObject({ agent: 'unknown' });
    expect(candidates[0]).not.toHaveProperty('model');
  });

});

describe('foldOutsidePrOpenedJournal', () => {
  it('emits a pr.opened candidate from a merged outcome createdAt', () => {
    const { candidates, opened, ignored, undated } = foldOutsidePrOpenedJournal(journalOutcome(), NOW_MS);
    expect(opened).toBe(1);
    expect(ignored).toBe(0);
    expect(undated).toBe(0);
    expect(candidates).toEqual([{
      kind: 'pr.opened',
      sessionId: 'outside-pr:ashlrai/phantom#77',
      agent: 'cursor',
      ts: '2026-10-27T10:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 77 },
    }]);
    expect(candidates[0]).not.toHaveProperty('model');
  });

  it('emits pr.opened for closed-unmerged PRs — they opened too', () => {
    const { candidates } = foldOutsidePrOpenedJournal(journalClosed(), NOW_MS);
    expect(candidates).toEqual([{
      kind: 'pr.opened',
      sessionId: 'outside-pr:ashlrai/phantom#78',
      agent: 'unknown',
      ts: '2026-10-26T08:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 78 },
    }]);
  });

  it('keeps the earliest createdAt across outcome and closure rows for one PR', () => {
    const text = [
      journalClosed({ number: 80, createdAt: '2026-10-20T00:00:00.000Z' }),
      journalOutcome({ number: 80, createdAt: '2026-10-19T00:00:00.000Z' }),
    ].join('\n');
    const { candidates, opened } = foldOutsidePrOpenedJournal(text, NOW_MS);
    expect(opened).toBe(1);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.ts).toBe('2026-10-19T00:00:00.000Z');
  });

  it('skips rows whose createdAt is missing, unparseable or future-dated', () => {
    const text = [
      journalOutcome({ number: 1, createdAt: null }),
      journalOutcome({ number: 2, createdAt: 'not a date' }),
      journalOutcome({ number: 3, createdAt: '2026-10-29T00:00:00.000Z' }), // beyond the 60s skew
      journalOutcome({ number: 4, createdAt: '2026-10-28T20:00:30.000Z' }), // inside the skew
      'garbage line',
      '{"v":1,"kind":"unknown.kind"}',
    ].join('\n');
    const { candidates, opened, ignored, undated } = foldOutsidePrOpenedJournal(text, NOW_MS);
    expect(opened).toBe(1);
    expect(ignored).toBe(2);
    expect(undated).toBe(3);
    expect(candidates.map((c) => c.pr.number)).toEqual([4]);
  });
});

describe('syncPrOpenedTelemetry', () => {
  it('appends fleet and outside pr.opened rows and dedups on replay', async () => {
    const first = await syncPrOpenedTelemetry({
      jobsText: [claim('RQ-A'), launch('RQ-A'), publish('RQ-A')].join('\n'),
      journalText: journalOutcome(),
      now: NOW,
    });
    expect(first.state).toBe('read');
    expect(first.jobsState).toBe('read');
    expect(first.journalState).toBe('read');
    expect(first.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind === 'pr.opened');
    expect(rows.map((e) => e.sessionId)).toEqual(['RQ-A', 'outside-pr:ashlrai/phantom#77']);
    expect(rows[0]).toMatchObject({
      agent: 'devin', model: 'swe-2', ts: OPEN_ISO,
      pr: { repo: 'ashlrai/phantom', number: 42 },
    });
    expect(rows[1]).toMatchObject({ agent: 'cursor', ts: '2026-10-27T10:00:00.000Z' });

    const second = await syncPrOpenedTelemetry({
      jobsText: [claim('RQ-A'), launch('RQ-A'), publish('RQ-A')].join('\n'),
      journalText: journalOutcome(),
      now: NOW,
    });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(2);
    expect(journalRows().filter((e) => e.kind === 'pr.opened')).toHaveLength(2);
  });

  it('still produces outside rows when the jobs ledger is missing', async () => {
    const runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(outsidePrOutcomeJournalPath(runsDir), journalOutcome() + '\n');
    const result = await syncPrOpenedTelemetry({ runsDir, now: NOW });
    expect(result.state).toBe('read');
    expect(result.jobsState).toBe('missing');
    expect(result.journalState).toBe('read');
    expect(result.recorded).toBe(1);
    expect(journalRows().filter((e) => e.kind === 'pr.opened')).toHaveLength(1);
  });

  it('reports both sources missing without writing', async () => {
    const result = await syncPrOpenedTelemetry({ runsDir: join(directory, 'empty-runs'), now: NOW });
    expect(result.state).toBe('missing');
    expect(result.jobsState).toBe('missing');
    expect(result.journalState).toBe('missing');
    expect(result.recorded).toBe(0);
    expect(existsSync(metricsFile())).toBe(false);
  });

  it('fails closed when the telemetry journal cannot be read for dedup', async () => {
    const file = metricsFile();
    writeFileSync(file, 'x'.repeat(64 * 1024 * 1024 + 1));
    const result = await syncPrOpenedTelemetry({
      jobsText: [claim('RQ-A'), publish('RQ-A')].join('\n'),
      journalText: journalOutcome(),
      now: NOW,
    });
    expect(result.state).toBe('telemetry-unreadable');
    expect(result.recorded).toBe(0);
  });
});
