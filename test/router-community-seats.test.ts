import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdFleetRouterWeights } from '../src/cli/fleet-router-weights.js';
import {
  COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS,
  COMMUNITY_SEATS_JOURNAL_MAX_BYTES,
  COMMUNITY_SEATS_MAX_AREA_CELLS,
  foldCommunityAreas,
  foldCommunitySeats,
  readOutsidePrCommunitySeats,
  type CommunitySeatOutcome,
} from '../src/core/router/community-seats.js';
import { wilsonInterval } from '../src/core/eval/router-eval.js';
import { readRouterOutcomes } from '../src/core/router/outcomes.js';
import { buildRouterWeightProposalReport } from '../src/core/router/weight-proposals.js';
import {
  OUTSIDE_PR_CLOSED_SCHEMA,
  OUTSIDE_PR_OUTCOME_JOURNAL_NAME,
  OUTSIDE_PR_OUTCOME_SCHEMA,
  OUTSIDE_PR_SCAN_SCHEMA,
  type OutsidePrClosedJournalRow,
  type OutsidePrOutcomeJournalRow,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';

// Community-seat outcome evidence: the outside-PR journal
// (metrics/outside-pr-outcomes.jsonl) folded into per-attributed-agent
// tallies on the advisory router-weight report. Outside PRs carry no
// lane/work_class, so the tallies are advisory context only — they never
// enter a (work_class, lane) proposal group. Fixtures are synthetic;
// HOME/ASHLR_HOME are temp dirs so every read stays hermetic.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.now();
const AT = new Date(NOW).toISOString();
const daysAgo = (days: number): string => new Date(NOW - days * DAY).toISOString();

let root: string;
let runs: string;
let logged: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'router-community-seats-'));
  runs = join(root, 'runs');
  mkdirSync(join(runs, 'metrics'), { recursive: true });
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const journalPath = (): string => join(runs, 'metrics', OUTSIDE_PR_OUTCOME_JOURNAL_NAME);
const writeJournal = (lines: (string | object)[]): void =>
  writeFileSync(journalPath(), lines.map(l => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n');
const ledgerPath = (): string => join(runs, 'metrics', 'jobs.jsonl');
const writeLedger = (rows: object[]): void =>
  writeFileSync(ledgerPath(), rows.map(r => JSON.stringify(r)).join('\n') + '\n');

/** A fleet.outside-pr-outcome.v1 row in the shape outside-outcome-sync.ts appends. */
const outcomeLine = (
  repo: string,
  number: number,
  verdict: 'yes' | 'no' | 'unknown',
  agent: string | null,
  mergedDaysAgo: number,
  over: Record<string, unknown> = {},
): object => ({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `outside fix ${number}`, author: 'ext-dev', agent, model: null,
  mergedAt: daysAgo(mergedDaysAgo), reverted: verdict, ...over,
});

/** A fleet.outside-pr-scan.v1 coverage receipt in the shape the sync appends. */
const scanLine = (over: Record<string, unknown> = {}): object => ({
  v: 1, kind: OUTSIDE_PR_SCAN_SCHEMA, at: AT,
  sourceState: 'healthy', windowDays: 30, since: daysAgo(30), revertLedger: 'read',
  repos: [{ repo: 'acme/widgets', state: 'healthy', listed: 5, hitLimit: false, prs: 5 }],
  ...over,
});

/** A fleet.outside-pr-closed.v1 row in the shape outside-outcome-sync.ts appends. */
const closedLine = (
  repo: string,
  number: number,
  agent: string | null,
  closedDaysAgo: number,
  over: Record<string, unknown> = {},
): object => ({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `outside close ${number}`, author: 'ext-dev', agent, model: null,
  closedAt: daysAgo(closedDaysAgo), ...over,
});

const row = (
  repo: string,
  number: number,
  verdict: 'yes' | 'no' | 'unknown',
  agent: string | null,
  mergedAt: string,
  over: Partial<OutsidePrOutcomeJournalRow> = {},
): OutsidePrOutcomeJournalRow => ({
  v: 1, kind: OUTSIDE_PR_OUTCOME_SCHEMA, at: AT,
  repo, number, title: `fix ${number}`, author: 'ext-dev', agent, model: null,
  mergedAt, createdAt: null, reviews: null, ci: null, diff: null, areas: null,
  baseRefName: null, baseIsDefault: null, reverted: verdict, ...over,
});

const closedRow = (
  repo: string,
  number: number,
  agent: string | null,
  closedAt: string,
  over: Partial<OutsidePrClosedJournalRow> = {},
): OutsidePrClosedJournalRow => ({
  v: 1, kind: OUTSIDE_PR_CLOSED_SCHEMA, at: AT,
  repo, number, title: `close ${number}`, author: 'ext-dev', agent, model: null,
  closedAt, createdAt: null, reviews: null, ci: null, diff: null, areas: null, ...over,
});

/** The evidence tallies every seat reports when its journaled rows carry no createdAt/reviews/ci/diff/model and no closures. */
const NO_EVIDENCE = {
  model_known: 0, closed: 0, closed_model_known: 0, closed_ttc_known: 0, closed_ttc_minutes_mean: null,
  closed_reviews_known: 0, closed_reviewed: 0, closed_unreviewed: 0,
  closed_approved: 0, closed_changes_requested: 0, closed_review_required: 0,
  closed_ci_known: 0, closed_ci_passed: 0, closed_ci_failed: 0, closed_ci_pending: 0, closed_ci_none: 0,
  closed_diff_known: 0, closed_diff_lines_mean: null, closed_diff_files_mean: null,
  ttm_known: 0, ttm_minutes_mean: null,
  reviews_known: 0, reviewed: 0, unreviewed: 0,
  approved: 0, changes_requested: 0, review_required: 0,
  ci_known: 0, ci_passed: 0, ci_failed: 0, ci_pending: 0, ci_none: 0,
  diff_known: 0, diff_lines_mean: null, diff_files_mean: null,
};

/**
 * Bulk seat assertions predate the derived `durability` field; strip it so
 * the exact-shape comparisons keep covering every recorded tally. The
 * dedicated durability test below owns that field's coverage.
 */
const seatCore = (seat: CommunitySeatOutcome): Omit<CommunitySeatOutcome, 'durability'> => {
  const copy = { ...seat } as Partial<CommunitySeatOutcome>;
  delete copy.durability;
  return copy as Omit<CommunitySeatOutcome, 'durability'>;
};

/** Expected merge durability for a seat with the given kept/reverted tallies. */
const seatDur = (kept: number, reverted: number): CommunitySeatOutcome['durability'] => {
  const resolved = kept + reverted;
  return { resolved, rate: resolved > 0 ? kept / resolved : null, ci95: wilsonInterval(kept, resolved) };
};

describe('foldCommunitySeats', () => {
  const opts = { nowMs: NOW, windowDays: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS };

  it('groups in-window merges per attributed agent with verdict tallies and repo counts', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'yes', 'devin', daysAgo(2)),
      row('acme/widgets', 2, 'no', 'devin', daysAgo(3)),
      row('acme/other', 3, 'yes', 'devin', daysAgo(4)),
      row('acme/widgets', 4, 'yes', 'cursor', daysAgo(5)),
      row('acme/widgets', 5, 'unknown', null, daysAgo(6)),
      row('acme/widgets', 6, 'no', null, daysAgo(7)),
    ], [], opts);
    expect(seats.map(seatCore)).toEqual([
      { agent: 'devin', model: null, repos: 2, prs: 3, reverted: 2, kept: 1, unknown: 0, ...NO_EVIDENCE },
      { agent: null, model: null, repos: 1, prs: 2, reverted: 0, kept: 1, unknown: 1, ...NO_EVIDENCE },
      { agent: 'cursor', model: null, repos: 1, prs: 1, reverted: 1, kept: 0, unknown: 0, ...NO_EVIDENCE },
    ]);
  });

  it('stamps the seat model only when every in-window submission declared the same label', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'yes', 'devin', daysAgo(2), { model: 'swe-2-max' }),
      row('acme/widgets', 2, 'no', 'devin', daysAgo(3), { model: 'swe-2-max' }),
      row('acme/widgets', 3, 'yes', 'cursor', daysAgo(4), { model: 'swe-2-max' }),
      row('acme/widgets', 4, 'no', 'cursor', daysAgo(5), { model: 'swe-1' }),
      // The unattributed bucket folds the same way: one declared label
      // across its rows still resolves to that label.
      row('acme/widgets', 5, 'no', null, daysAgo(6), { model: 'gpt-5' }),
      // gemini: one merge declares a label, the next records none — a
      // partly-declared seat is unknown, never the declared label read
      // as unanimous; model_known still counts the declared merge.
      row('acme/widgets', 6, 'no', 'gemini', daysAgo(7), { model: 'gemini-3' }),
      row('acme/widgets', 7, 'no', 'gemini', daysAgo(8)),
      // copilot: merges agree on a label but its counted closure recorded
      // none — the closure side of the unanimity rule applies too.
      row('acme/widgets', 8, 'no', 'copilot', daysAgo(9), { model: 'gpt-5-copilot' }),
    ], [
      // A closure's declared model counts toward the same seat fold.
      closedRow('acme/widgets', 9, 'devin', daysAgo(6), { model: 'swe-2-max' }),
      closedRow('acme/widgets', 10, 'copilot', daysAgo(10)),
    ], opts);
    expect(seats.map((s) => [s.agent, s.model, s.model_known, s.closed_model_known, s.prs, s.closed])).toEqual([
      ['devin', 'swe-2-max', 2, 1, 2, 1],
      ['copilot', null, 1, 0, 1, 1],
      ['cursor', null, 2, 0, 2, 0],
      ['gemini', null, 1, 0, 2, 0],
      [null, 'gpt-5', 1, 0, 1, 0],
    ]);
  });

  it('tallies journaled open→merge latency and review evidence with honest denominators', () => {
    const seats = foldCommunitySeats([
      // devin #1: opened 2h before merge, two reviewers, APPROVED.
      row('acme/widgets', 1, 'yes', 'devin', daysAgo(2), {
        createdAt: new Date(NOW - 2 * DAY - 120 * MIN).toISOString(),
        reviews: { decision: 'APPROVED', latest: 2 },
      }),
      // devin #2: opened 1h before merge, gh returned zero reviewers — a real unreviewed signal.
      row('acme/widgets', 2, 'no', 'devin', daysAgo(4), {
        createdAt: new Date(NOW - 4 * DAY - 60 * MIN).toISOString(),
        reviews: { decision: null, latest: 0 },
      }),
      // devin #3: pre-fields row — counts toward prs but neither evidence denominator.
      row('acme/widgets', 3, 'yes', 'devin', daysAgo(6)),
      // cursor #4: createdAt parses after mergedAt (corrupt) → no ttm; CHANGES_REQUESTED stands.
      row('acme/widgets', 4, 'yes', 'cursor', daysAgo(8), {
        createdAt: new Date(NOW - 8 * DAY + 60 * MIN).toISOString(),
        reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
      }),
    ], [], opts);
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, model_known: 0, repos: 1, prs: 3, reverted: 2, kept: 1, unknown: 0,
        ttm_known: 2, ttm_minutes_mean: 90,
        reviews_known: 2, reviewed: 1, unreviewed: 1,
        approved: 1, changes_requested: 0, review_required: 0,
        ci_known: 0, ci_passed: 0, ci_failed: 0, ci_pending: 0, ci_none: 0,
        diff_known: 0, diff_lines_mean: null, diff_files_mean: null,
        closed: 0, closed_ttc_known: 0, closed_ttc_minutes_mean: null,
        closed_reviews_known: 0, closed_reviewed: 0, closed_unreviewed: 0,
        closed_approved: 0, closed_changes_requested: 0, closed_review_required: 0,
        closed_ci_known: 0, closed_ci_passed: 0, closed_ci_failed: 0, closed_ci_pending: 0, closed_ci_none: 0,
        closed_diff_known: 0, closed_diff_lines_mean: null, closed_diff_files_mean: null,
        closed_model_known: 0,
      },
      {
        agent: 'cursor', model: null, model_known: 0, repos: 1, prs: 1, reverted: 1, kept: 0, unknown: 0,
        ttm_known: 0, ttm_minutes_mean: null,
        reviews_known: 1, reviewed: 1, unreviewed: 0,
        approved: 0, changes_requested: 1, review_required: 0,
        ci_known: 0, ci_passed: 0, ci_failed: 0, ci_pending: 0, ci_none: 0,
        diff_known: 0, diff_lines_mean: null, diff_files_mean: null,
        closed: 0, closed_ttc_known: 0, closed_ttc_minutes_mean: null,
        closed_reviews_known: 0, closed_reviewed: 0, closed_unreviewed: 0,
        closed_approved: 0, closed_changes_requested: 0, closed_review_required: 0,
        closed_ci_known: 0, closed_ci_passed: 0, closed_ci_failed: 0, closed_ci_pending: 0, closed_ci_none: 0,
        closed_diff_known: 0, closed_diff_lines_mean: null, closed_diff_files_mean: null,
        closed_model_known: 0,
      },
    ]);
  });

  it('tallies journaled CI verdicts per seat with an honest denominator', () => {
    const seats = foldCommunitySeats([
      // devin: one of each recorded verdict plus a null-ci pre-fields row.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { ci: 'success' }),
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(3), { ci: 'failure' }),
      row('acme/widgets', 3, 'no', 'devin', daysAgo(4), { ci: 'pending' }),
      row('acme/widgets', 4, 'no', 'devin', daysAgo(5), { ci: 'none' }),
      row('acme/widgets', 5, 'no', 'devin', daysAgo(6)),
      // cursor: only null-ci rows — the denominator stays empty, never a guessed zero.
      row('acme/widgets', 6, 'no', 'cursor', daysAgo(7)),
      row('acme/widgets', 7, 'no', 'cursor', daysAgo(8), { ci: null }),
    ], [], opts);
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 5, reverted: 1, kept: 4, unknown: 0,
        ...NO_EVIDENCE,
        ci_known: 4, ci_passed: 1, ci_failed: 1, ci_pending: 1, ci_none: 1,
      },
      {
        agent: 'cursor', model: null, repos: 1, prs: 2, reverted: 0, kept: 2, unknown: 0,
        ...NO_EVIDENCE,
      },
    ]);
  });

  it('tallies journaled diff size per seat with an honest denominator', () => {
    const seats = foldCommunitySeats([
      // devin: two recorded diffs (10+4 lines over 2 files; 30+6 lines over
      // 3 files → means 25 lines / 2.5 files) plus a pre-fields null row.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { diff: { additions: 10, deletions: 4, changedFiles: 2 } }),
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(3), { diff: { additions: 30, deletions: 6, changedFiles: 3 } }),
      row('acme/widgets', 3, 'no', 'devin', daysAgo(4)),
      // cursor: only null-diff rows — the denominator stays empty, never a guessed zero.
      row('acme/widgets', 4, 'no', 'cursor', daysAgo(5)),
      row('acme/widgets', 5, 'no', 'cursor', daysAgo(6), { diff: null }),
    ], [], opts);
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 3, reverted: 1, kept: 2, unknown: 0,
        ...NO_EVIDENCE,
        diff_known: 2, diff_lines_mean: 25, diff_files_mean: 2.5,
      },
      {
        agent: 'cursor', model: null, repos: 1, prs: 2, reverted: 0, kept: 2, unknown: 0,
        ...NO_EVIDENCE,
      },
    ]);
  });

  it('derives per-seat merge durability from kept/reverted with unknown excluded', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2)),
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(3)),
      row('acme/widgets', 3, 'no', 'devin', daysAgo(4)),
      row('acme/widgets', 4, 'unknown', 'devin', daysAgo(5)),
      row('acme/widgets', 5, 'unknown', 'cursor', daysAgo(6)),
    ], [], opts);
    // devin: kept=2, reverted=1, unknown=1 → resolved=3, rate=2/3.
    expect(seats.find(s => s.agent === 'devin')?.durability).toEqual(seatDur(2, 1));
    // cursor: every merge unknown → resolved=0, honest nulls rather than 0 or 1.
    expect(seats.find(s => s.agent === 'cursor')?.durability).toEqual({ resolved: 0, rate: null, ci95: null });
  });

  it('never counts a non-default-base merge as kept — its standing is unverifiable', () => {
    const seats = foldCommunitySeats([
      // #1 merged into a feature branch: recorded baseIsDefault false, so
      // the default-branch revert ledger cannot verify its standing — the
      // journaled 'no' tallies unknown, never kept, and leaves durability's
      // resolved denominator.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { baseRefName: 'feature/parent', baseIsDefault: false }),
      // #2 is the same non-default merge carrying a standing revert — the
      // positive default-branch match still counts reverted.
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(3), { baseRefName: 'feature/parent', baseIsDefault: false }),
      // #3 merged into the default branch: 'no' is verifiable kept evidence.
      row('acme/widgets', 3, 'no', 'devin', daysAgo(4), { baseRefName: 'master', baseIsDefault: true }),
      // #4's default-branch read failed (baseIsDefault null): absent
      // evidence never reclassifies the journaled verdict — 'no' stays kept.
      row('acme/widgets', 4, 'no', 'devin', daysAgo(5), { baseRefName: 'master', baseIsDefault: null }),
      // cursor's only merge is non-default: prs counts it, durability sees
      // no resolved merge and reports honest nulls.
      row('acme/other', 5, 'no', 'cursor', daysAgo(6), { baseRefName: 'release/1.2', baseIsDefault: false }),
    ], [], opts);
    expect(seats.find(s => s.agent === 'devin')).toMatchObject({
      prs: 4, reverted: 1, kept: 2, unknown: 1,
      durability: seatDur(2, 1),
    });
    expect(seats.find(s => s.agent === 'cursor')).toMatchObject({
      prs: 1, reverted: 0, kept: 0, unknown: 1,
      durability: { resolved: 0, rate: null, ci95: null },
    });
  });

  it('windows on mergedAt and never counts merges stamped past the future skew', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'yes', 'devin', daysAgo(COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS + 1)),
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(2)),
      row('acme/widgets', 3, 'yes', 'devin', new Date(NOW + 2 * 3_600_000).toISOString()),
      row('acme/widgets', 4, 'yes', 'devin', 'not a date'),
      row('acme/widgets', 5, 'yes', 'devin', new Date(NOW + 30_000).toISOString()),
    ], [], opts);
    // Only #2 (in window) and #5 (inside the one-minute skew) count.
    expect(seats.map(seatCore)).toEqual([
      { agent: 'devin', model: null, repos: 1, prs: 2, reverted: 2, kept: 0, unknown: 0, ...NO_EVIDENCE },
    ]);
  });

  it('honors a wider evidence window', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'yes', 'devin', daysAgo(45)),
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(2)),
    ], [], { nowMs: NOW, windowDays: 60 });
    expect(seats[0]).toMatchObject({ agent: 'devin', prs: 2, reverted: 2 });
  });

  it('tallies in-window closures per agent, including seats with no merges', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2)),
    ], [
      closedRow('acme/widgets', 7, 'devin', daysAgo(3)),
      closedRow('acme/other', 8, 'devin', daysAgo(4)),
      closedRow('acme/widgets', 9, 'cursor', daysAgo(5)),
      closedRow('acme/widgets', 10, null, daysAgo(6)),
    ], opts);
    // devin: 1 merge + 2 closures = 3 submissions; cursor and the
    // unattributed bucket exist on closures alone — the seats a
    // merges-only fold could never show. The 1-submission tie sorts the
    // null bucket before 'cursor' (empty agent key compares first).
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 2, prs: 1, reverted: 0, kept: 1, unknown: 0,
        ...NO_EVIDENCE, closed: 2,
      },
      {
        agent: null, model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 1,
      },
      {
        agent: 'cursor', model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 1,
      },
    ]);
  });

  it('never counts a closure superseded by a same-key in-window merge', () => {
    const seats = foldCommunitySeats([
      // acme/widgets#1 closed unmerged 10d ago then reopened and merged 2d
      // ago — the merge is the later truth, the closure is stale evidence.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2)),
      // acme/widgets#2 merged 40d ago — outside the window, so it cannot
      // supersede the in-window closure journaled for the same PR.
      row('acme/widgets', 2, 'no', 'devin', daysAgo(40)),
      // acme/widgets#3 merged 20d ago but its closure stamp is 4d ago —
      // the merge does NOT postdate the close, so the ordering is not a
      // provable supersede and the closure still counts.
      row('acme/widgets', 3, 'no', 'devin', daysAgo(20)),
    ], [
      closedRow('acme/widgets', 1, 'devin', daysAgo(10)),
      closedRow('acme/widgets', 2, 'devin', daysAgo(3)),
      closedRow('acme/widgets', 3, 'devin', daysAgo(4)),
    ], opts);
    // #1's closure is superseded by its later merge; #2's merge is
    // out-of-window and #3's merge predates its close, so both closures
    // count. In-window merges: #1 and #3 → prs=2.
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 2, reverted: 0, kept: 2, unknown: 0,
        ...NO_EVIDENCE, closed: 2,
      },
    ]);
  });

  it('keeps a closure when the same-key merge is out of window or unparseable', () => {
    const seats = foldCommunitySeats([
      row('acme/widgets', 2, 'no', 'devin', daysAgo(40)),
      row('acme/widgets', 4, 'no', 'devin', 'not a date'),
    ], [
      closedRow('acme/widgets', 2, 'devin', daysAgo(3)),
      closedRow('acme/widgets', 4, 'devin', daysAgo(5)),
    ], opts);
    // Neither merge is in-window provable evidence: #2 merged before the
    // window opened, #4's stamp does not parse — both closures count.
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 2,
      },
    ]);
  });

  it('windows closures on closedAt and tallies open→close latency honestly', () => {
    const seats = foldCommunitySeats([], [
      // In window, opened 2h before close → ttc counts.
      closedRow('acme/widgets', 1, 'devin', daysAgo(2), {
        createdAt: new Date(NOW - 2 * DAY - 120 * MIN).toISOString(),
      }),
      // In window, opened 1h before close → ttc counts; mean 90m.
      closedRow('acme/widgets', 2, 'devin', daysAgo(4), {
        createdAt: new Date(NOW - 4 * DAY - 60 * MIN).toISOString(),
      }),
      // createdAt parses after closedAt (corrupt) → closed counts, ttc does not.
      closedRow('acme/widgets', 3, 'devin', daysAgo(6), {
        createdAt: new Date(NOW - 6 * DAY + 60 * MIN).toISOString(),
      }),
      // No createdAt → closed counts, ttc does not.
      closedRow('acme/widgets', 4, 'devin', daysAgo(8)),
      // Outside the window / unparseable / future-skewed stamps never count.
      closedRow('acme/widgets', 5, 'devin', daysAgo(COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS + 1)),
      closedRow('acme/widgets', 6, 'devin', 'not a date'),
      closedRow('acme/widgets', 7, 'devin', new Date(NOW + 2 * 3_600_000).toISOString()),
      // Inside the one-minute skew bound it still counts.
      closedRow('acme/widgets', 8, 'devin', new Date(NOW + 30_000).toISOString()),
    ], opts);
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 5, closed_ttc_known: 2, closed_ttc_minutes_mean: 90,
      },
    ]);
  });

  it('tallies journaled review, CI and diff evidence on counted closures per seat', () => {
    const seats = foldCommunitySeats([
      // devin #4's same-key in-window merge supersedes its closure below.
      row('acme/widgets', 4, 'no', 'devin', daysAgo(1)),
    ], [
      // devin #1: two reviewers, CHANGES_REQUESTED stands; CI failed; 40+10 lines over 4 files.
      closedRow('acme/widgets', 1, 'devin', daysAgo(2), {
        reviews: { decision: 'CHANGES_REQUESTED', latest: 2 },
        ci: 'failure',
        diff: { additions: 40, deletions: 10, changedFiles: 4 },
      }),
      // devin #2: gh returned zero reviewers — a real unreviewed signal; CI none; 20+0 lines over 2 files.
      closedRow('acme/widgets', 2, 'devin', daysAgo(4), {
        reviews: { decision: null, latest: 0 },
        ci: 'none',
        diff: { additions: 20, deletions: 0, changedFiles: 2 },
      }),
      // devin #3: pre-fields row — counts toward closed but no evidence denominator.
      closedRow('acme/widgets', 3, 'devin', daysAgo(6)),
      // devin #4: superseded by the same-key in-window merge above — its
      // journaled evidence is stale and must not reach the seat.
      closedRow('acme/widgets', 4, 'devin', daysAgo(3), {
        reviews: { decision: 'APPROVED', latest: 1 },
        ci: 'success',
        diff: { additions: 999, deletions: 999, changedFiles: 99 },
      }),
      // cursor: only null-field closures — every closure denominator stays empty.
      closedRow('acme/widgets', 5, 'cursor', daysAgo(5)),
      closedRow('acme/widgets', 6, 'cursor', daysAgo(7), { ci: null }),
    ], opts);
    expect(seats.map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, repos: 1, prs: 1, reverted: 0, kept: 1, unknown: 0,
        ...NO_EVIDENCE,
        // #4's closure is superseded by its later merge: closed=3 (#1,#2,#3),
        // and only the counted closures' evidence tallies.
        closed: 3,
        closed_reviews_known: 2, closed_reviewed: 1, closed_unreviewed: 1,
        closed_approved: 0, closed_changes_requested: 1, closed_review_required: 0,
        closed_ci_known: 2, closed_ci_passed: 0, closed_ci_failed: 1, closed_ci_pending: 0, closed_ci_none: 1,
        closed_diff_known: 2, closed_diff_lines_mean: 35, closed_diff_files_mean: 3,
      },
      {
        agent: 'cursor', model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 2,
      },
    ]);
  });
});

describe('foldCommunityAreas', () => {
  const opts = { nowMs: NOW, windowDays: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS };

  it('groups in-window submissions per recorded area label across every seat', () => {
    const tally = foldCommunityAreas([
      // devin #1: kept merge touching two areas — counts once per label.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { areas: ['src/core', 'docs'] }),
      // devin #2: reverted merge on src/core only.
      row('acme/widgets', 2, 'yes', 'devin', daysAgo(3), { areas: ['src/core'] }),
      // cursor #3: unknown-verdict merge on docs.
      row('acme/other', 3, 'unknown', 'cursor', daysAgo(4), { areas: ['docs'] }),
      // Unattributed #4: kept merge, duplicate label dedupes to one count.
      row('acme/widgets', 4, 'no', null, daysAgo(5), { areas: ['src/core', 'src/core'] }),
    ], [
      // devin #7: closure touching src/core — the merge side never sees it.
      closedRow('acme/widgets', 7, 'devin', daysAgo(6), { areas: ['src/core'] }),
    ], opts);
    expect(tally.unknown).toBe(0);
    expect(tally.empty).toBe(0);
    expect(tally.cells).toEqual([
      // src/core: 3 merges (1 kept devin#1? no — #1 kept? verdict 'no' = kept) ...
      { area: 'src/core', agents: 2, prs: 3, kept: 2, reverted: 1, unknown: 0, closed: 1 },
      { area: 'docs', agents: 2, prs: 2, kept: 1, reverted: 0, unknown: 1, closed: 0 },
    ]);
  });

  it('applies the same non-default-base rule — a feature-branch merge tallies unknown, never kept', () => {
    const tally = foldCommunityAreas([
      // #1 'no' on a recorded non-default base → unknown; #2 'no' on the
      // default branch → kept; #3 'yes' non-default → reverted stands.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { areas: ['src/core'], baseRefName: 'feature/parent', baseIsDefault: false }),
      row('acme/widgets', 2, 'no', 'devin', daysAgo(3), { areas: ['src/core'], baseRefName: 'master', baseIsDefault: true }),
      row('acme/other', 3, 'yes', 'cursor', daysAgo(4), { areas: ['docs'], baseRefName: 'release/1.2', baseIsDefault: false }),
    ], [], opts);
    expect(tally.cells).toEqual([
      { area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 0, unknown: 1, closed: 0 },
      { area: 'docs', agents: 1, prs: 1, kept: 0, reverted: 1, unknown: 0, closed: 0 },
    ]);
  });

  it('splits null areas into unknown and the recorded empty list into empty', () => {
    const tally = foldCommunityAreas([
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2)),                    // areas null → unknown
      row('acme/widgets', 2, 'no', 'devin', daysAgo(3), { areas: null }),    // explicit null → unknown
      row('acme/widgets', 3, 'no', 'devin', daysAgo(4), { areas: [] }),      // recorded no surface → empty
      row('acme/widgets', 4, 'no', 'devin', daysAgo(5), { areas: ['docs'] }),
    ], [
      closedRow('acme/widgets', 9, 'cursor', daysAgo(6)),                    // closure, no areas → unknown
      closedRow('acme/widgets', 10, 'cursor', daysAgo(7), { areas: [] }),    // closure, recorded empty → empty
    ], opts);
    expect(tally.cells).toEqual([
      { area: 'docs', agents: 1, prs: 1, kept: 1, reverted: 0, unknown: 0, closed: 0 },
    ]);
    expect(tally.unknown).toBe(3);
    expect(tally.empty).toBe(2);
  });

  it('windows on the same event stamps and never counts a superseded closure', () => {
    const tally = foldCommunityAreas([
      // #1 merged in-window 2d ago — its older closure is superseded.
      row('acme/widgets', 1, 'no', 'devin', daysAgo(2), { areas: ['src/core'] }),
      // #2 merged outside the window — its closure still counts.
      row('acme/widgets', 2, 'no', 'devin', daysAgo(40), { areas: ['docs'] }),
    ], [
      closedRow('acme/widgets', 1, 'devin', daysAgo(10), { areas: ['src/core'] }),
      closedRow('acme/widgets', 2, 'devin', daysAgo(3), { areas: ['docs'] }),
      closedRow('acme/widgets', 3, 'devin', daysAgo(COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS + 1), { areas: ['docs'] }),
    ], opts);
    expect(tally.cells).toEqual([
      // docs: #2's out-of-window merge never enters; only the in-window
      // closure counts → closed=1 (#3's closure is outside the window).
      { area: 'docs', agents: 1, prs: 0, kept: 0, reverted: 0, unknown: 0, closed: 1 },
      { area: 'src/core', agents: 1, prs: 1, kept: 1, reverted: 0, unknown: 0, closed: 0 },
    ]);
  });

  it('caps cells at COMMUNITY_SEATS_MAX_AREA_CELLS with the largest kept', () => {
    const rows = Array.from({ length: COMMUNITY_SEATS_MAX_AREA_CELLS + 4 }, (_, i) =>
      row('acme/widgets', i + 1, 'no', 'devin', daysAgo(2), { areas: [`area-${String(i).padStart(2, '0')}`] }));
    // Give the last label a second submission so it outranks nothing —
    // every cell has prs=1 except the duplicated one with prs=2.
    rows.push(row('acme/widgets', 999, 'yes', 'devin', daysAgo(3), { areas: [`area-${String(COMMUNITY_SEATS_MAX_AREA_CELLS + 3).padStart(2, '0')}`] }));
    const tally = foldCommunityAreas(rows, [], opts);
    expect(tally.cells).toHaveLength(COMMUNITY_SEATS_MAX_AREA_CELLS);
    expect(tally.cells[0]).toMatchObject({ prs: 2, reverted: 1 });
  });
});

describe('readOutsidePrCommunitySeats', () => {
  it('reports a missing journal as state missing with no seats', async () => {
    const read = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(read).toMatchObject({
      state: 'missing', truncated: false, ignored_rows: null,
      window_days: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS, seats: [],
      areas: { cells: [], unknown: null, empty: null }, coverage: null,
    });
    expect(read.path).toBe(journalPath());
    expect(Date.parse(read.since)).toBe(NOW - COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS * DAY);
  });

  it('folds journaled outcome rows into per-agent seats and carries scan coverage', async () => {
    writeJournal([
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2, { areas: ['src/core', 'docs'] }),
      outcomeLine('acme/widgets', 12, 'no', 'devin', 4, { areas: ['src/core'] }),
      outcomeLine('acme/other', 13, 'yes', 'cursor', 6, { areas: [] }),
      outcomeLine('acme/widgets', 14, 'unknown', null, 8),
      'not json at all',
      scanLine({
        sourceState: 'degraded', revertLedger: 'unreadable',
        repos: [
          { repo: 'acme/widgets', state: 'degraded', listed: 9, hitLimit: true, prs: 0 },
          { repo: 'acme/other', state: 'healthy', listed: 3, hitLimit: false, prs: 3 },
        ],
      }),
    ]);
    const read = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(read.state).toBe('read');
    expect(read.truncated).toBe(false);
    expect(read.ignored_rows).toBe(1);
    expect(read.seats.map(seatCore)).toEqual([
      { agent: 'devin', model: null, repos: 1, prs: 2, reverted: 1, kept: 1, unknown: 0, ...NO_EVIDENCE },
      { agent: null, model: null, repos: 1, prs: 1, reverted: 0, kept: 0, unknown: 1, ...NO_EVIDENCE },
      { agent: 'cursor', model: null, repos: 1, prs: 1, reverted: 1, kept: 0, unknown: 0, ...NO_EVIDENCE },
    ]);
    // The same cohort folds per area: #11 touches src/core+docs, #12
    // src/core, #13 recorded no directory surface, #14 carried no area
    // evidence at all.
    expect(read.areas).toEqual({
      cells: [
        { area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 1, unknown: 0, closed: 0 },
        { area: 'docs', agents: 1, prs: 1, kept: 0, reverted: 1, unknown: 0, closed: 0 },
      ],
      unknown: 1,
      empty: 1,
    });
    expect(read.coverage).toEqual({
      scan_at: AT, source_state: 'degraded', revert_ledger: 'unreadable', degraded_repos: ['acme/widgets'],
    });
  });

  it('reports null coverage when no scan row parsed', async () => {
    writeJournal([outcomeLine('acme/widgets', 11, 'yes', 'devin', 2)]);
    const read = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(read.state).toBe('read');
    expect(read.coverage).toBeNull();
  });

  it('folds journaled closure rows into the same seats, superseded closures excluded', async () => {
    writeJournal([
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2, { areas: ['src/core'] }),
      // #12 closed unmerged 3d ago, then reopened and merged 1d ago — the
      // same-key in-window merge supersedes the closure.
      outcomeLine('acme/widgets', 12, 'no', 'devin', 1, { areas: ['docs'] }),
      closedLine('acme/widgets', 12, 'devin', 3, { areas: ['docs'] }),
      closedLine('acme/widgets', 13, 'cursor', 5, {
        createdAt: new Date(NOW - 5 * DAY - 90 * MIN).toISOString(),
        areas: ['docs'],
      }),
      closedLine('acme/widgets', 14, 'devin', 40, { areas: ['docs'] }),
      scanLine(),
    ]);
    const read = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(read.state).toBe('read');
    expect(read.seats.map(seatCore)).toEqual([
      // devin: merges #11 + #12 (prs=2), closures: #12 superseded, #14
      // outside the window → closed=0.
      { agent: 'devin', model: null, repos: 1, prs: 2, reverted: 1, kept: 1, unknown: 0, ...NO_EVIDENCE },
      // cursor exists on its closure alone, with open→close latency.
      {
        agent: 'cursor', model: null, repos: 1, prs: 0, reverted: 0, kept: 0, unknown: 0,
        ...NO_EVIDENCE, closed: 1, closed_ttc_known: 1, closed_ttc_minutes_mean: 90,
      },
    ]);
    // The area fold applies the same supersede rule: #12's closure never
    // reaches docs — its in-window merge postdates the close. docs sees
    // only cursor's closure; src/core sees devin's merge.
    expect(read.areas.cells).toEqual([
      { area: 'docs', agents: 2, prs: 1, kept: 1, reverted: 0, unknown: 0, closed: 1 },
      { area: 'src/core', agents: 1, prs: 1, kept: 0, reverted: 1, unknown: 0, closed: 0 },
    ]);
    expect(read.areas.unknown).toBe(0);
    expect(read.areas.empty).toBe(0);
  });

  it('selects verdicts and coverage from receipts visible at report time', async () => {
    const later = new Date(NOW + 1);
    writeJournal([
      outcomeLine('acme/widgets', 11, 'no', 'devin', 2),
      scanLine(),
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2, { at: later.toISOString() }),
      scanLine({ at: later.toISOString(), sourceState: 'degraded' }),
      outcomeLine('acme/widgets', 11, 'unknown', 'devin', 2, { at: 'invalid' }),
      scanLine({ at: 'invalid' }),
    ]);
    const before = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(before.seats).toMatchObject([{ prs: 1, kept: 1, reverted: 0 }]);
    expect(before.coverage?.source_state).toBe('healthy');
    expect(before.coverage?.scan_at).toBe(AT);
    expect(before.ignored_rows).toBe(2);

    const after = await readOutsidePrCommunitySeats({ runsDir: runs, now: later });
    expect(after.seats).toMatchObject([{ prs: 1, kept: 0, reverted: 1 }]);
    expect(after.coverage?.source_state).toBe('degraded');
    expect(after.coverage?.scan_at).toBe(later.toISOString());
  });

  it('marks a cut tail truncated while still folding the retained rows', async () => {
    // A padding line larger than the tail bound pushes the window into it;
    // the valid rows written after it stay inside the retained bytes.
    writeJournal([
      'x'.repeat(COMMUNITY_SEATS_JOURNAL_MAX_BYTES + 1024),
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2),
      outcomeLine('acme/widgets', 12, 'no', 'devin', 4),
      scanLine(),
    ]);
    const read = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    expect(read.state).toBe('read');
    expect(read.truncated).toBe(true);
    expect(read.seats.map(seatCore)).toEqual([
      { agent: 'devin', model: null, repos: 1, prs: 2, reverted: 1, kept: 1, unknown: 0, ...NO_EVIDENCE },
    ]);
  });

  it('rejects a non-absolute runsDir', async () => {
    await expect(readOutsidePrCommunitySeats({ runsDir: 'relative/dir' })).rejects.toThrow(RangeError);
  });
});

describe('router weight proposal report', () => {
  const asOf = '2026-02-01T00:00:00.000Z';

  it('carries community-seat state and tallies when supplied', async () => {
    writeLedger([{ job: 'j1', lane: 'alpha', phase: 'MERGED' }]);
    writeJournal([
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2),
      outcomeLine('acme/widgets', 12, 'no', 'devin', 4),
      scanLine(),
    ]);
    const read = await readRouterOutcomes({ runsDir: runs });
    const seats = await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) });
    const report = buildRouterWeightProposalReport(read, asOf, { communitySeats: seats });
    expect(report.community_seats_state).toBe('read');
    expect(report.community_seats_truncated).toBe(false);
    expect(report.community_seats_ignored).toBe(0);
    expect(report.community_seats_window_days).toBe(COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS);
    expect((report.community_seats ?? []).map(seatCore)).toEqual([
      { agent: 'devin', model: null, repos: 1, prs: 2, reverted: 1, kept: 1, unknown: 0, ...NO_EVIDENCE },
    ]);
    // The area tally rides the same read: journal rows without an `areas`
    // field count as unknown evidence, never as a guessed label.
    expect(report.community_seats_areas).toEqual({ cells: [], unknown: 2, empty: 0 });
    expect(report.community_seats_coverage).toMatchObject({ source_state: 'healthy', revert_ledger: 'read' });
  });

  it('reports unreported when no community-seat read is supplied, and null tallies on degraded states', async () => {
    writeLedger([{ job: 'j1', lane: 'alpha', phase: 'MERGED' }]);
    const read = await readRouterOutcomes({ runsDir: runs });
    const bare = buildRouterWeightProposalReport(read, asOf);
    expect(bare).toMatchObject({
      community_seats_state: 'unreported', community_seats: null,
      community_seats_coverage: null, community_seats_truncated: false,
      community_seats_ignored: null, community_seats_window_days: null,
    });
    const missing = buildRouterWeightProposalReport(read, asOf, {
      communitySeats: await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) }),
    });
    expect(missing).toMatchObject({ community_seats_state: 'missing', community_seats: null, community_seats_areas: null });
  });

  it('still reports community seats when the jobs ledger itself is unavailable', async () => {
    writeJournal([outcomeLine('acme/widgets', 11, 'yes', 'devin', 2), scanLine()]);
    const read = await readRouterOutcomes({ runsDir: join(root, 'empty-runs') });
    expect(read.state).not.toBe('read');
    const report = buildRouterWeightProposalReport(read, asOf, {
      communitySeats: await readOutsidePrCommunitySeats({ runsDir: runs, now: new Date(NOW) }),
    });
    expect(report.status).toBe('unavailable');
    expect(report.community_seats_state).toBe('read');
    expect(report.community_seats).toHaveLength(1);
  });
});

describe('phm fleet router-weights', () => {
  it('joins community-seat tallies into the JSON report and renders them in text', async () => {
    writeLedger([{ job: 'j1', lane: 'alpha', work_class: 'code', phase: 'MERGED' }]);
    writeJournal([
      // devin #11 carries recorded open/review/CI/diff evidence; #12 and
      // the unattributed #13 are pre-fields rows — honest unknown
      // denominators.
      outcomeLine('acme/widgets', 11, 'yes', 'devin', 2, {
        createdAt: new Date(NOW - 2 * DAY - 90 * MIN).toISOString(),
        reviews: { decision: 'APPROVED', latest: 1 },
        ci: 'success',
        diff: { additions: 40, deletions: 10, changedFiles: 4 },
        areas: ['src/core', 'docs'],
      }),
      outcomeLine('acme/widgets', 12, 'no', 'devin', 4, { areas: ['src/core'] }),
      outcomeLine('acme/widgets', 13, 'unknown', null, 6),
      // devin #15 closed unmerged 3d ago after 45 open minutes on a
      // failed check rollup with a standing changes-requested review —
      // the closure evidence a merges-only fold could never show.
      closedLine('acme/widgets', 15, 'devin', 3, {
        createdAt: new Date(NOW - 3 * DAY - 45 * MIN).toISOString(),
        reviews: { decision: 'CHANGES_REQUESTED', latest: 1 },
        ci: 'failure',
        diff: { additions: 30, deletions: 10, changedFiles: 3 },
        areas: ['src/core'],
      }),
      scanLine(),
    ]);
    logged = [];
    const code = await cmdFleetRouterWeights(['--runs-dir', runs, '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(logged.join('\n'));
    expect(report.community_seats_state).toBe('read');
    // #11 touches src/core+docs, #12 src/core, #13 carried no area
    // evidence, #15's closure touches src/core — src/core sees two
    // merges plus one closure, all devin-attributed.
    expect(report.community_seats_areas).toEqual({
      cells: [
        { area: 'src/core', agents: 1, prs: 2, kept: 1, reverted: 1, unknown: 0, closed: 1 },
        { area: 'docs', agents: 1, prs: 1, kept: 0, reverted: 1, unknown: 0, closed: 0 },
      ],
      unknown: 1,
      empty: 0,
    });
    expect((report.community_seats ?? []).map(seatCore)).toEqual([
      {
        agent: 'devin', model: null, model_known: 0, repos: 1, prs: 2, reverted: 1, kept: 1, unknown: 0,
        closed: 1, closed_ttc_known: 1, closed_ttc_minutes_mean: 45,
        closed_reviews_known: 1, closed_reviewed: 1, closed_unreviewed: 0,
        closed_approved: 0, closed_changes_requested: 1, closed_review_required: 0,
        closed_ci_known: 1, closed_ci_passed: 0, closed_ci_failed: 1, closed_ci_pending: 0, closed_ci_none: 0,
        closed_diff_known: 1, closed_diff_lines_mean: 40, closed_diff_files_mean: 3,
        closed_model_known: 0,
        ttm_known: 1, ttm_minutes_mean: 90,
        reviews_known: 1, reviewed: 1, unreviewed: 0,
        approved: 1, changes_requested: 0, review_required: 0,
        ci_known: 1, ci_passed: 1, ci_failed: 0, ci_pending: 0, ci_none: 0,
        diff_known: 1, diff_lines_mean: 50, diff_files_mean: 4,
      },
      { agent: null, model: null, repos: 1, prs: 1, reverted: 0, kept: 0, unknown: 1, ...NO_EVIDENCE },
    ]);

    logged = [];
    const textCode = await cmdFleetRouterWeights(['--runs-dir', runs]);
    expect(textCode).toBe(0);
    const out = logged.join('\n');
    expect(out).toContain('community_seats=read');
    expect(out).toContain('community seats (outside-pr-outcomes.jsonl');
    expect(out).toContain(`community-seat coverage: newest outside-PR scan ${AT}`);
    expect(out).toContain('devin: prs=2 reverted=1 kept=1 unknown=0 durability=50.0% over 2 resolved closed=1 cttc=45m mean over 1 closures creviews=1 reviewed/0 unreviewed/0 approved/1 changes-requested/0 review-required over 1 closures cci=0 green/1 red/0 pending/0 no-checks over 1 closures cdiff=40 lines/3 files mean over 1 closures repos=1 ttm=90m mean over 1 merges reviews=1 reviewed/0 unreviewed/1 approved/0 changes-requested/0 review-required over 1 merges ci=1 green/0 red/0 pending/0 no-checks over 1 merges diff=50 lines/4 files mean over 1 merges');
    expect(out).toContain('unattributed: prs=1 reverted=0 kept=0 unknown=1 durability=unknown closed=0 repos=1 ttm=unknown reviews=unknown ci=unknown diff=unknown');
    expect(out).toContain('model/<label> is the seat\'s single declared model aside');
    expect(out).toContain('community areas (journaled file-path labels');
    expect(out).toContain('src/core: prs=2 kept=1 reverted=1 unknown=0 closed=1 agents=1');
    expect(out).toContain('docs: prs=1 kept=0 reverted=1 unknown=0 closed=0 agents=1');
    expect(out).toContain('area coverage: 1 submission(s) carried no area evidence, 0 recorded no directory surface');
  });

  it('reports a missing community journal as coverage, never as zero seats', async () => {
    writeLedger([{ job: 'j1', lane: 'alpha', phase: 'MERGED' }]);
    logged = [];
    const code = await cmdFleetRouterWeights(['--runs-dir', runs]);
    expect(code).toBe(0);
    const out = logged.join('\n');
    expect(out).toContain('community_seats=missing');
    expect(out).toContain('community-seat coverage: outside-pr-outcomes.jsonl missing');
    expect(out).not.toContain('no outside merges or closures journaled inside the window');
  });
});
