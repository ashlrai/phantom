/**
 * Which PRs were reverted after merging, from every place the evidence is
 * recorded: the outcome ledger (registered self-improvement PRs), cloud
 * tasks (`outcome.revertedBy`), the revert-outcomes ledger
 * (`phm fleet reverts --record` detections of fleet PRs), the daemon's
 * signed post-merge observation ledger (`fleet/post-merge-observations.jsonl` —
 * the outcome-watcher's automated git-revert detections, which need no
 * operator-run scan) and the authority ledger's chain-verified
 * `merge:landed`/`revert:landed` evidence index
 * (`authority/ledger.jsonl` — the merge pipeline's own landing records,
 * which name a landed revert at landing time, before any git-history
 * scan can see it). Keys are
 * `prKey(repo, number)`. A ledger outcome counts only while its last
 * observation is a revert, so a re-landed change is not in the set; the same
 * newest-record rule resolves recorded scan detections. A cloud task's
 * `revertedBy` is the one mutable claim here — only `phm improve observe`
 * rewrites it — so where the scan journal already resolved the same PR's
 * newest record as re-landed (`relandedBy` set), the task's stale flag
 * yields: the append-only, scan-verified journal wins, the same rule
 * observe-sync applies when it folds the two sources.
 *
 * The post-merge observation fold joins each `reverted` row's `mergeCommit`
 * to the outcome whose newest `merged` observation carries that same commit
 * sha — the merge commit is the join key both ledgers record — and marks
 * that outcome's carrier PR. The observation row carries no revert
 * commit and no re-land signal, so it can only ever ADD a standing revert
 * for the merge it names; a re-land is a different merge commit (and
 * usually a different carrier PR), which the join never confuses for the
 * reverted one. A degraded or missing observation ledger contributes
 * nothing, the same fail-closed rule the scan journal applies.
 *
 * The other half is the 72h-window revert detector the router reads:
 * `detectRevertOutcomes` / `revertOutcomeRecords` scan a default-branch
 * history for commits that revert a merged PR within `REVERT_WINDOW_MS` of
 * the merge and emit a `RevertOutcomeRecord` per detection — repository, PR
 * key, the merge and revert commits and both times — so routing scores a
 * route on whether its merges HELD, not on the moment-of-merge verdict.
 * A revert commit is recognised by the same rules as observe.ts
 * (`revertsCommitBody`): git's "This reverts commit <sha>" or GitHub's
 * "Reverts owner/repo#n". A merge whose time cannot be established is
 * skipped — unknown, never a window claim.
 */
import { credentialExecFileSync as execFileSync } from '../integrations/secrets.js';
import { ledgerSnapshot } from '../authority/ledger.js';
import { listCloudTasks } from '../cloud/store.js';
import type { CloudTaskV1 } from '../cloud/types.js';
import { readPostMergeObservations, type PostMergeObservationReadResult } from '../fleet/post-merge-observations.js';
import { authorityRevertedPrKeys, type RouterOutcomeEvidenceRow } from '../router/outcomes.js';
import { prKey } from './lesson-trial.js';
import { revertsCommitBody, type ObserveExec } from './observe.js';
import { readLedger, scoreOutcomes, type LedgerRecord } from './outcomes.js';
import { readRevertOutcomeRecords, standingRevertKeys, type RevertLedgerRead } from './revert-ledger.js';

/**
 * The authority ledger's verified evidence index, read synchronously —
 * `ledgerSnapshot('cached')` re-verifies only bytes appended since the
 * last read and never throws; a broken chain still yields its
 * hash-verified prefix, the same partial-trust read
 * router/outcomes.ts's `liveAuthorityEvidence` applies. An absent or
 * empty ledger reads as no evidence; a thrown read contributes nothing.
 */
function liveAuthorityEvidenceRows(): readonly RouterOutcomeEvidenceRow[] {
  try {
    return ledgerSnapshot('cached').index.evidence;
  } catch {
    return [];
  }
}

export function revertedPrKeys(
  tasks: readonly CloudTaskV1[] = listCloudTasks(Number.MAX_SAFE_INTEGER),
  records: readonly LedgerRecord[] = readLedger().records,
  scan: RevertLedgerRead = readRevertOutcomeRecords(),
  postMerge: () => PostMergeObservationReadResult = readPostMergeObservations,
  authorityEvidence: () => readonly RouterOutcomeEvidenceRow[] = liveAuthorityEvidenceRows,
): Set<string> {
  const keys = new Set<string>();
  const outcomes = scoreOutcomes(records);
  for (const o of outcomes) if (o.reverted && o.pr) keys.add(prKey(o.pr.repository, o.pr.number));
  // The newest scan record per PR is the journal's freshest verdict on that
  // merge. A task's revertedBy can only be cleared by a manual
  // `phm improve observe` pass, so it stays positive after a re-land the
  // journal has already recorded — where the two disagree the journal's
  // reland resolution wins and the stale flag contributes nothing. A PR the
  // journal never scanned keeps the task's recorded claim, and a corrupt
  // ledger resolves nothing at all.
  const newestScan = new Map<string, RevertOutcomeRecord>();
  if (scan.intact) for (const record of scan.records) newestScan.set(record.pr, record);
  for (const t of tasks) {
    if (!t.outcome?.revertedBy || !t.pr) continue;
    const key = prKey(t.repo, t.pr.number);
    if (newestScan.get(key)?.relandedBy != null) continue;
    keys.add(key);
  }
  // Recorded `phm fleet reverts --record` detections: git-history reverts of
  // fleet PRs that no jobs-ledger or cloud-task row ever named. A non-intact
  // ledger contributes nothing — corrupt evidence withholds nothing.
  if (scan.intact) for (const key of standingRevertKeys(scan.records)) keys.add(key);
  // The daemon's post-merge observation ledger records the same git-revert
  // evidence automatically on every outcome-watcher pass — no operator scan
  // required. Its rows name the merge commit, not the PR, so they join
  // through the outcome ledger's newest `merged` sha per proposal. Only a
  // healthy read contributes; a degraded or missing ledger adds nothing.
  try {
    const observed = postMerge();
    if (observed.sourceState === 'healthy' && observed.observations.length > 0) {
      const revertedCommits = new Set<string>();
      for (const row of observed.observations) {
        if (row.outcome === 'reverted') revertedCommits.add(row.mergeCommit.toLowerCase());
      }
      if (revertedCommits.size > 0) {
        for (const o of outcomes) {
          if (o.merged !== null && o.pr !== null && revertedCommits.has(o.merged.sha.toLowerCase())) {
            keys.add(prKey(o.pr.repository, o.pr.number));
          }
        }
      }
    }
  } catch { /* an unreadable observation ledger contributes no evidence */ }
  // The authority ledger's chain-verified merge:landed/revert:landed
  // index — the merge pipeline's own landing records. A revert that
  // lands through the sanctioned merge path is ledgered at landing time,
  // before any git-history scan can see it: a revert merged without a
  // body the detector recognises, a repo past the scan's mirror cap, or
  // a scan that has not run yet all leave the standing set blind without
  // this join — the same fold router/outcomes.ts's authorityRevertedPrKeys
  // applies for the router outcome fold. The index is hash-verified (a
  // broken chain contributes only its verified prefix), a
  // `revert:landed` whose `revertsLandingId` resolves to no recorded
  // `merge:landed` contributes nothing, and a re-land is a different
  // landing — usually a different PR — so nothing here clears a standing
  // key. A throwing or absent read means no join — unknown stays unknown.
  try {
    for (const key of authorityRevertedPrKeys(authorityEvidence())) keys.add(key);
  } catch { /* an unreadable authority read contributes no evidence */ }
  return keys;
}

/** A store read that throws contributes its empty value — one bad ledger never fails the fold. */
function guardedRead<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The scan-journal read's empty shape: a failed read is untrusted evidence, contributing nothing. */
const EMPTY_REVERT_READ: RevertLedgerRead = { records: [], intact: false, reasons: ['read-failed'], state: 'unreadable' };

/**
 * The standing reverted-PR set for live outcome consumers — the
 * `revertedPrKeys()` union resolved with every store read guarded on
 * its own, so one unreadable ledger withholds only its own evidence
 * instead of the whole set (the post-merge and authority joins are
 * already guarded inside the fold). Same signature as `revertedPrKeys`
 * for tests; the defaults are the live reads. A read or fold that
 * still throws contributes an empty set: consumers get the union or
 * nothing — never a fabricated key and never a thrown fold.
 */
export function standingRevertedPrKeys(
  tasks: readonly CloudTaskV1[] = guardedRead(() => listCloudTasks(Number.MAX_SAFE_INTEGER), []),
  records: readonly LedgerRecord[] = guardedRead(() => readLedger().records, []),
  scan: RevertLedgerRead = guardedRead(() => readRevertOutcomeRecords(), EMPTY_REVERT_READ),
  postMerge: () => PostMergeObservationReadResult = readPostMergeObservations,
  authorityEvidence: () => readonly RouterOutcomeEvidenceRow[] = liveAuthorityEvidenceRows,
): ReadonlySet<string> {
  try {
    return revertedPrKeys(tasks, records, scan, postMerge, authorityEvidence);
  } catch {
    return new Set<string>();
  }
}

// ---------------------------------------------------------------------------
// Reverts within 72h of merge — the router's hold-rate signal
// ---------------------------------------------------------------------------

/** A merge counts as reverted-for-routing only when the revert lands this fast. */
export const REVERT_WINDOW_MS = 72 * 60 * 60_000;

/**
 * The `git log --format=` shape `revertOutcomeRecords` parses: commit sha,
 * strict-ISO committer time and body, records separated by \x1e. Committer
 * time keeps merge→revert latency in one clock domain.
 */
export const REVERT_LOG_FORMAT = '%H%x1f%cI%x1f%B%x1e';

const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const SHA = /^[0-9a-f]{40}$/;
const realExec: ObserveExec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

/** A merged PR the router watches for a fast revert. */
export interface RevertCandidate {
  /** GitHub `owner/name`. */
  repository: string;
  /** The merged PR's number. */
  number: number;
  /** The merge commit on the default branch. */
  mergeSha: string;
  /**
   * ISO merge time (e.g. GitHub's mergedAt). Fallback for histories that do
   * not contain the merge commit itself (`mergeSha..ref` ranges); when the
   * commit is in the scanned history its own committer time wins.
   */
  mergedAt?: string | null;
}

/** One PR reverted within `REVERT_WINDOW_MS` of merge — the record the router consumes. */
export interface RevertOutcomeRecord {
  repository: string;
  number: number;
  /** `prKey(repository, number)` — the identity the router's reverted set uses. */
  pr: string;
  mergeSha: string;
  /** ISO time of the merge (the merge commit's committer time, else `mergedAt`). */
  mergedAt: string;
  /** The default-branch commit that reverted the merge. */
  revertedBy: string;
  /** ISO committer time of the revert commit. */
  revertedAt: string;
  /** revertedAt − mergedAt. Always ≤ the window; clock skew can make it slightly negative. */
  revertLatencyMs: number;
  /** A later commit reverting `revertedBy` (the change landed again); null while the revert stands. */
  relandedBy: string | null;
}

interface HistoryEntry {
  sha: string;
  /** Parseable strict-ISO committer time; null when absent or unreadable. */
  at: string | null;
  body: string;
}

/** `REVERT_LOG_FORMAT` output → entries, newest first. Entries without a valid sha are dropped. */
function parseRevertHistory(log: string): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (const raw of log.split('\x1e')) {
    const entry = raw.trim();
    if (!entry) continue;
    const first = entry.indexOf('\x1f');
    if (first < 0) continue;
    const sha = entry.slice(0, first);
    const rest = entry.slice(first + 1);
    const second = rest.indexOf('\x1f');
    const at = second < 0 ? '' : rest.slice(0, second);
    const body = second < 0 ? rest : rest.slice(second + 1);
    if (!SHA.test(sha)) continue;
    out.push({ sha, at: at !== '' && Number.isFinite(Date.parse(at)) ? at : null, body });
  }
  return out;
}

/**
 * The revert outcome for one merged PR in `log` (newest-first history in
 * `REVERT_LOG_FORMAT`), or null when it was not reverted inside `windowMs`.
 * When the merge commit appears in `log`, only entries before it (its
 * descendants) can revert it; pass a `mergeSha..ref` range and every entry is
 * already a descendant. A revert with an unreadable time cannot bound the
 * window and does not count.
 */
export function revertOutcomeOf(
  log: string,
  candidate: RevertCandidate,
  opts: { windowMs?: number } = {},
): RevertOutcomeRecord | null {
  const windowMs = opts.windowMs ?? REVERT_WINDOW_MS;
  const entries = parseRevertHistory(log);
  const mergeIndex = entries.findIndex((e) => e.sha === candidate.mergeSha);
  const mergedAt = (mergeIndex >= 0 ? entries[mergeIndex]!.at : null)
    ?? (typeof candidate.mergedAt === 'string' && Number.isFinite(Date.parse(candidate.mergedAt)) ? candidate.mergedAt : null);
  if (mergedAt === null) return null;
  const mergedMs = Date.parse(mergedAt);
  const after = mergeIndex >= 0 ? entries.slice(0, mergeIndex) : entries;
  const revertIndex = after.findIndex((e) => e.at !== null && revertsCommitBody(e.body, candidate.mergeSha, candidate.repository, candidate.number));
  if (revertIndex < 0) return null;
  const revert = after[revertIndex]!;
  const revertedMs = Date.parse(revert.at!);
  const latency = revertedMs - mergedMs;
  if (latency > windowMs) return null;
  const reland = after.slice(0, revertIndex).find((e) => revertsCommitBody(e.body, revert.sha, '', 0));
  return {
    repository: candidate.repository, number: candidate.number, pr: prKey(candidate.repository, candidate.number),
    mergeSha: candidate.mergeSha, mergedAt: new Date(mergedMs).toISOString(), revertedBy: revert.sha,
    revertedAt: new Date(revertedMs).toISOString(), revertLatencyMs: latency, relandedBy: reland?.sha ?? null,
  };
}

/** One `RevertOutcomeRecord` per candidate reverted inside the window, in candidate order. */
export function revertOutcomeRecords(
  log: string,
  candidates: readonly RevertCandidate[],
  opts: { windowMs?: number } = {},
): RevertOutcomeRecord[] {
  const out: RevertOutcomeRecord[] = [];
  for (const candidate of candidates) {
    const record = revertOutcomeOf(log, candidate, opts);
    if (record) out.push(record);
  }
  return out;
}

/** The prKey set of the emitted records — what a router subtracts from its landed work. */
export function revertedOutcomeKeys(records: readonly RevertOutcomeRecord[]): Set<string> {
  return new Set(records.map((r) => r.pr));
}

export interface RevertScan {
  records: RevertOutcomeRecord[];
  errors: string[];
}

/**
 * Detect `candidates`' reverts within the window on `ref` (typically
 * `refs/remotes/origin/<default-branch>`) of the checkout at `repoDir`. One
 * `git log` over the ref covers every merge that is its ancestor; a merge the
 * log does not contain needs the candidate's own `mergedAt` to bound the
 * window. Read-only; the caller fetches.
 */
export function detectRevertOutcomes(
  candidates: readonly RevertCandidate[],
  repoDir: string,
  ref: string,
  exec: ObserveExec = realExec,
  opts: { windowMs?: number } = {},
): RevertScan {
  if (candidates.length === 0) return { records: [], errors: [] };
  try {
    const log = exec('git', [...GIT, 'log', `--format=${REVERT_LOG_FORMAT}`, ref], repoDir);
    return { records: revertOutcomeRecords(log, candidates, opts), errors: [] };
  } catch (err) {
    return { records: [], errors: [`log ${ref}: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200)}`] };
  }
}
