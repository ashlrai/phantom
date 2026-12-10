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
  baseRefName: 'master',
  baseIsDefault: true,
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
  it('emits pr.opened and pr.merged candidates carrying the journaled evidence', () => {
    const { candidates, folded, ignored, undated, opened } = foldOutsidePrOutcomeJournal(outcome(), NOW_MS);
    expect(folded).toBe(1);
    expect(ignored).toBe(0);
    expect(undated).toBe(0);
    expect(opened).toBe(1);
    expect(candidates).toEqual([
      {
        kind: 'pr.opened',
        sessionId: 'outside-pr:ashlrai/phantom#42',
        agent: 'cursor',
        model: null,
        ts: '2026-10-27T10:00:00.000Z',
        pr: { repo: 'ashlrai/phantom', number: 42 },
      },
      {
        kind: 'pr.merged',
        sessionId: 'outside-pr:ashlrai/phantom#42',
        agent: 'cursor',
        model: null,
        ts: MERGED_AT,
        pr: {
          repo: 'ashlrai/phantom', number: 42, deployedToProduction: true,
          additions: 12, deletions: 3, files: 2,
        },
      },
    ]);
    expect(candidates[0]!.model).toBeNull();
    // The open cannot know merge-time facts: no diff fields, no deployment.
    expect(candidates[0]!.pr).not.toHaveProperty('deployedToProduction');
    expect(candidates[0]!.pr).not.toHaveProperty('additions');
  });

  it('stamps deployedToProduction only on a recorded default-base verdict', () => {
    const onDefault = foldOutsidePrOutcomeJournal(outcome(), NOW_MS);
    expect(onDefault.candidates.find((c) => c.kind === 'pr.merged')!.pr.deployedToProduction).toBe(true);

    // A merge into a recorded non-default base (a stacked PR), an
    // unrecorded verdict, a malformed verdict and a pre-fields row all
    // stay unstamped — missing deployment evidence earns no credit.
    for (const over of [
      { baseRefName: 'feature/parent', baseIsDefault: false },
      { baseRefName: 'master', baseIsDefault: null },
      { baseRefName: null, baseIsDefault: null },
      { baseIsDefault: 'yes' },
      { baseRefName: undefined, baseIsDefault: undefined },
    ] as const) {
      const { candidates } = foldOutsidePrOutcomeJournal(outcome(over), NOW_MS);
      const merged = candidates.find((c) => c.kind === 'pr.merged')!;
      expect(merged.pr).not.toHaveProperty('deployedToProduction');
    }
    // The pre-fields row — neither field present at all — parses the
    // same honest unknown.
    const preFields = foldOutsidePrOutcomeJournal(line({
      v: 1, kind: 'fleet.outside-pr-outcome.v1', at: RECORDED_AT,
      repo: 'ashlrai/phantom', number: 42, title: 't', author: null,
      agent: null, model: null, mergedAt: MERGED_AT, createdAt: null,
      reviews: null, diff: null, reverted: 'no',
    }), NOW_MS);
    expect(preFields.candidates.find((c) => c.kind === 'pr.merged')!.pr)
      .not.toHaveProperty('deployedToProduction');
  });

  it('reports unknown agent and omits diff fields the journal never recorded', () => {
    const text = outcome({ agent: null, diff: null, reviews: null, ci: null });
    const { candidates } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    const merged = candidates.find((c) => c.kind === 'pr.merged')!;
    expect(merged).toMatchObject({ agent: 'unknown' });
    expect(merged.pr).not.toHaveProperty('additions');
    expect(merged.pr).not.toHaveProperty('deletions');
    expect(merged.pr).not.toHaveProperty('files');
    expect(merged.pr).not.toHaveProperty('model');
  });

  it('canonicalises the repo the way every PR-identity consumer keys it', () => {
    const text = outcome({ repo: 'Ashlrai/Phantom' });
    const { candidates } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(candidates[0]!.pr.repo).toBe('ashlrai/phantom');
    expect(candidates[0]!.sessionId).toBe('outside-pr:ashlrai/phantom#42');
  });

  it('emits pr.reverted beside the merge only when the newest verdict is yes', () => {
    const yes = foldOutsidePrOutcomeJournal(outcome({ reverted: 'yes' }), NOW_MS);
    expect(yes.candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged', 'pr.reverted']);
    expect(yes.candidates[2]).toMatchObject({
      kind: 'pr.reverted', sessionId: 'outside-pr:ashlrai/phantom#42',
      agent: 'cursor', ts: RECORDED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, additions: 12, deletions: 3, files: 2 },
    });
    expect(yes.candidates[2]!.pr).not.toHaveProperty('deployedToProduction');

    for (const verdict of ['no', 'unknown'] as const) {
      const held = foldOutsidePrOutcomeJournal(outcome({ reverted: verdict }), NOW_MS);
      expect(held.candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged']);
    }
  });

  it('lets the newest journaled row per PR decide the verdict', () => {
    const flipped = [
      outcome({ reverted: 'no', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ reverted: 'yes', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const up = foldOutsidePrOutcomeJournal(flipped, NOW_MS);
    expect(up.candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged', 'pr.reverted']);
    expect(up.candidates[2]!.ts).toBe('2026-10-28T18:00:00.000Z');

    const down = [
      outcome({ reverted: 'yes', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ reverted: 'no', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const cleared = foldOutsidePrOutcomeJournal(down, NOW_MS);
    expect(cleared.candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged']);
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
    expect(candidates.map((c) => [c.kind, c.pr.number])).toEqual([['pr.opened', 3], ['pr.merged', 3]]);
  });

  it('ignores closed-without-merge and scan rows — no merge evidence, no row', () => {
    const text = [outcome(), closed(), scan(), closed({ number: 44 })].join('\n');
    const { candidates, folded } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(1);
    // Closed rows carry no merge evidence — and these closed fixtures
    // carry createdAt: null, so no pr.opened is minted for them either.
    expect(candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged']);
    expect(candidates[0]!.sessionId).toBe('outside-pr:ashlrai/phantom#42');
  });

  it('emits pr.opened for a closed-unmerged row whose createdAt bounds honestly', () => {
    const text = [
      closed({ createdAt: '2026-10-27T09:00:00.000Z' }),
      closed({ number: 44, createdAt: '2026-10-28T15:00:00.000Z' }), // after closedAt
      closed({ number: 45, createdAt: '2026-10-28T13:00:00.000Z', closedAt: 'not a date' }),
      closed({ number: 46, createdAt: null }),
    ].join('\n');
    const { candidates, opened, folded } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(0);
    expect(opened).toBe(1);
    expect(candidates).toEqual([{
      kind: 'pr.opened',
      sessionId: 'outside-pr:ashlrai/phantom#43',
      agent: 'unknown',
      model: null,
      ts: '2026-10-27T09:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 43 },
    }]);
  });

  it('stays silent on pr.opened when createdAt is absent, unparseable or after the merge', () => {
    const cases = [
      outcome({ number: 1, createdAt: null }),
      outcome({ number: 2, createdAt: 'not a date' }),
      outcome({ number: 3, createdAt: '2026-10-28T16:00:00.000Z' }), // after mergedAt
      outcome({ number: 4, createdAt: MERGED_AT }),                  // equal is honest
    ].join('\n');
    const { candidates, opened } = foldOutsidePrOutcomeJournal(cases, NOW_MS);
    expect(opened).toBe(1);
    expect(candidates.map((c) => [c.kind, c.pr.number])).toEqual([
      ['pr.merged', 1], ['pr.merged', 2], ['pr.merged', 3], ['pr.opened', 4], ['pr.merged', 4],
    ]);
    expect(candidates.find((c) => c.kind === 'pr.opened')!.ts).toBe(MERGED_AT);
  });

  it('stamps ciPassedFirstTry false only on a recorded check failure', () => {
    const failed = foldOutsidePrOutcomeJournal(outcome({ ci: 'failure', reverted: 'yes' }), NOW_MS);
    expect(failed.candidates.map((c) => c.kind)).toEqual(['pr.opened', 'pr.merged', 'pr.reverted']);
    // The open carries no CI evidence — the verdict stamps merge-time rows only.
    for (const c of failed.candidates.filter((c) => c.kind !== 'pr.opened')) {
      expect(c.pr.ciPassedFirstTry).toBe(false);
    }
    expect(failed.candidates[0]!.pr).not.toHaveProperty('ciPassedFirstTry');

    // 'success' cannot prove first-try — gh's rollup shows each check's
    // latest state, so a retried-then-green check reads identical. The
    // field stays absent for every non-failure verdict and missing ci.
    for (const ci of ['success', 'pending', 'none', null] as const) {
      const { candidates } = foldOutsidePrOutcomeJournal(outcome({ ci }), NOW_MS);
      const merged = candidates.find((c) => c.kind === 'pr.merged')!;
      expect(merged.pr).not.toHaveProperty('ciPassedFirstTry');
    }
    const missing = foldOutsidePrOutcomeJournal(line({
      v: 1, kind: 'fleet.outside-pr-outcome.v1', at: RECORDED_AT,
      repo: 'ashlrai/phantom', number: 42, title: 't', author: null,
      agent: null, model: null, mergedAt: MERGED_AT, createdAt: null,
      reviews: null, diff: null, reverted: 'no',
    }), NOW_MS);
    expect(missing.candidates[0]!.pr).not.toHaveProperty('ciPassedFirstTry');
  });

  it('lets the newest journaled row per PR decide the ci verdict', () => {
    const flipped = [
      outcome({ ci: 'failure', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ ci: 'success', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const { candidates } = foldOutsidePrOutcomeJournal(flipped, NOW_MS);
    expect(candidates).toHaveLength(2);
    const merged = candidates.find((c) => c.kind === 'pr.merged')!;
    expect(merged.pr).not.toHaveProperty('ciPassedFirstTry');

    const held = [
      outcome({ ci: 'success', at: '2026-10-28T16:00:00.000Z' }),
      outcome({ ci: 'failure', at: '2026-10-28T18:00:00.000Z' }),
    ].join('\n');
    const red = foldOutsidePrOutcomeJournal(held, NOW_MS);
    const redMerged = red.candidates.find((c) => c.kind === 'pr.merged')!;
    expect(redMerged.pr.ciPassedFirstTry).toBe(false);
  });

  it('stamps journaled area labels and userFacing only on positive surface evidence', () => {
    const web = foldOutsidePrOutcomeJournal(outcome({ areas: ['src/web-ui', 'src/core'] }), NOW_MS);
    const webMerged = web.candidates.find((c) => c.kind === 'pr.merged')!;
    expect(webMerged.pr.areas).toEqual(['src/web-ui', 'src/core']);
    expect(webMerged.pr.userFacing).toBe(true);
    // The open row carries no area evidence — labels are merge-time facts.
    expect(web.candidates.find((c) => c.kind === 'pr.opened')!.pr).not.toHaveProperty('areas');

    const internal = foldOutsidePrOutcomeJournal(outcome({ areas: ['src/core/router', 'contrib/mac'] }), NOW_MS);
    const internalMerged = internal.candidates.find((c) => c.kind === 'pr.merged')!;
    expect(internalMerged.pr.areas).toEqual(['src/core/router', 'contrib/mac']);
    expect(internalMerged.pr).not.toHaveProperty('userFacing');

    // An empty recorded set and absent/malformed evidence all stay unstamped.
    for (const areas of [[], null, 'src/core', ['bad label!'], [42]] as const) {
      const { candidates } = foldOutsidePrOutcomeJournal(outcome({ areas }), NOW_MS);
      const merged = candidates.find((c) => c.kind === 'pr.merged')!;
      expect(merged.pr).not.toHaveProperty('areas');
      expect(merged.pr).not.toHaveProperty('userFacing');
    }
  });

  it('drops receipts stamped ahead of the read bound', () => {
    const text = outcome({ at: '2026-10-28T21:00:00.000Z' });
    const { candidates, folded } = foldOutsidePrOutcomeJournal(text, NOW_MS);
    expect(folded).toBe(0);
    expect(candidates).toEqual([]);
  });
});

describe('syncOutsidePrLifecycleTelemetry', () => {
  it('appends pr.opened, pr.merged and pr.reverted rows and dedups on replay', async () => {
    const text = outcome({ reverted: 'yes' });
    const first = await syncOutsidePrLifecycleTelemetry({ journalText: text, now: NOW });
    expect(first.state).toBe('read');
    expect(first.opened).toBe(1);
    expect(first.recorded).toBe(3);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows.map((e) => e.kind)).toEqual(['pr.opened', 'pr.merged', 'pr.reverted']);
    expect(rows[0]).toMatchObject({
      sessionId: 'outside-pr:ashlrai/phantom#42', agent: 'cursor',
      ts: '2026-10-27T10:00:00.000Z',
      pr: { repo: 'ashlrai/phantom', number: 42 },
    });
    expect(rows[0]).not.toHaveProperty('pr.deployedToProduction');
    expect(rows[1]).toMatchObject({
      sessionId: 'outside-pr:ashlrai/phantom#42', agent: 'cursor',
      ts: MERGED_AT,
      pr: { repo: 'ashlrai/phantom', number: 42, deployedToProduction: true, additions: 12, deletions: 3, files: 2 },
    });
    expect(rows[1]).not.toHaveProperty('model');
    expect(rows[2]).toMatchObject({ kind: 'pr.reverted', ts: RECORDED_AT, pr: { repo: 'ashlrai/phantom', number: 42 } });
    expect(rows[2]).not.toHaveProperty('pr.deployedToProduction');

    const second = await syncOutsidePrLifecycleTelemetry({ journalText: text, now: NOW });
    expect(second.recorded).toBe(0);
    expect(second.skippedRecorded).toBe(3);
    expect(journalRows().filter((e) => e.kind.startsWith('pr.'))).toHaveLength(3);
  });

  it('stamps the journaled declared model label on telemetry rows', async () => {
    const result = await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ model: 'swe-2-max' }), now: NOW,
    });
    expect(result.state).toBe('read');
    expect(result.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows).toHaveLength(2);
    // The declared "Agent used:" model aside rides the same attribution
    // the journal recorded — author-declared evidence, never verified.
    for (const row of rows) {
      expect(row).toMatchObject({ agent: 'cursor', model: 'swe-2-max' });
    }
  });

  it('records ciPassedFirstTry false on rows whose journal ci verdict is failure', async () => {
    const result = await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ ci: 'failure' }), now: NOW,
    });
    expect(result.state).toBe('read');
    expect(result.recorded).toBe(2);
    const rows = journalRows().filter((e) => e.kind === 'pr.merged');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pr: { ciPassedFirstTry: false } });

    // A green rollup cannot prove first-try, so the field stays absent.
    await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ number: 77, ci: 'success' }), now: NOW,
    });
    const green = journalRows().filter((e) => e.kind === 'pr.merged' && e.pr.number === 77);
    expect(green).toHaveLength(1);
    expect(green[0]).toMatchObject({ pr: { repo: 'ashlrai/phantom', number: 77 } });
    expect(green[0]).not.toHaveProperty('pr.ciPassedFirstTry');
  });

  it('stamps areas and userFacing from journaled labels onto telemetry rows', async () => {
    const result = await syncOutsidePrLifecycleTelemetry({
      journalText: outcome({ areas: ['src/web-ui'], reverted: 'yes' }), now: NOW,
    });
    expect(result.state).toBe('read');
    expect(result.recorded).toBe(3);
    const rows = journalRows().filter((e) => e.kind.startsWith('pr.'));
    expect(rows).toHaveLength(3);
    // The open row carries no area evidence — labels are merge-time facts.
    expect(rows[0]).toMatchObject({ kind: 'pr.opened', pr: { repo: 'ashlrai/phantom', number: 42 } });
    expect(rows[0]).not.toHaveProperty('pr.areas');
    for (const row of rows.slice(1)) {
      expect(row).toMatchObject({ pr: { areas: ['src/web-ui'], userFacing: true } });
    }
  });

  it('reads the journal from the runs dir when no text is injected', async () => {
    const runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(outsidePrOutcomeJournalPath(runsDir), outcome() + '\n');
    const result = await syncOutsidePrLifecycleTelemetry({ runsDir, now: NOW });
    expect(result.state).toBe('read');
    expect(result.journalPath).toBe(outsidePrOutcomeJournalPath(runsDir));
    expect(result.opened).toBe(1);
    expect(result.recorded).toBe(2);
    expect(journalRows().filter((e) => e.kind === 'pr.merged')).toHaveLength(1);
    expect(journalRows().filter((e) => e.kind === 'pr.opened')).toHaveLength(1);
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
});
