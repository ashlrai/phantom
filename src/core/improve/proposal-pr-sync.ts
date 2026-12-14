/**
 * proposal-pr-sync.ts — the scheduled resolver for opened proposal
 * PRs' GitHub lifecycle states.
 *
 * loop.ts's proposal-prs.jsonl records every draft PR `phm improve
 * propose --open-pr` opened, and proposalPrState() can ask GitHub for
 * one URL's live state — but until now the only caller was the manual
 * propose pass itself, so a recorded PR's merge or close verdict was
 * never persisted anywhere: the draft-proposal loop's ONLY outcome
 * signal stayed invisible between human-invoked runs, and no consumer
 * (improve outcomes, per-kind evidence, discover) could tell an
 * accepted proposal from a rejected one. This sync closes that on the
 * cloud scheduler's hourly improve tick (src/core/cloud/cloud-api.ts,
 * beside the revert and outside-PR outcome syncs and before
 * autoDiscover): it reads the opened journal, asks GitHub for each
 * recorded PR's state — bounded per pass — and appends changed
 * verdicts to improve/proposal-pr-states.jsonl through
 * appendProposalPrState (src/core/improve/proposal-pr-states.ts),
 * which owns the row contract and dedups unchanged evidence.
 *
 * THE RULES, sharing the sibling syncs' shape:
 *   - JOURNALS GATE THE PASS. The opened journal's probe
 *     (proposalPrOpenedState) must read 'missing' or 'read' — an
 *     'unreadable' opened journal blinds the pass entirely
 *     (intact:false, reason:'opened-unreadable'), exactly like the
 *     outside-PR sync's unreadable outcome journal. The states
 *     journal must read 'missing' or 'read' too: an unreadable one
 *     means the dedup map is untrusted, so the pass skips rather than
 *     resolve states it cannot journal honestly
 *     (reason:'states-unreadable'). 'missing' is a clean empty ledger
 *     for both.
 *   - TERMINAL STATES STOP RESOLVING. 'merged' is immutable on
 *     GitHub, so a url whose newest recorded state is 'merged' leaves
 *     the candidate set for good; 'open' and 'closed' stay candidates
 *     (a closed-unmerged PR can reopen, an open one can land either
 *     way), plus every url never observed. Candidates order
 *     stalest-first — never-observed by opened stamp, observed by
 *     state-row stamp — so the oldest unresolved evidence is always
 *     refreshed first when the per-pass bound bites.
 *   - UNKNOWN IS NOT EVIDENCE. A gh read that fails or answers
 *     off-contract counts `unknown` and journals nothing; only a
 *     definitive open/merged/closed appends, and only when it differs
 *     from the newest recorded state for that url.
 *   - BOUNDED AND TOTAL. At most PROPOSAL_PR_SYNC_MAX_READS gh reads
 *     per pass; the result is a total function — journal problems
 *     come back as `state`/`reason`, never a throw — and every
 *     completed pass journals one row to
 *     metrics/improve-scheduled-syncs.jsonl via
 *     appendProposalPrSyncPass, so the shared scheduled-sync backlog
 *     feed folds recurring adverse signals and stalls.
 */
import { homedir } from 'node:os';

import {
  latestProposalPrs,
  proposalPrJournalPath,
  proposalPrState,
  readProposalPrs,
  type ProposalPrRecord,
  type ProposalPrState,
} from './loop.js';
import {
  appendProposalPrState,
  latestProposalPrStates,
  proposalPrOpenedState,
  proposalPrStatesJournalPath,
  readProposalPrStates,
  type ProposalPrLifecycle,
} from './proposal-pr-states.js';
import type { LedgerTailState } from '../router/outcomes.js';

/** gh reads one pass may spend; the candidate backlog drains over successive hourly ticks. */
export const PROPOSAL_PR_SYNC_MAX_READS = 25;

export interface ProposalPrStateSyncOptions {
  /** Opened journal override (default: proposalPrJournalPath()). */
  openedPath?: string;
  /** States journal override (default: proposalPrStatesJournalPath()). */
  statesPath?: string;
  /** Injected state read (tests); default asks gh once per url via proposalPrState. */
  stateOf?: (url: string) => ProposalPrState;
  /** Per-pass gh-read bound (default PROPOSAL_PR_SYNC_MAX_READS). */
  limit?: number;
  /** Timestamp source for appended rows (default: now). */
  now?: Date;
}

export interface ProposalPrStateSyncResult {
  /** False only when the opened journal could not be read — the pass was blind. */
  intact: boolean;
  /** Latest-per-proposal opened rows; null when the opened journal is unreadable. */
  opened: number | null;
  openedState: 'missing' | 'read' | 'unreadable';
  /** The states journal's bounded-read verdict. */
  states: LedgerTailState;
  /** True when the states journal tail dropped older bytes. */
  statesTruncated: boolean;
  /** Non-terminal distinct urls waiting for a state read (the whole backlog, not just this pass's slice). */
  pending: number;
  /** Candidates this pass queued (pending capped at the read bound). */
  candidates: number;
  /** Definitive gh reads this pass (open/merged/closed). */
  resolved: number;
  /** State rows actually appended — changes only, deduped. */
  appended: number;
  /** Reads that returned 'unknown' or an off-contract value. */
  unknown: number;
  /** The pass's own adverse verdict; absent on a healthy pass. */
  reason?: 'opened-unreadable' | 'states-unreadable' | 'all-reads-unknown';
}

function skippedBase(openedState: ProposalPrStateSyncResult['openedState']): ProposalPrStateSyncResult {
  return {
    intact: openedState !== 'unreadable',
    opened: null,
    openedState,
    states: 'missing',
    statesTruncated: false,
    pending: 0,
    candidates: 0,
    resolved: 0,
    appended: 0,
    unknown: 0,
  };
}

const isDefinitive = (state: string): state is ProposalPrLifecycle =>
  state === 'open' || state === 'merged' || state === 'closed';

/**
 * Resolve recorded proposal PRs' GitHub states once, appending changed
 * verdicts to the states journal. Runs inside the cloud scheduler's
 * hourly improve tick; safe to call any time. Never throws: journal
 * problems come back as `reason`, gh failures as `unknown` tallies.
 */
export async function syncProposalPrStates(opts: ProposalPrStateSyncOptions = {}): Promise<ProposalPrStateSyncResult> {
  const openedPath = opts.openedPath ?? proposalPrJournalPath();
  const statesPath = opts.statesPath ?? proposalPrStatesJournalPath();
  const openedState = proposalPrOpenedState(openedPath);
  const statesRead = await readProposalPrStates({ journalPath: statesPath });
  const base = skippedBase(openedState);
  base.states = statesRead.state;
  base.statesTruncated = statesRead.truncated;
  if (openedState === 'unreadable') return { ...base, reason: 'opened-unreadable' };
  const openedRows = readProposalPrs({ journalPath: openedPath });
  // The states journal gates the pass the way the outside-PR sync's
  // outcome journal does: without a trustworthy dedup map a pass could
  // append rows it cannot verify, so an unreadable or non-file journal
  // skips before any gh read.
  if (statesRead.state !== 'read' && statesRead.state !== 'missing') {
    return { ...base, opened: latestProposalPrs(openedRows).size, reason: 'states-unreadable' };
  }

  // Candidates are distinct urls across EVERY opened row — a proposal
  // can carry several PRs over time (closed, then reopened as a new
  // draft) and each url's verdict is its own evidence. 'merged' is
  // GitHub-terminal and leaves the set for good; 'open' and 'closed'
  // stay (closed-unmerged can reopen), as does every never-observed
  // url. Stalest-first: never-observed by the opened stamp, observed by
  // the state row's stamp — the oldest unresolved evidence refreshes
  // first when the read bound bites.
  const byUrl = new Map<string, ProposalPrRecord>();
  for (const row of openedRows) byUrl.set(row.url, row);
  const stateLatest = latestProposalPrStates(statesRead.records);
  const candidates: Array<{ url: string; opened: ProposalPrRecord; observedAt: number }> = [];
  for (const [url, opened] of byUrl) {
    const prior = stateLatest.get(url);
    if (prior?.state === 'merged') continue;
    const observedAt = prior !== undefined ? Date.parse(prior.at) : Date.parse(opened.at);
    candidates.push({ url, opened, observedAt: Number.isFinite(observedAt) ? observedAt : 0 });
  }
  candidates.sort((a, b) => a.observedAt - b.observedAt || a.url.localeCompare(b.url));
  const limit = opts.limit !== undefined && Number.isSafeInteger(opts.limit) && opts.limit > 0
    ? opts.limit : PROPOSAL_PR_SYNC_MAX_READS;
  const batch = candidates.slice(0, limit);

  const stateOf = opts.stateOf ?? ((url: string) => proposalPrState(url, homedir()));
  let resolved = 0;
  let appended = 0;
  let unknown = 0;
  for (const cand of batch) {
    let state: string;
    try {
      state = stateOf(cand.url);
    } catch {
      state = 'unknown';
    }
    if (!isDefinitive(state)) { unknown++; continue; }
    resolved++;
    // Unchanged evidence appends nothing — the check against the pass's
    // own latest map mirrors appendProposalPrState's dedup so a stable
    // state costs no journal read either.
    if (stateLatest.get(cand.url)?.state === state) continue;
    const ok = await appendProposalPrState(
      { proposalId: cand.opened.proposalId, url: cand.url, state },
      { journalPath: statesPath, now: opts.now },
    );
    if (ok) {
      appended++;
      stateLatest.set(cand.url, {
        v: 1, at: (opts.now ?? new Date()).toISOString(),
        proposalId: cand.opened.proposalId, repo: cand.opened.repo, number: cand.opened.number,
        url: cand.url, state,
      });
    }
  }

  const result: ProposalPrStateSyncResult = {
    intact: true,
    // opened = proposals carrying a recorded PR (latest-per-proposal),
    // the same count the outcomes report prints.
    opened: latestProposalPrs(openedRows).size,
    openedState,
    states: statesRead.state,
    statesTruncated: statesRead.truncated,
    pending: candidates.length,
    candidates: batch.length,
    resolved,
    appended,
    unknown,
  };
  if (batch.length > 0 && resolved === 0) result.reason = 'all-reads-unknown';
  return result;
}
