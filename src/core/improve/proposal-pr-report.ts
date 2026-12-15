/**
 * proposal-pr-report.ts — the outcome surface for the opened-PR journal.
 *
 * loop.ts's proposal-prs.jsonl records every draft PR `phm improve
 * propose --open-pr` opened (proposalId → repo/number/url/title/kind,
 * latest row wins) and the propose skip-check asks GitHub for each
 * recorded PR's live state before opening another — but nothing else
 * ever read the journal back. An operator could not answer "which of
 * the proposals this loop already opened merged, which closed
 * unmerged, which are still waiting" without re-deriving it by hand,
 * and no fold could say whether a proposal KIND (declined-handoffs,
 * team-feedback, metrics-quality, …) produces PRs that land or die —
 * the draft-PR loop's only outcome signal stayed invisible.
 *
 * This module folds the journal into `improve.proposal-prs.v1`: one row
 * per proposalId (its latest recorded PR) with the PR's current state
 * resolved live through the same proposalPrState helper the skip-check
 * uses, plus per-state and per-kind tallies. It is read-only: it never
 * writes the journal, never opens a PR and never mutates ledger state.
 *
 * Honesty rules, same as every sibling fold:
 *  - Unknown stays unknown. A PR whose state cannot be verified reports
 *    'unknown' — gh missing, slow or answering anything unexpected —
 *    never a guessed 'open' or 'closed'. Rows beyond the resolution
 *    bound report 'unresolved', a distinct state that is never counted
 *    as open/merged/closed.
 *  - Bounded resolution. Each state costs one `gh pr view` call, so at
 *    most PROPOSAL_PR_RESOLVE_LIMIT newest rows resolve per report
 *    (operator-overridable up to PROPOSAL_PR_RESOLVE_LIMIT_MAX); the
 *    rest stay 'unresolved' rather than stalling the report on a
 *    journal that could hold thousands of rows.
 *  - The journal read fails closed. A missing file reports journal
 *    'missing' (a fresh install has opened no proposal PRs — a normal
 *    state, not a finding); a non-file, unopenable or stat-failing
 *    path reports 'unreadable'; only a verifiably readable file
 *    reports 'read', and even then malformed lines contribute nothing
 *    (readProposalPrs' own contract).
 *  - No fabricated order. Rows sort by the journaled `at` instant,
 *    newest first; a record whose timestamp does not parse sorts last
 *    rather than inventing a position.
 */
import { closeSync, constants, lstatSync, openSync } from 'node:fs';

import {
  latestProposalPrs,
  proposalPrJournalPath,
  proposalPrState,
  readProposalPrs,
  type Exec,
  type ProposalPrRecord,
  type ProposalPrState,
} from './loop.js';

export const PROPOSAL_PR_REPORT_SCHEMA = 'improve.proposal-prs.v1' as const;

/** Live `gh pr view` resolutions one report performs by default. */
export const PROPOSAL_PR_RESOLVE_LIMIT = 20;
/** Hard ceiling on the operator's --limit override. */
export const PROPOSAL_PR_RESOLVE_LIMIT_MAX = 50;

/** A row's resolved state: the live verdict, 'unknown' on any failure, or 'unresolved' past the bound. */
export type ProposalPrReportState = ProposalPrState | 'unresolved';

export interface ProposalPrReportRow {
  proposalId: string;
  kind: string | null;
  title: string | null;
  repo: string | null;
  number: number | null;
  url: string;
  /** The journal row's recorded open timestamp (record.at). */
  openedAt: string;
  state: ProposalPrReportState;
}

export interface ProposalPrStateTallies {
  open: number;
  merged: number;
  closed: number;
  unknown: number;
  unresolved: number;
}

export interface ProposalPrKindTally extends ProposalPrStateTallies {
  /** The recorded kind label, or 'unclassified' when the row carried none. */
  kind: string;
  total: number;
}

export interface ProposalPrReport {
  schema: typeof PROPOSAL_PR_REPORT_SCHEMA;
  /** Whether the journal file itself could be verified readable. */
  journal: 'read' | 'missing' | 'unreadable';
  /** Distinct proposalIds carrying a recorded PR (latest row each). */
  proposals: number;
  /** Every proposal's latest recorded PR, newest openedAt first. */
  rows: ProposalPrReportRow[];
  resolution: {
    /** The bound applied after clamping --limit into [0, MAX]. */
    limit: number;
    /** Rows whose live state resolved (open/merged/closed/unknown). */
    resolved: number;
    /** Rows past the bound — reported, never state-guessed. */
    unresolved: number;
  };
  tallies: ProposalPrStateTallies;
  /** Per-kind tallies over the same rows, total desc then kind asc. */
  byKind: ProposalPrKindTally[];
}

export interface ProposalPrReportOptions {
  /** Journal path override (default: proposalPrJournalPath()). */
  journalPath?: string;
  /** Pre-read journal rows (default: readProposalPrs() on journalPath). */
  records?: readonly ProposalPrRecord[];
  /**
   * Live-state resolver (default: proposalPrState against repoDir).
   * Injected in tests; production callers get the real `gh pr view`
   * path. A throw resolves 'unknown' — one bad row never sinks a report.
   */
  stateOf?: (record: ProposalPrRecord) => ProposalPrState;
  /** cwd for the default resolver's gh call (default: process.cwd()). */
  repoDir?: string;
  /** gh exec override forwarded to proposalPrState (tests). */
  exec?: Exec;
  /** Resolution bound before clamping (default: PROPOSAL_PR_RESOLVE_LIMIT). */
  limit?: number;
}

/** lstat + open probe: 'missing' only on ENOENT, 'unreadable' on any other failure. */
function journalProbe(path: string): 'read' | 'missing' | 'unreadable' {
  let fd: number | null = null;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink()) return 'unreadable';
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return 'read';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* probe only */ }
    }
  }
}

const openedAtMs = (at: string): number => {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
};

const UNCLASSIFIED_KIND = 'unclassified';

/**
 * Fold the opened-PR journal into the report. Pure with respect to
 * `opts.records`/`opts.stateOf` (tests inject both); otherwise reads
 * the bounded journal and resolves live states synchronously. Never
 * throws: every read and resolution failure degrades to the honest
 * empty/unknown report rather than breaking the verb.
 */
export function buildProposalPrReport(opts: ProposalPrReportOptions = {}): ProposalPrReport {
  const journalPath = opts.journalPath ?? proposalPrJournalPath();
  const journal = opts.records === undefined ? journalProbe(journalPath) : 'read';
  const records = opts.records ?? readProposalPrs({ journalPath });
  const latest = [...latestProposalPrs(records).values()];
  latest.sort((a, b) => {
    const d = openedAtMs(b.at) - openedAtMs(a.at);
    return d !== 0 ? d : a.proposalId.localeCompare(b.proposalId);
  });

  const requested = opts.limit ?? PROPOSAL_PR_RESOLVE_LIMIT;
  const limit = Number.isFinite(requested)
    ? Math.max(0, Math.min(Math.floor(requested), PROPOSAL_PR_RESOLVE_LIMIT_MAX))
    : PROPOSAL_PR_RESOLVE_LIMIT;

  const repoDir = opts.repoDir ?? process.cwd();
  const stateOf = opts.stateOf ?? ((record: ProposalPrRecord) => proposalPrState(record.url, repoDir, opts.exec));

  const tallies: ProposalPrStateTallies = { open: 0, merged: 0, closed: 0, unknown: 0, unresolved: 0 };
  const byKindMap = new Map<string, ProposalPrKindTally>();
  const rows: ProposalPrReportRow[] = latest.map((record, index) => {
    let state: ProposalPrReportState;
    if (index < limit) {
      try {
        state = stateOf(record);
      } catch {
        state = 'unknown';
      }
      if (state !== 'open' && state !== 'merged' && state !== 'closed' && state !== 'unknown') state = 'unknown';
    } else {
      state = 'unresolved';
    }
    tallies[state] += 1;
    const kind = record.kind ?? UNCLASSIFIED_KIND;
    const cell = byKindMap.get(kind) ?? { kind, total: 0, open: 0, merged: 0, closed: 0, unknown: 0, unresolved: 0 };
    cell.total += 1;
    cell[state] += 1;
    byKindMap.set(kind, cell);
    return {
      proposalId: record.proposalId,
      kind: record.kind,
      title: record.title,
      repo: record.repo,
      number: record.number,
      url: record.url,
      openedAt: record.at,
      state,
    };
  });

  const byKind = [...byKindMap.values()].sort((a, b) =>
    b.total - a.total || a.kind.localeCompare(b.kind));

  return {
    schema: PROPOSAL_PR_REPORT_SCHEMA,
    journal,
    proposals: rows.length,
    rows,
    resolution: {
      limit,
      resolved: Math.min(limit, rows.length),
      unresolved: Math.max(0, rows.length - limit),
    },
    tallies,
    byKind,
  };
}
