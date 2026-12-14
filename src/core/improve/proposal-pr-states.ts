/**
 * proposal-pr-states.ts — the durable outcome journal for draft
 * proposal PRs, plus the fold `phm improve outcomes` reports.
 *
 * WHY THIS JOURNAL. loop.ts's proposal-prs.jsonl records every draft PR
 * `phm improve propose --open-pr` opened — the only durable trace those
 * proposals leave, because their `metric` is prose rather than a
 * runnable MetricSpec so the outcome ledger can never score them. But
 * the opened row is a beginning, not an outcome: whether the draft was
 * merged (the proposal accepted) or closed unmerged (rejected) lives
 * only on GitHub, and until now nothing asked on a schedule — a merged
 * proposal doc and a rejected one looked identical forever, and no
 * consumer (improve outcomes, kindLeverage, discover) could see the
 * draft-PR loop's only verdict signal. proposal-pr-sync.ts resolves
 * each recorded PR's live state on the scheduler's hourly cadence and
 * appends changed verdicts here as improve/proposal-pr-states.jsonl
 * rows; this module owns the journal's contract, its bounded reads and
 * the report fold.
 *
 * Row contract (v:1):
 *
 *   {v:1, at, proposalId, repo, number, url, state}
 *
 *   - state is GitHub's own verdict lowercased: 'open' | 'merged' |
 *     'closed'. 'unknown' is never journaled — an unverifiable read is
 *     not evidence, so the sync counts it and moves on.
 *   - repo and number are parsed from the PR URL exactly like the
 *     opened rows (unknown stays null, never guessed); proposalId and
 *     url are copied from the opened row the state was resolved for.
 *   - One row per OBSERVED CHANGE, not per check: the writer dedups
 *     against the newest retained row for the same url, so a stable
 *     state appends nothing and steady state costs zero rows.
 *
 * Honesty rules, same as every sibling journal:
 *  - Append-only evidence capture. appendProposalPrState returns false
 *    on any skip (off-contract input, dedup hit, oversize bound) or
 *    failure — evidence capture must never break its caller.
 *  - Soft bound: past PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES appends are
 *    skipped rather than growing an unbound file. The retained file
 *    always fits any bounded read a consumer performs; a truncated
 *    tail read keeps the NEWEST rows, which is what last-wins folds
 *    need, and the read reports `truncated` honestly.
 *  - Reads are bounded and total: readLedgerTail's no-follow bounded
 *    tail yields a state ('missing' is a clean empty ledger, never a
 *    throw) plus the well-formed rows it could validate — malformed
 *    lines are counted, never guessed.
 *  - The report keeps unknown unknown: an unreadable opened journal
 *    yields null tallies, a recorded-but-unresolved PR reports
 *    'unresolved' (never 'open', never zeroed), and per-kind cells
 *    count only recorded evidence.
 *  - GitHub's 'merged' is a lifecycle verdict, not proof the change
 *    held: a merged draft later reverted on the default branch still
 *    reads 'merged' forever. Both consumers of these journals — this
 *    report and proposal-pr-backlog.ts's fold — therefore resolve each
 *    'merged' through the shared standing revert set
 *    (improve/reverted.ts's standingRevertedPrKeys: outcome ledger,
 *    cloud tasks, the revert-outcomes scan, post-merge observations
 *    and the authority index, the same union every sibling outcome
 *    consumer joins) and report 'reverted' when the merge did not
 *    hold. A reverted merge is post-merge harm — it is neither held
 *    acceptance nor review rejection, so it feeds neither the
 *    rejection cell's closed bar nor its merged counter-evidence; it
 *    is counted and quoted as its own tally. A row whose URL never
 *    parsed to repo+number cannot form a key and keeps its journaled
 *    verdict — unjoinable claims stay as recorded.
 */
import { constants } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ashlrHome } from '../cloud/store.js';
import { readLedgerTail, type LedgerTailState } from '../router/outcomes.js';
import { kindOf } from './outcomes.js';
import { prKey } from './lesson-trial.js';
import { standingRevertedPrKeys } from './reverted.js';
import {
  parsePullRequestUrl,
  proposalPrJournalPath,
  readProposalPrs,
  type ProposalPrRecord,
} from './loop.js';

/** The journal's on-disk name under ashlrHome()/improve/, beside proposal-prs.jsonl. */
export function proposalPrStatesJournalPath(): string {
  return join(ashlrHome(), 'improve', 'proposal-pr-states.jsonl');
}

/** Generous bound: state rows land only on change; ~2 MiB holds tens of thousands. */
export const PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES = 2 * 1024 * 1024;
/** Bounded tail read for dedup and the report — the same 2 MiB the file's own bound keeps it under. */
const PROPOSAL_PR_STATES_TAIL_BYTES = PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES;
/** Newest-first per-PR rows the outcomes report prints. */
export const PROPOSAL_PR_REPORT_MAX_PRS = 50;

const NO_FOLLOW = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

/** GitHub's lifecycle verdicts the journal records — 'unknown' is never evidence. */
export const PROPOSAL_PR_STATES = ['open', 'merged', 'closed'] as const;
export type ProposalPrLifecycle = (typeof PROPOSAL_PR_STATES)[number];

/** One journaled state row — the wire shape the reader validates against. */
export interface ProposalPrStateRecord {
  v: 1;
  at: string;
  proposalId: string;
  repo: string | null;
  number: number | null;
  url: string;
  state: ProposalPrLifecycle;
}

export interface AppendProposalPrStateInput {
  proposalId: string;
  /** The PR URL the opened row recorded (gh pr create output). */
  url: string;
  state: ProposalPrLifecycle;
}

export interface ProposalPrStateJournalOptions {
  /** Journal override (default: proposalPrStatesJournalPath()). */
  journalPath?: string;
  /** Timestamp source (default: now). */
  now?: Date;
}

function isLifecycle(value: unknown): value is ProposalPrLifecycle {
  return typeof value === 'string' && (PROPOSAL_PR_STATES as readonly string[]).includes(value);
}

function validProposalPrStateRecord(value: unknown): value is ProposalPrStateRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return r.v === 1
    && typeof r.at === 'string'
    && typeof r.proposalId === 'string' && /^[a-f0-9]{10}$/.test(r.proposalId)
    && (r.repo === null || typeof r.repo === 'string')
    && (r.number === null || (typeof r.number === 'number' && Number.isSafeInteger(r.number)))
    && typeof r.url === 'string' && r.url.length > 0 && r.url.length <= 500
    && isLifecycle(r.state);
}

export interface ProposalPrStatesRead {
  /** The bounded tail read's own verdict; 'missing' is a clean empty ledger. */
  state: LedgerTailState;
  /** Well-formed rows, oldest first. */
  records: ProposalPrStateRecord[];
  /** True when the tail read dropped older bytes — earlier rows may be missing. */
  truncated: boolean;
  /** Lines that failed validation — counted, never guessed. */
  malformed: number;
}

/**
 * Every well-formed state row in the journal, oldest first, through
 * readLedgerTail's bounded no-follow read. Total: an unreadable,
 * non-file or missing journal reports its state with zero records —
 * it never throws, so consumers degrade exactly like the sibling
 * journals' readers.
 */
export async function readProposalPrStates(opts: ProposalPrStateJournalOptions & { tailBytes?: number } = {}): Promise<ProposalPrStatesRead> {
  const path = opts.journalPath ?? proposalPrStatesJournalPath();
  const tail = await readLedgerTail(path, opts.tailBytes ?? PROPOSAL_PR_STATES_TAIL_BYTES);
  if (tail.state !== 'read') return { state: tail.state, records: [], truncated: false, malformed: 0 };
  const records: ProposalPrStateRecord[] = [];
  let malformed = 0;
  for (const line of tail.text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (validProposalPrStateRecord(parsed)) records.push(parsed);
      else malformed++;
    } catch {
      malformed++;
    }
  }
  return { state: 'read', records, truncated: tail.truncated, malformed };
}

/**
 * url → its most recently journaled state row (last row wins). Pure:
 * the caller supplies the rows, normally readProposalPrStates().
 */
export function latestProposalPrStates(records: readonly ProposalPrStateRecord[]): Map<string, ProposalPrStateRecord> {
  const latest = new Map<string, ProposalPrStateRecord>();
  for (const row of records) latest.set(row.url, row);
  return latest;
}

/**
 * Append one observed state change. Returns true when a row landed;
 * false on any skip — off-contract identity, the same state already
 * newest for this url, the oversize bound — or failure. The dedup read
 * is best-effort: when the journal cannot be read back the append is
 * still attempted (a duplicate row is harmless under last-wins), and
 * an unwritable path simply returns false.
 */
export async function appendProposalPrState(input: AppendProposalPrStateInput, opts: ProposalPrStateJournalOptions = {}): Promise<boolean> {
  try {
    if (typeof input.proposalId !== 'string' || !/^[a-f0-9]{10}$/.test(input.proposalId)) return false;
    if (typeof input.url !== 'string' || input.url.length === 0 || input.url.length > 500) return false;
    if (!isLifecycle(input.state)) return false;
    const path = opts.journalPath ?? proposalPrStatesJournalPath();
    try {
      if ((await stat(path)).size > PROPOSAL_PR_STATES_JOURNAL_MAX_BYTES) return false;
    } catch { /* absent or unstatable: the append below reports the real failure */ }
    // Unchanged evidence appends nothing: the newest retained row for
    // this url already carries this state. A failed dedup read never
    // blocks the append — last-wins makes a duplicate harmless.
    const prior = await readProposalPrStates({ journalPath: path });
    if ((prior.state === 'read' || prior.state === 'missing')
        && latestProposalPrStates(prior.records).get(input.url)?.state === input.state) return false;
    const { repo, number } = parsePullRequestUrl(input.url);
    const row: ProposalPrStateRecord = {
      v: 1,
      at: (opts.now ?? new Date()).toISOString(),
      proposalId: input.proposalId,
      repo,
      number,
      url: input.url,
      state: input.state,
    };
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW, 0o600);
    try {
      await handle.appendFile(`${JSON.stringify(row)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The opened journal's read state — readProposalPrs collapses every
// failure to [], so the report and the sync probe file state themselves
// ---------------------------------------------------------------------------

export type ProposalPrOpenedState = 'missing' | 'read' | 'unreadable';

/**
 * Whether proposal-prs.jsonl can be trusted as the opened-PR record:
 * 'missing' (absent or empty — a clean no-op, the journal is created
 * lazily on the first --open-pr), 'read' (it yielded well-formed rows),
 * or 'unreadable' (bytes exist but none validated — a corrupt or
 * unwritable-in-practice file that blinds every consumer). A file past
 * the journal's own byte bound still reads its retained tail, which is
 * 'read': last-wins consumers only need the newest rows.
 */
export function proposalPrOpenedState(journalPath: string = proposalPrJournalPath()): ProposalPrOpenedState {
  try {
    const st = statSync(journalPath);
    if (!st.isFile()) return 'unreadable';
    if (st.size === 0) return 'missing';
    return readProposalPrs({ journalPath }).length > 0 ? 'read' : 'unreadable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

// ---------------------------------------------------------------------------
// The standing-verdict join — GitHub's lifecycle read plus the shared
// revert set every sibling outcome consumer already trusts
// ---------------------------------------------------------------------------

/**
 * The verdict a recorded proposal PR resolves to once post-merge
 * evidence joins the GitHub lifecycle read: the journaled state, except
 * a 'merged' whose PR key (`prKey(repo, number)` — owner/name lowercased,
 * `#n`) stands in the shared revert set, which resolves 'reverted' —
 * the merge did not hold. Every other journaled state passes through,
 * and a row whose repo or number never parsed cannot form a key, so it
 * keeps its recorded verdict — unjoinable claims stay as recorded, the
 * same rule the sibling outcome folds apply. `revertedKeys` is invoked
 * only for a joinable 'merged' row, so a fold over open/closed/unresolved
 * evidence never pays for the standing-set read.
 */
export type ProposalPrStandingState = ProposalPrLifecycle | 'unresolved' | 'reverted';

export function proposalPrStandingState(
  state: ProposalPrLifecycle | 'unresolved',
  repo: string | null,
  number: number | null,
  revertedKeys: () => ReadonlySet<string>,
): ProposalPrStandingState {
  if (state !== 'merged' || repo === null || number === null) return state;
  return revertedKeys().has(prKey(repo, number)) ? 'reverted' : state;
}

/**
 * The standing-revert key reader both proposal-PR folds share: the
 * injected read or standingRevertedPrKeys()'s live union (outcome
 * ledger, cloud tasks, revert-outcomes scan, post-merge observations,
 * authority index), memoized and evaluated at most once per fold — and
 * only when a joinable 'merged' row asks for it. A throwing read
 * contributes an empty set: the fold's own journaled evidence still
 * stands, never a fabricated verdict and never a stalled fold.
 * standingRevertedPrKeys itself never throws; the guard covers
 * injected readers.
 */
export function proposalPrStandingReverts(read?: () => ReadonlySet<string>): () => ReadonlySet<string> {
  let cached: ReadonlySet<string> | null = null;
  return () => {
    if (cached === null) {
      try {
        cached = (read ?? (() => standingRevertedPrKeys()))();
      } catch {
        cached = new Set<string>();
      }
    }
    return cached;
  };
}

// ---------------------------------------------------------------------------
// The outcomes fold — what `phm improve outcomes` reports
// ---------------------------------------------------------------------------

/** One recorded proposal PR joined to its newest journaled GitHub state. */
export interface ProposalPrOutcomeRow {
  proposalId: string;
  /** The proposal's normalized kind (kindOf), 'unlabelled' when the opened row carried none. */
  kind: string;
  title: string | null;
  repo: string | null;
  number: number | null;
  url: string;
  /**
   * The newest journaled state — 'reverted' when that state is 'merged'
   * and the standing revert set names the PR (the merge did not hold);
   * 'unresolved' when no state row exists yet — never guessed.
   */
  state: ProposalPrStandingState;
  /** When the PR was opened (the opened row's stamp). */
  openedAt: string;
  /** When the newest state row was journaled; null while unresolved. */
  stateAt: string | null;
}

/** Per-kind lifecycle tallies over every recorded opened PR. */
export interface ProposalPrKindOutcome {
  kind: string;
  opened: number;
  merged: number;
  /** Journaled 'merged' verdicts the standing revert set names — merges that did not hold. */
  reverted: number;
  closed: number;
  open: number;
  unresolved: number;
}

export interface ProposalPrOutcomeReport {
  opened: {
    state: ProposalPrOpenedState;
    /** Distinct recorded PR urls; null when the journal is unreadable (unknown, never zeroed). */
    rows: number | null;
  };
  states: {
    state: LedgerTailState;
    /** Well-formed state rows retained; null when the journal could not be read. */
    records: number | null;
    truncated: boolean;
    malformed: number | null;
  };
  /** Joined per-PR rows, newest openedAt first, bounded by PROPOSAL_PR_REPORT_MAX_PRS; null when opened is unreadable. */
  prs: ProposalPrOutcomeRow[] | null;
  /**
   * Lifecycle tallies over EVERY recorded PR url — a proposal reopened
   * as a new draft contributes each PR's own verdict, so a rejection
   * stays counted evidence even after the proposal's latest row moves
   * on. `reverted` counts journaled 'merged' verdicts the standing
   * revert set names — merges that did not hold, reported as their own
   * bucket rather than folded into merged or closed. Sums to the number
   * of recorded urls, which `opened.rows` reports (proposals can carry
   * several PRs over time).
   */
  byState: { open: number; merged: number; reverted: number; closed: number; unresolved: number } | null;
  byKind: ProposalPrKindOutcome[] | null;
}

/**
 * Fold the opened-PR journal and the state journal into the report
 * `phm improve outcomes` prints: every recorded proposal PR — one row
 * per distinct url, so a proposal reopened as a new draft keeps each
 * PR's own verdict — joined to its newest journaled GitHub state
 * ('unresolved' until the scheduled sync lands a row), with each
 * 'merged' reclassified 'reverted' when the standing revert set names
 * the merge (opts.revertedKeys overrides the live
 * standingRevertedPrKeys read; the read is lazy, memoized and
 * fail-closed), per-state totals and per-kind tallies over the same
 * per-PR set. Total: an
 * unreadable opened journal yields null evidence blocks rather than a
 * throw, and an unreadable states journal still reports every PR as
 * 'unresolved' — the opened rows are real, the verdicts are honestly
 * absent.
 */
export async function proposalPrOutcomeReport(opts: { openedPath?: string; statesPath?: string; revertedKeys?: () => ReadonlySet<string> } = {}): Promise<ProposalPrOutcomeReport> {
  const openedPath = opts.openedPath ?? proposalPrJournalPath();
  const openedState = proposalPrOpenedState(openedPath);
  const statesRead = await readProposalPrStates({ journalPath: opts.statesPath ?? proposalPrStatesJournalPath() });
  const statesBlock = {
    state: statesRead.state,
    records: statesRead.state === 'read' || statesRead.state === 'missing' ? statesRead.records.length : null,
    truncated: statesRead.truncated,
    malformed: statesRead.state === 'read' ? statesRead.malformed : null,
  };
  if (openedState === 'unreadable') {
    return { opened: { state: 'unreadable', rows: null }, states: statesBlock, prs: null, byState: null, byKind: null };
  }
  const openedRows = readProposalPrs({ journalPath: openedPath });
  // Per-PR grain: the latest opened row carrying each distinct url.
  // latestProposalPrs' per-proposal collapse is the propose verb's
  // skip decision; outcomes count every recorded PR's own verdict.
  const byUrl = new Map<string, ProposalPrRecord>();
  for (const row of openedRows) byUrl.set(row.url, row);
  const latest = [...byUrl.values()];
  const byStateLatest = latestProposalPrStates(statesRead.records);
  const standingReverts = proposalPrStandingReverts(opts.revertedKeys);
  const rows: ProposalPrOutcomeRow[] = latest.map((opened) => {
    const st = byStateLatest.get(opened.url);
    return {
      proposalId: opened.proposalId,
      kind: kindOf(opened.kind ?? ''),
      title: opened.title,
      repo: opened.repo,
      number: opened.number,
      url: opened.url,
      state: proposalPrStandingState(st?.state ?? 'unresolved', opened.repo, opened.number, standingReverts),
      openedAt: opened.at,
      stateAt: st?.at ?? null,
    };
  });
  rows.sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.proposalId.localeCompare(b.proposalId));
  const byState = { open: 0, merged: 0, reverted: 0, closed: 0, unresolved: 0 };
  const kinds = new Map<string, ProposalPrKindOutcome>();
  for (const row of rows) {
    byState[row.state] += 1;
    let cell = kinds.get(row.kind);
    if (!cell) {
      cell = { kind: row.kind, opened: 0, merged: 0, reverted: 0, closed: 0, open: 0, unresolved: 0 };
      kinds.set(row.kind, cell);
    }
    cell.opened += 1;
    cell[row.state] += 1;
  }
  const byKind = [...kinds.values()].sort((a, b) => b.opened - a.opened || a.kind.localeCompare(b.kind));
  return {
    opened: { state: openedState, rows: latest.length },
    states: statesBlock,
    prs: rows.slice(0, PROPOSAL_PR_REPORT_MAX_PRS),
    byState,
    byKind,
  };
}
