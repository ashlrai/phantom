/** Inert fixtures only. No provider calls, native profiles or credentials. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  OutsidePrClosureV1,
  OutsidePrClosuresV1,
  OutsidePrOutcomeV1,
  OutsidePrOutcomesV1,
} from '../src/core/fleet/outside-pr-outcomes.js';
import {
  OUTSIDE_PR_CLOSED_SCHEMA,
  OUTSIDE_PR_OUTCOME_JOURNAL_NAME,
  OUTSIDE_PR_OUTCOME_SCHEMA,
  OUTSIDE_PR_SCAN_SCHEMA,
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';
import { syncOutsidePrOutcomes } from '../src/core/fleet/outside-outcome-sync.js';

const NOW = new Date('2026-11-20T12:00:00.000Z');
const AT = NOW.toISOString();

const pr = (number: number, reverted: OutsidePrOutcomeV1['reverted'], over: Partial<OutsidePrOutcomeV1> = {}): OutsidePrOutcomeV1 => ({
  repo: 'acme/widgets', number, title: `outside fix ${number}`,
  author: 'ext-dev', head: 'fix/x', baseRefName: null, baseIsDefault: null,
  mergedAt: '2026-11-15T00:00:00.000Z',
  createdAt: null, reviews: null, ci: null, diff: null, areas: null, agent: null, model: null, reverted, ...over,
});

const outcomes = (prs: OutsidePrOutcomeV1[], over: Partial<OutsidePrOutcomesV1> = {}): OutsidePrOutcomesV1 => ({
  v: 1, generatedAt: AT, sourceState: 'healthy', windowDays: 30,
  since: '2026-10-21T12:00:00.000Z', revertLedger: 'read',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: prs.length, hitLimit: false, defaultBranch: null, prs }],
  authors: [], agents: [], ...over,
});

const JOURNAL = join('metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME);
const readJournal = (runsDir: string): Record<string, unknown>[] =>
  readFileSync(join(runsDir, JOURNAL), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

const closedPr = (number: number, over: Partial<OutsidePrClosureV1> = {}): OutsidePrClosureV1 => ({
  repo: 'acme/widgets', number, title: `outside fix ${number}`,
  author: 'ext-dev', head: 'fix/x', closedAt: '2026-11-15T00:00:00.000Z',
  createdAt: null, reviews: null, ci: null, diff: null, areas: null, agent: null, model: null, ...over,
});

const closures = (prs: OutsidePrClosureV1[], over: Partial<OutsidePrClosuresV1> = {}): OutsidePrClosuresV1 => ({
  v: 1, generatedAt: AT, sourceState: 'healthy', windowDays: 30,
  since: '2026-10-21T12:00:00.000Z',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: prs.length, hitLimit: false, prs }],
  ...over,
});

describe('syncOutsidePrOutcomes', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'outside-outcome-sync-')));
    runsDir = join(directory, 'runs');
    mkdirSync(runsDir, { recursive: true });
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('journals outcome rows plus one scan receipt on the first pass, then only the receipt', async () => {
    const list = async () => outcomes([pr(7, 'yes'), pr(8, 'no'), pr(9, 'unknown')]);
    const first = await syncOutsidePrOutcomes({ runsDir, list, now: () => NOW });
    expect(first).toMatchObject({
      state: 'missing', sourceState: 'healthy', appended: 3, scanAppended: true, seen: 3, truncated: false,
    });
    expect(first.journalPath).toBe(outsidePrOutcomeJournalPath(runsDir));

    const rows = readJournal(runsDir);
    expect(rows).toHaveLength(4);
    const outcomeRows = rows.filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA);
    const scanRows = rows.filter((r) => r['kind'] === OUTSIDE_PR_SCAN_SCHEMA);
    expect(outcomeRows).toHaveLength(3);
    expect(scanRows).toHaveLength(1);
    expect(outcomeRows.map((r) => r['number'])).toEqual([7, 8, 9]);
    for (const row of outcomeRows) {
      expect(row).toMatchObject({
        v: 1, at: AT, repo: 'acme/widgets', agent: null, model: null,
        mergedAt: '2026-11-15T00:00:00.000Z', createdAt: null, reviews: null, diff: null,
      });
    }
    expect(outcomeRows.find((r) => r['number'] === 7)).toMatchObject({ reverted: 'yes', author: 'ext-dev' });
    // Convention/declared agent and its declared model ride the row;
    // unattributed stays null, and a row with no declared model stays null.
    const attributed = await syncOutsidePrOutcomes({
      runsDir: join(directory, 'runs-attributed'), now: () => NOW,
      list: async () => outcomes([pr(30, 'yes', { agent: 'devin', model: 'swe-2-max' }), pr(31, 'no')]),
    });
    expect(attributed.appended).toBe(2);
    const attributedRows = readJournal(join(directory, 'runs-attributed'))
      .filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA);
    expect(attributedRows.find((r) => r['number'] === 30)).toMatchObject({ agent: 'devin', model: 'swe-2-max' });
    expect(attributedRows.find((r) => r['number'] === 31)).toMatchObject({ agent: null, model: null });
    expect(scanRows[0]).toMatchObject({
      v: 1, at: AT, sourceState: 'healthy', windowDays: 30, revertLedger: 'read',
      repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 3, hitLimit: false, prs: 3 }],
    });

    const second = await syncOutsidePrOutcomes({ runsDir, list, now: () => NOW });
    expect(second).toMatchObject({ state: 'read', appended: 0, scanAppended: true, seen: 3 });
    expect(readJournal(runsDir)).toHaveLength(5);
  });

  it('appends a new outcome row only when a PR is new or its recorded evidence changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no'), pr(8, 'yes')]),
    });
    expect(first.appended).toBe(2);

    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'yes'), pr(8, 'yes'), pr(9, 'no')]),
    });
    // #7 flipped no->yes and #9 is new; #8 is unchanged.
    expect(second.appended).toBe(2);
    const rows = readJournal(runsDir);
    const sevens = rows.filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(sevens.map((r) => r['reverted'])).toEqual(['no', 'yes']);
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.verdicts.get('acme/widgets#7')).toBe('yes');
    expect(parsed.verdicts.get('acme/widgets#9')).toBe('no');
    expect(parsed.outcomes).toHaveLength(3);
  });

  it('re-journals a PR when its verdict is unchanged but open/review evidence changed', async () => {
    const evidence = { createdAt: '2026-11-14T00:00:00.000Z', reviews: { decision: 'APPROVED' as const, latest: 1 } };
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', evidence)]),
    });
    expect(first.appended).toBe(1);

    // A review lands after merge: same verdict, new review evidence → one new row.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', {
        createdAt: evidence.createdAt,
        reviews: { decision: 'CHANGES_REQUESTED', latest: 2 },
      })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      reverted: 'no', createdAt: '2026-11-14T00:00:00.000Z',
      reviews: { decision: 'CHANGES_REQUESTED', latest: 2 },
    });

    // Identical evidence goes quiet; losing the fields entirely is also a change.
    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', {
        createdAt: evidence.createdAt,
        reviews: { decision: 'CHANGES_REQUESTED', latest: 2 },
      })]),
    });
    expect(third.appended).toBe(0);
    const fourth = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
    });
    expect(fourth.appended).toBe(1);
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, createdAt: null, reviews: null });
  });

  it('re-journals a PR when its CI verdict arrives or changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
    });
    expect(first.appended).toBe(1);

    // The bounded per-PR rollup read lands after the first journal: same
    // revert verdict, new ci evidence → one new row, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { ci: 'failure' })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ reverted: 'no', ci: 'failure' });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, reverted: 'no', ci: 'failure' });

    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { ci: 'failure' })]),
    });
    expect(third.appended).toBe(0);
  });

  it('re-journals a PR when its recorded agent attribution changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
    });
    expect(first.appended).toBe(1);

    // The declared "Agent used:" fill lands on a later pass: same revert
    // verdict, new agent evidence → one new row, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { agent: 'devin' })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ reverted: 'no', agent: 'devin' });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, reverted: 'no', agent: 'devin' });

    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { agent: 'devin' })]),
    });
    expect(third.appended).toBe(0);
  });

  it('re-journals a PR when its declared model label arrives or changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { agent: 'devin' })]),
    });
    expect(first.appended).toBe(1);

    // The declared "Agent used:" model aside lands on a later pass: same
    // verdict and agent, new model evidence → one new row, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { agent: 'devin', model: 'swe-2-max' })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ reverted: 'no', agent: 'devin', model: 'swe-2-max' });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, agent: 'devin', model: 'swe-2-max' });

    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { agent: 'devin', model: 'swe-2-max' })]),
    });
    expect(third.appended).toBe(0);
  });

  it('re-journals a PR when its recorded diff size arrives or changes', async () => {
    const diff = { additions: 40, deletions: 10, changedFiles: 4 };
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
    });
    expect(first.appended).toBe(1);

    // The merged-list read starts carrying the diff triple: same revert
    // verdict, new diff evidence → one new row, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { diff })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ reverted: 'no', diff });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, reverted: 'no', diff });

    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { diff })]),
    });
    expect(third.appended).toBe(0);
  });

  it('re-journals a PR when its recorded area labels arrive or change', async () => {
    const areas = ['src/core', 'src/cli'];
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
    });
    expect(first.appended).toBe(1);

    // The bounded files read lands after the first journal: same revert
    // verdict, new area evidence → one new row carrying the labels, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { areas })]),
    });
    expect(second.appended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ reverted: 'no', areas });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, reverted: 'no', areas });

    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { areas })]),
    });
    expect(third.appended).toBe(0);
  });

  it('re-journals a PR when its recorded base branch or default verdict changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { baseRefName: 'master', baseIsDefault: true })]),
    });
    expect(first.appended).toBe(1);
    const firstRow = readJournal(runsDir).find((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA);
    expect(firstRow).toMatchObject({ baseRefName: 'master', baseIsDefault: true });

    // The merge's recorded target changes (a stacked base, then the
    // default-branch read recovering): same revert verdict, new base
    // evidence → one new row each, then quiet.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { baseRefName: 'release/1.2', baseIsDefault: false })]),
    });
    expect(second.appended).toBe(1);
    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no', { baseRefName: 'release/1.2', baseIsDefault: false })]),
    });
    expect(third.appended).toBe(0);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_OUTCOME_SCHEMA && r['number'] === 7);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ baseRefName: 'release/1.2', baseIsDefault: false });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.outcomes.at(-1)).toMatchObject({ number: 7, baseRefName: 'release/1.2', baseIsDefault: false });
  });

  it('re-journals a closure when its recorded area labels arrive', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40)]),
    });
    expect(first.closuresAppended).toBe(1);

    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40, { areas: ['docs'] })]),
    });
    expect(second.closuresAppended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA && r['number'] === 40);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ areas: ['docs'] });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.closures.at(-1)).toMatchObject({ number: 40, areas: ['docs'] });
  });

  it('writes nothing when gh is absent — no tool, no evidence', async () => {
    const out = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([], { sourceState: 'missing', repos: [], authors: [] }),
    });
    expect(out).toMatchObject({ state: 'missing', sourceState: 'missing', appended: 0, scanAppended: false, seen: 0 });
    expect(existsSync(join(runsDir, JOURNAL))).toBe(false);
  });

  it('skips the pass entirely when the journal is not a readable file', async () => {
    const journalDir = join(runsDir, 'metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME);
    mkdirSync(journalDir, { recursive: true });
    let calls = 0;
    const out = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => { calls += 1; return outcomes([pr(7, 'yes')]); },
    });
    expect(out).toMatchObject({ state: 'not-file', appended: 0, scanAppended: false });
    // The journal gates before the expensive gh read: list never ran.
    expect(calls).toBe(0);
  });

  it('honours an explicit journalPath outside the runs dir', async () => {
    const journalPath = join(directory, 'elsewhere', 'journal.jsonl');
    const out = await syncOutsidePrOutcomes({
      journalPath, now: () => NOW, list: async () => outcomes([pr(7, 'yes')]),
    });
    expect(out.journalPath).toBe(journalPath);
    expect(out.appended).toBe(1);
    expect(readFileSync(journalPath, 'utf8')).toContain(OUTSIDE_PR_OUTCOME_SCHEMA);
    expect(existsSync(join(runsDir, JOURNAL))).toBe(false);
  });

  it('journals closed-without-merge rows beside the merged rows, then goes quiet', async () => {
    const list = async () => outcomes([pr(7, 'no')]);
    const listClosures = async () => closures([closedPr(40), closedPr(41, { agent: 'devin', ci: 'failure' })]);
    const first = await syncOutsidePrOutcomes({ runsDir, list, listClosures, now: () => NOW });
    expect(first).toMatchObject({ appended: 1, closuresAppended: 2, scanAppended: true, seen: 3 });

    const rows = readJournal(runsDir);
    const closedRows = rows.filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA);
    expect(closedRows).toHaveLength(2);
    expect(closedRows.map((r) => r['number'])).toEqual([40, 41]);
    expect(closedRows[0]).toMatchObject({
      v: 1, at: AT, repo: 'acme/widgets', author: 'ext-dev', agent: null, model: null,
      closedAt: '2026-11-15T00:00:00.000Z',
    });
    // A closed row carries no merge-only fields at all.
    expect(closedRows[0]).not.toHaveProperty('mergedAt');
    expect(closedRows[0]).not.toHaveProperty('reverted');
    expect(closedRows[1]).toMatchObject({ agent: 'devin', ci: 'failure' });

    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.closures.map((r) => r.number)).toEqual([40, 41]);
    expect(parsed.closures[0]).toMatchObject({ closedAt: '2026-11-15T00:00:00.000Z', reviews: null });

    const second = await syncOutsidePrOutcomes({ runsDir, list, listClosures, now: () => NOW });
    expect(second).toMatchObject({ appended: 0, closuresAppended: 0, scanAppended: true, seen: 3 });
    expect(readJournal(runsDir)).toHaveLength(5); // 1 outcome + 2 closed + 2 scan receipts
  });

  it('re-journals a closure when its recorded evidence changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40)]),
    });
    expect(first.closuresAppended).toBe(1);

    // A late review read lands: same close, new review evidence → one new row.
    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40, { reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } })]),
    });
    expect(second.closuresAppended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA && r['number'] === 40);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ closedAt: '2026-11-15T00:00:00.000Z', reviews: { decision: 'CHANGES_REQUESTED', latest: 1 } });

    // Reopened and closed again at a later stamp — closedAt is evidence, so one more row.
    const third = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40, {
        closedAt: '2026-11-18T00:00:00.000Z',
        reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
      })]),
    });
    expect(third.closuresAppended).toBe(1);
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.closures).toHaveLength(1);
    expect(parsed.closures[0]).toMatchObject({ number: 40, closedAt: '2026-11-18T00:00:00.000Z' });
  });

  it('re-journals a closure when its recorded agent attribution changes', async () => {
    const first = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40)]),
    });
    expect(first.closuresAppended).toBe(1);

    const second = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([]),
      listClosures: async () => closures([closedPr(40, { agent: 'claude' })]),
    });
    expect(second.closuresAppended).toBe(1);
    const rows = readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA && r['number'] === 40);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ agent: 'claude' });
    const parsed = parseOutsidePrOutcomeJournal(readFileSync(join(runsDir, JOURNAL), 'utf8'));
    expect(parsed.closures.at(-1)).toMatchObject({ number: 40, agent: 'claude' });
  });

  it('keeps merged evidence when the closures read throws or reports missing', async () => {
    const out = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'yes')]),
      listClosures: async () => { throw new Error('gh exploded'); },
    });
    expect(out).toMatchObject({ appended: 1, closuresAppended: 0, scanAppended: true, seen: 1 });
    expect(readJournal(runsDir).filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA)).toHaveLength(0);

    const missing = await syncOutsidePrOutcomes({
      runsDir: join(directory, 'runs-missing-closures'), now: () => NOW,
      list: async () => outcomes([pr(8, 'no')]),
      listClosures: async () => closures([], { sourceState: 'missing', repos: [] }),
    });
    expect(missing).toMatchObject({ appended: 1, closuresAppended: 0, scanAppended: true });
    expect(readJournal(join(directory, 'runs-missing-closures')).filter((r) => r['kind'] === OUTSIDE_PR_CLOSED_SCHEMA)).toHaveLength(0);
  });

  it('counts seen as the union of merged and closed PR keys', async () => {
    // #7 merged and #40 closed are distinct PRs → seen 2; a lifecycle
    // sharing one key across both kinds still counts once.
    const out = await syncOutsidePrOutcomes({
      runsDir, now: () => NOW,
      list: async () => outcomes([pr(7, 'no')]),
      listClosures: async () => closures([closedPr(40), closedPr(7)]),
    });
    expect(out).toMatchObject({ appended: 1, closuresAppended: 2, seen: 2 });
  });
});

describe('parseOutsidePrOutcomeJournal', () => {
  const outcome = (number: number, verdict: string, at = AT): string => JSON.stringify({
    v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at, repo: 'acme/widgets', number,
    title: 't', author: 'ext-dev', agent: null, model: null,
    mergedAt: '2026-11-15T00:00:00.000Z', reverted: verdict,
  });
  const scan = (): string => JSON.stringify({
    v: 1, kind: OUTSIDE_PR_SCAN_SCHEMA, at: AT, sourceState: 'degraded', windowDays: 30,
    since: '2026-10-21T00:00:00.000Z', revertLedger: 'unreadable',
    repos: [{ repo: 'acme/widgets', state: 'degraded', listed: 9, hitLimit: true, prs: 0 }],
  });

  it('keeps the newest verdict per PR, the last scan row, and counts ignored lines', () => {
    const parsed = parseOutsidePrOutcomeJournal([
      outcome(7, 'no', '2026-11-19T00:00:00.000Z'),
      outcome(7, 'yes', '2026-11-20T00:00:00.000Z'),
      outcome(8, 'unknown'),
      scan(),
      'not json at all',
      '{"v":1,"kind":"other.kind","at":"x"}',
      '{"v":2,"kind":"' + OUTSIDE_PR_OUTCOME_SCHEMA + '"}',
      '',
    ].join('\n'));
    expect(parsed.verdicts.get('acme/widgets#7')).toBe('yes');
    expect(parsed.verdicts.get('acme/widgets#8')).toBe('unknown');
    expect(parsed.outcomes.map((r) => r.number)).toEqual([7, 8]);
    expect(parsed.outcomes[0]).toMatchObject({ reverted: 'yes', at: '2026-11-20T00:00:00.000Z' });
    expect(parsed.scan).toMatchObject({ sourceState: 'degraded', revertLedger: 'unreadable' });
    expect(parsed.scan?.repos[0]).toMatchObject({ state: 'degraded', hitLimit: true });
    expect(parsed.ignored).toBe(3);
  });

  it('keeps well-formed agent/model labels, nulls malformed ones', () => {
    const row = (number: number, agent: unknown, model: unknown = null): string => JSON.stringify({
      v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number,
      title: 't', author: 'ext-dev', agent, model,
      mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes',
    });
    const parsed = parseOutsidePrOutcomeJournal([
      row(41, 'devin'), row(42, 'Cursor-X'), row(43, 'has space'), row(44, 7),
      row(45, null, 'gpt-5'), row(46, 'devin', 'SWE 2'), row(47, 'devin', 42),
    ].join('\n'));
    expect(parsed.outcomes).toHaveLength(7);
    expect(parsed.outcomes.map((r) => r.agent)).toEqual(['devin', null, null, null, null, 'devin', 'devin']);
    // A declared model label parses under the same bounded slug rule;
    // spaces and non-strings stay the honest null.
    expect(parsed.outcomes.map((r) => r.model)).toEqual([null, null, null, null, 'gpt-5', null, null]);
    // Rows written before the evidence fields existed read them as null, never as zero.
    expect(parsed.outcomes.every((r) => r.createdAt === null && r.reviews === null)).toBe(true);
  });

  it('parses journaled createdAt and review evidence tolerantly', () => {
    const row = (number: number, extra: Record<string, unknown>): string => JSON.stringify({
      v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number,
      title: 't', author: 'ext-dev', agent: null, model: null,
      mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes', ...extra,
    });
    const parsed = parseOutsidePrOutcomeJournal([
      row(51, { createdAt: '2026-11-14T00:00:00.000Z', reviews: { decision: 'APPROVED', latest: 2 } }),
      row(52, { createdAt: 'not a date', reviews: { decision: null, latest: 0 } }),
      row(53, { createdAt: 42, reviews: { decision: 'CHANGES_REQUESTED' } }),
      row(54, { reviews: { decision: 'MAYBE', latest: -1 } }),
      row(55, { reviews: 'not an object' }),
    ].join('\n'));
    expect(parsed.outcomes).toHaveLength(5);
    expect(parsed.outcomes[0]).toMatchObject({
      createdAt: '2026-11-14T00:00:00.000Z', reviews: { decision: 'APPROVED', latest: 2 },
    });
    // createdAt keeps the recorded string like mergedAt does — folds
    // Date.parse it and treat unparseable stamps as no evidence; a
    // non-string value nulls. A reviews object missing `latest` drops
    // the whole evidence.
    expect(parsed.outcomes[1]).toMatchObject({ createdAt: 'not a date', reviews: { decision: null, latest: 0 } });
    expect(parsed.outcomes[2]).toMatchObject({ createdAt: null, reviews: null });
    // Out-of-vocabulary decision and negative latest both reject honestly.
    expect(parsed.outcomes[3]).toMatchObject({ reviews: null });
    expect(parsed.outcomes[4]).toMatchObject({ reviews: null });
  });

  it('parses journaled CI verdicts tolerantly', () => {
    const row = (number: number, ci: unknown): string => JSON.stringify({
      v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number,
      title: 't', author: 'ext-dev', agent: null, model: null,
      mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes', ci,
    });
    const parsed = parseOutsidePrOutcomeJournal([
      row(61, 'success'), row(62, 'failure'), row(63, 'pending'), row(64, 'none'),
      row(65, 'bogus'), row(66, 42),
      // A pre-fields row carries no ci key at all — honest null, never a guessed verdict.
      JSON.stringify({
        v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number: 67,
        title: 't', author: 'ext-dev', agent: null, model: null,
        mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes',
      }),
    ].join('\n'));
    expect(parsed.outcomes.map((r) => r.ci)).toEqual([
      'success', 'failure', 'pending', 'none', null, null, null,
    ]);
  });

  it('parses journaled diff-size triples tolerantly', () => {
    const row = (number: number, diff: unknown): string => JSON.stringify({
      v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number,
      title: 't', author: 'ext-dev', agent: null, model: null,
      mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes', diff,
    });
    const parsed = parseOutsidePrOutcomeJournal([
      row(71, { additions: 40, deletions: 10, changedFiles: 4 }),
      row(72, { additions: 0, deletions: 0, changedFiles: 0 }),
      // A partial triple, a negative count, a float and a non-record all
      // read null — never a guessed zero.
      row(73, { additions: 40, deletions: 10 }),
      row(74, { additions: -1, deletions: 10, changedFiles: 4 }),
      row(75, { additions: 1.5, deletions: 10, changedFiles: 4 }),
      row(76, 'not an object'),
      // A pre-fields row carries no diff key at all — honest null.
      JSON.stringify({
        v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT, repo: 'acme/widgets', number: 77,
        title: 't', author: 'ext-dev', agent: null, model: null,
        mergedAt: '2026-11-15T00:00:00.000Z', reverted: 'yes',
      }),
    ].join('\n'));
    expect(parsed.outcomes.map((r) => r.diff)).toEqual([
      { additions: 40, deletions: 10, changedFiles: 4 },
      { additions: 0, deletions: 0, changedFiles: 0 },
      null, null, null, null, null,
    ]);
  });

  it('parses closed-without-merge rows: newest per key, tolerant fields, no verdict', () => {
    const closed = (number: number, closedAt: string, extra: Record<string, unknown> = {}): string => JSON.stringify({
      v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT, repo: 'acme/widgets', number,
      title: 't', author: 'ext-dev', agent: 'devin', model: null,
      closedAt, createdAt: '2026-11-14T00:00:00.000Z',
      reviews: { decision: 'CHANGES_REQUESTED', latest: 1 }, ci: 'failure',
      diff: { additions: 10, deletions: 2, changedFiles: 1 }, ...extra,
    });
    const parsed = parseOutsidePrOutcomeJournal([
      closed(40, '2026-11-15T00:00:00.000Z'),
      closed(40, '2026-11-18T00:00:00.000Z'), // re-closed later — last line wins
      closed(41, '2026-11-16T00:00:00.000Z', { agent: 'has space', reviews: 'bogus', ci: 'bogus', diff: { additions: 1 } }),
      // A row carrying merge-only fields still parses — foreign members are ignored.
      closed(42, '2026-11-17T00:00:00.000Z', { mergedAt: '2026-11-17T00:00:00.000Z', reverted: 'yes' }),
    ].join('\n'));
    expect(parsed.closures).toHaveLength(3);
    expect(parsed.closures[0]).toMatchObject({ number: 40, closedAt: '2026-11-18T00:00:00.000Z' });
    expect(parsed.closures[1]).toMatchObject({
      number: 41, agent: null, reviews: null, ci: null, diff: null,
    });
    // The parsed row carries no reverted member — a closed row is never a verdict.
    expect(parsed.closures[2]).not.toHaveProperty('reverted');
    expect(parsed.closures[2]).not.toHaveProperty('mergedAt');
  });

  it('returns an empty parse for an empty journal', () => {
    const parsed = parseOutsidePrOutcomeJournal('');
    expect(parsed.verdicts.size).toBe(0);
    expect(parsed.outcomes).toEqual([]);
    expect(parsed.closures).toEqual([]);
    expect(parsed.scan).toBeNull();
    expect(parsed.ignored).toBe(0);
  });
});
