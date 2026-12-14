/**
 * outside-pr-lifecycle.ts — the telemetry producer for outside-PR
 * lifecycle rows.
 *
 * `metrics/events.jsonl` carries `pr.opened`/`pr.merged`/`pr.reverted`
 * rows that the scoring rollup, the telemetry-quality fold and the
 * capture feeds all read, and pr-lifecycle.ts already fills them from
 * the fleet jobs ledger — but jobs.jsonl only ever sees
 * `codex-bridge/*` work. A merged or closed PR from an outside
 * contributor or their agent leaves outcome evidence only in the
 * sibling journal src/core/fleet/outside-outcome-sync.ts
 * writes: `<runs>/metrics/outside-pr-outcomes.jsonl`, one
 * fleet.outside-pr-outcome.v1 row per (repo, PR) verdict, with the
 * recorded agent attribution, gh's merge stamp, the recorded diff size,
 * the file-path-derived area labels, the review/CI evidence and the
 * standing-set revert verdict already resolved. This module
 * folds that journal into the same telemetry kinds on the daemon's
 * self-improvement cadence (the `outside-pr-telemetry-sync` off-tick
 * job), so community merges count in the outcome metrics by agent —
 * the community-scale half of the self-improvement loop the fleet-only
 * channel never saw.
 *
 * THE RULES, and why:
 *   - MERGED PRs ONLY, NEWEST VERDICT PER PR. Every outcome row IS a
 *     recorded merge (the sync only journals merged PRs); the tolerant
 *     parser's last-line-wins gives the current verdict per key, so a
 *     revert flip ('unknown' -> 'yes' when the revert ledger recovers)
 *     emits its pr.reverted row on the pass that first sees it.
 *     Closed-without-merge rows carry no merge evidence — the vocabulary
 *     has no pr.closed kind — but gh's `createdAt` is still the recorded
 *     open stamp, so a closed row whose stamp parses at or before its
 *     close emits a `pr.opened` row under the same pseudo-session: an
 *     opened PR that never converted is funnel-top evidence the
 *     merge-only rows cannot show. A journaled `createdAt` that parses
 *     at or before `mergedAt` is likewise gh's recorded open stamp, so
 *     each outcome row also emits a `pr.opened` row — rows lacking a
 *     usable createdAt (pre-fields rows, gh gaps), one ordered after the
 *     resolution stamp, or a close stamp that cannot bound the open
 *     stay silent: unknown stays unknown.
 *   - THE JOURNAL'S VERDICT IS THE EVIDENCE. `reverted: 'yes'` emits a
 *     pr.reverted row beside the merge; 'no' and 'unknown' emit none —
 *     an unproven revert is unknown, never a guessed 'no'. The merge row
 *     still emits either way: the merge commit existed and reached the
 *     repo's history, exactly the held-merge rule pr-lifecycle applies.
 *   - ATTRIBUTION IS RECORDED, NOT GUESSED. `agent` is the product
 *     slug the journal's evidence chain attributed (branch/login
 *     convention, else the declared "Agent used:" line) or 'unknown'
 *     when nothing matched; `model` is the declared model label that
 *     same "Agent used:" line recorded in parentheses, stamped only
 *     when it resolves consistently with the row's attribution —
 *     author-declared evidence, never a gh-verified claim, and absent
 *     whenever the declaration did not record one.
 *   - deployedToProduction IS THE JOURNALED BASE VERDICT, NOT AN
 *     ASSUMPTION. The outcome journal records gh's base ref
 *     (`baseRefName`) and whether it is the repo's recorded default
 *     branch (`baseIsDefault`) — evidence the sync resolves through
 *     one bounded `gh api repos/{owner}/{repo}` read per repo with
 *     surviving outside merges, the same production ref the fleet
 *     convention names. Only a recorded `baseIsDefault: true` stamps
 *     the flag on the merge row: a merge into any other recorded base
 *     (a stacked PR's feature branch) did not reach the production
 *     ref, and pre-fields rows or unreadable evidence stay unstamped —
 *     missing deployment evidence earns no shipment credit, and
 *     first-write-wins would make a guessed stamp permanent.
 *   - AREAS AND USER-FACING ARE THE JOURNALED PATH DERIVATION. The
 *     outcome journal's `areas` carries the surface labels the sync
 *     derived from gh's recorded per-PR file paths through the shared
 *     telemetry.ts area vocabulary — the same directory-prefix rule the fleet's
 *     batch `area` label uses — so a community merge scores
 *     significance()'s area term on real surface evidence instead of
 *     the default weight. When any label names a product surface a
 *     user touches (the shared USER_FACING_AREA_ROOTS list), the rows
 *     stamp `userFacing: true`, feeding the +2.5 term; internal-only
 *     labels, an empty recorded set and absent evidence all leave the
 *     field unstamped — an unproven surface is unknown, never claimed
 *     false, matching the fleet channel's own rule. gh caps its files
 *     list at 100 entries, so a larger diff's labels are partial — the
 *     same bounded evidence every journaled field carries.
 *   - CI FIRST-PASS IS ONLY EVER THE RECORDED FAILURE. The journal's
 *     `ci` verdict is gh's final check-rollup state on the merge head —
 *     'failure' means at least one recorded head check ended in a
 *     failure verdict, so the merge observably landed on red checks and
 *     the rows carry `ciPassedFirstTry: false`, the same adverse reading
 *     the fleet channel's merge-events fold gives any recorded check
 *     failure. Every other verdict stays absent: 'success' shows each
 *     check's latest state only — a failed-then-rerun check reads
 *     identical to a first-try pass and the journal records no retry
 *     evidence — 'pending' and 'none' record no pass and no failure,
 *     and null is evidence never captured. Claiming first-try success
 *     on 'success' would fabricate the one thing the rollup cannot
 *     prove, so unknown stays unknown: outside merges can record the
 *     adverse half of the signal, never the bonus.
 *   - FIRST WRITE WINS, CONTENT-KEYED. `(kind, sessionId, repo#number)`
 *     tuples already in the telemetry journal are never reconsidered —
 *     the same dedup pr-lifecycle runs. The pseudo-session id
 *     `outside-pr:<repo>#<n>` keeps this channel's rows distinct from
 *     fleet job ids; even if one PR ever appeared in both channels the
 *     scoring and quality folds dedupe shipped merges by `repo#n`, so
 *     value cannot double-count.
 *   - BOUNDED AND BEST-EFFORT. The journal tail uses the same 8 MiB
 *     bound the sync's own dedup read applies; syncOutsidePrLifecycle
 *     Telemetry never throws — journal problems come back as `state`,
 *     an unreadable telemetry journal fails closed (no dedup possible
 *     means no writes), and per-row write failures are counted, never
 *     raised.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
  type OutsidePrOutcomeJournalRow,
} from '../fleet/outside-pr-outcome-ledger.js';
import {
  MERGE_BISECT_TAIL_BYTES, redMasterFollowUpFixCounts, RED_MASTER_JOURNAL_RELATIVE,
} from '../improve/merge-bisect-backlog.js';
import {
  readLedgerTail,
  type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';
import {
  metricsFile, readTelemetry, recordEvent, userFacingArea,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/**
 * Journal tail bound — the same 8 MiB cap outside-outcome-sync's dedup
 * read uses (OUTSIDE_OUTCOME_JOURNAL_TAIL_BYTES). Defined locally so
 * this module's closure stays on the light ledger leaf: importing the
 * sync module would pull the gh/secrets producer chain into the
 * daemon's metrics import graph.
 */
const OUTSIDE_PR_JOURNAL_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * Future-stamp skew allowance for gh's mergedAt (GitHub's clock) against
 * the local clock — the same order of bound the fleet's telemetry-span
 * folds apply. A merge stamped slightly ahead still lands; one stamped
 * beyond the skew is corrupt evidence and waits for a later pass.
 */
const MERGED_AT_FUTURE_SKEW_MS = 60_000;

export interface OutsidePrLifecycleCandidate {
  kind: 'pr.opened' | 'pr.merged' | 'pr.reverted';
  /** `outside-pr:<repo>#<n>` — one pseudo-session per outside PR; the producing session is unrecorded, the PR is the evidence unit. */
  sessionId: string;
  /** Recorded agent slug, or 'unknown' when the journal attributed nothing. */
  agent: string;
  /** Declared model label the journal's "Agent used:" evidence recorded; null stays unstamped — never a gh-verified claim. */
  model: string | null;
  ts: string;
  pr: {
    repo: string;
    number: number;
    deployedToProduction?: boolean;
    additions?: number;
    deletions?: number;
    files?: number;
    areas?: string[];
    userFacing?: boolean;
    ciPassedFirstTry?: boolean;
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** `owner/name` canonicalised the way every consumer keys PR identity — lowercased, never re-cased. */
function canonicalRepo(repo: string): string {
  return repo.toLowerCase();
}

function sessionIdOf(repo: string, number: number): string {
  return `outside-pr:${repo}#${number}`;
}

/** gh's recorded merge size as telemetry's additions/deletions/files triple; absent fields stay absent. */
function diffFields(row: OutsidePrOutcomeJournalRow): { additions?: number; deletions?: number; files?: number } {
  const diff = row.diff;
  if (diff === null) return {};
  return { additions: diff.additions, deletions: diff.deletions, files: diff.changedFiles };
}

/**
 * Fold outside-pr-outcomes.jsonl text into pr.opened/pr.merged/
 * pr.reverted telemetry inputs — one open row per journaled PR whose
 * createdAt parses at or before its resolution stamp, one merge row
 * per journaled outside PR whose mergedAt parses and is not
 * future-dated, plus a revert row when the newest recorded verdict is
 * 'yes'. A journaled `ci` verdict of
 * 'failure' stamps `ciPassedFirstTry: false` on both rows; every other
 * verdict leaves the field absent. Pure; never throws.
 *
 * `throughMs` bounds journal receipts the same way the backlog folds do:
 * pass nowMs so a receipt stamped ahead of the local clock is not read
 * as evidence yet. Rows the parser drops (malformed lines, unparseable
 * receipt stamps) surface in `ignored`; outcome rows skipped for a
 * missing, unparseable or future mergedAt surface in `undated`.
 */
export function foldOutsidePrOutcomeJournal(
  text: string, nowMs: number,
): { candidates: OutsidePrLifecycleCandidate[]; folded: number; ignored: number; undated: number; opened: number } {
  const parsed = parseOutsidePrOutcomeJournal(text, nowMs);
  const candidates: OutsidePrLifecycleCandidate[] = [];
  let undated = 0;
  let opened = 0;
  for (const row of parsed.outcomes) {
    const mergedMs = Date.parse(row.mergedAt);
    if (!Number.isFinite(mergedMs) || mergedMs > nowMs + MERGED_AT_FUTURE_SKEW_MS) {
      undated++;
      continue;
    }
    const repo = canonicalRepo(row.repo);
    const sessionId = sessionIdOf(repo, row.number);
    const agent = row.agent ?? 'unknown';
    // Only a recorded check failure resolves the first-pass question —
    // gh's rollup shows each check's latest state, so 'success' cannot
    // prove the first attempt was green and stays absent.
    const ciFirstTry = row.ci === 'failure' ? false : null;
    // Journaled area labels feed significance()'s area term; an empty
    // recorded set and absent evidence both stay unstamped — unknown
    // stays unknown. userFacing stamps only on positive surface
    // evidence, the same never-claim-false rule the fleet channel runs.
    const areas = row.areas !== null && row.areas.length > 0 ? row.areas : undefined;
    const userFacing = areas !== undefined && areas.some(userFacingArea);
    const base = {
      sessionId, agent, model: row.model,
      pr: {
        repo, number: row.number, ...diffFields(row),
        ...(areas !== undefined ? { areas } : {}),
        ...(userFacing ? { userFacing: true } : {}),
        ...(ciFirstTry !== null ? { ciPassedFirstTry: ciFirstTry } : {}),
      },
    };
    // gh's createdAt is the PR's recorded open stamp: a parseable stamp
    // ordered at or before the merge is honest open evidence, carried
    // as repo/number plus attribution only — diff size, areas and
    // deployment are merge-time facts the open cannot know. Absent,
    // unparseable or merge-ordered stamps stay silent — never a guess.
    const openedMs = row.createdAt === null ? NaN : Date.parse(row.createdAt);
    if (Number.isFinite(openedMs) && openedMs <= mergedMs) {
      opened++;
      candidates.push({
        sessionId, agent, model: row.model, kind: 'pr.opened', ts: iso(openedMs),
        pr: { repo, number: row.number },
      });
    }
    candidates.push({
      ...base, kind: 'pr.merged', ts: iso(mergedMs),
      pr: {
        ...base.pr,
        // deployedToProduction is recorded evidence now, not the fleet
        // convention's assumption: the journal's baseIsDefault verdict
        // compares gh's recorded base ref against the repo's recorded
        // default branch. Only a recorded 'true' stamps the flag —
        // pre-fields rows, unreadable base evidence and merges into
        // non-default bases all stay unstamped: missing deployment
        // evidence earns no shipment credit.
        ...(row.baseIsDefault === true ? { deployedToProduction: true } : {}),
      },
    });
    // The parser's throughMs bound already proved row.at parseable and
    // not future-dated, so the revert stamp is honest recorded time.
    if (row.reverted === 'yes') {
      candidates.push({
        ...base, kind: 'pr.reverted', ts: iso(Date.parse(row.at)),
        pr: { ...base.pr },
      });
    }
  }
  // Closed-without-merge rows carry no merge evidence, but gh's createdAt
  // is still the recorded open stamp: an opened PR that never converted
  // is funnel-top evidence. The same pseudo-session and honesty rules
  // apply — the stamp must parse and sit at or before the recorded close,
  // which itself must parse and not sit beyond the future skew; absent
  // or contradictory stamps stay silent.
  for (const row of parsed.closures) {
    const closedMs = Date.parse(row.closedAt);
    if (!Number.isFinite(closedMs) || closedMs > nowMs + MERGED_AT_FUTURE_SKEW_MS) continue;
    const openedMs = row.createdAt === null ? NaN : Date.parse(row.createdAt);
    if (!Number.isFinite(openedMs) || openedMs > closedMs) continue;
    opened++;
    const repo = canonicalRepo(row.repo);
    candidates.push({
      sessionId: sessionIdOf(repo, row.number),
      agent: row.agent ?? 'unknown',
      model: row.model,
      kind: 'pr.opened', ts: iso(openedMs),
      pr: { repo, number: row.number },
    });
  }
  return { candidates, folded: parsed.outcomes.length, ignored: parsed.ignored, undated, opened };
}

export interface OutsidePrLifecycleSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the outcome sync). */
  runsDir?: string;
  /** Injected journal text; skips the outside-pr-outcomes.jsonl read when set. */
  journalText?: string;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface OutsidePrLifecycleSyncResult {
  /** Health of the outcome journal tail; only 'read' can produce rows. */
  state: LedgerReadState | 'error' | 'telemetry-unreadable';
  journalPath: string;
  /** True when the journal tail dropped older bytes — some merges may be out of window. */
  truncated: boolean;
  /** Newest outcome rows the parse retained (one per PR). */
  folded: number;
  /** Journal lines that failed the row contract or carried an unusable receipt stamp. */
  ignored: number;
  /** Outcome rows skipped: mergedAt missing, unparseable or future-dated. */
  undated: number;
  /** pr.opened candidates the fold produced from journaled createdAt stamps. */
  opened: number;
  /** Events already present in the telemetry journal — never reconsidered. */
  skippedRecorded: number;
  recorded: number;
  /** Candidates recordEvent refused (contract or secret-shape violations). */
  invalid: number;
  /** Telemetry journal path written to. */
  path: string;
}

function emptyResult(
  state: OutsidePrLifecycleSyncResult['state'], journalPath: string, path: string,
): OutsidePrLifecycleSyncResult {
  return {
    state, journalPath, truncated: false, folded: 0, ignored: 0, undated: 0, opened: 0,
    skippedRecorded: 0, recorded: 0, invalid: 0, path,
  };
}

/**
 * The dedup key for first-write-wins: kind, pseudo-session and canonical
 * PR identity — the same content-keyed shape pr-lifecycle runs, so a
 * replayed fold is a no-op even though recordEvent mints fresh row ids.
 */
function dedupKey(kind: string, sessionId: string, repo: string, number: number): string {
  return `${kind}|${sessionId}|${repo.toLowerCase()}#${number}`;
}

function existingKeys(events: readonly TelemetryEvent[]): Set<string> {
  const keys = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'pr.opened' && e.kind !== 'pr.merged' && e.kind !== 'pr.reverted') continue;
    const pr = e.pr;
    if (typeof pr?.repo !== 'string' || typeof pr?.number !== 'number') continue;
    keys.add(dedupKey(e.kind, e.sessionId, pr.repo, pr.number));
  }
  return keys;
}

async function tailOrInjected(
  injected: string | undefined, path: string,
): Promise<LedgerTailRead> {
  if (injected !== undefined) return { state: 'read', text: injected, truncated: false };
  return readLedgerTail(path, OUTSIDE_PR_JOURNAL_TAIL_BYTES);
}

/**
 * Refresh the telemetry PR-lifecycle channel from the outside-PR outcome
 * journal. Runs inside the daemon's outside-pr-telemetry-sync off-tick
 * job; safe to call any time. Never throws: journal problems come back
 * as `state`, an unreadable telemetry journal as
 * `state: 'telemetry-unreadable'` with no writes (dedup is impossible,
 * so appending could double-count), and per-event write failures as
 * `invalid`.
 */
export async function syncOutsidePrLifecycleTelemetry(
  opts: OutsidePrLifecycleSyncOptions = {},
): Promise<OutsidePrLifecycleSyncResult> {
  const nowDate = (opts.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const journalPath = outsidePrOutcomeJournalPath(runsDir);
  const path = metricsFile();
  try {
    const journal = await tailOrInjected(opts.journalText, journalPath);
    if (journal.state !== 'read') return emptyResult(journal.state, journalPath, path);
    if (opts.signal?.aborted) {
      return { ...emptyResult('read', journalPath, path), truncated: journal.truncated };
    }

    const { candidates, folded, ignored, undated, opened } = foldOutsidePrOutcomeJournal(journal.text, nowMs);
    // Optional evidence for the first merge write. Read it before taking
    // the dedup snapshot so no await separates that snapshot from appends.
    const redMaster = candidates.some(({ kind }) => kind === 'pr.merged')
      ? await readLedgerTail(join(runsDir, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES).catch(() => null)
      : null;
    const followUpFixes = redMaster?.state === 'read' ? redMasterFollowUpFixCounts(redMaster.text) : null;

    // First-write-wins needs the journal's existing keys. An unreadable or
    // oversized telemetry journal means dedup cannot be proven — fail
    // closed rather than risk double-counting shipped PRs.
    let seen: Set<string>;
    try {
      seen = existingKeys(readTelemetry());
    } catch {
      return { ...emptyResult('read', journalPath, path), state: 'telemetry-unreadable', truncated: journal.truncated };
    }

    const result: OutsidePrLifecycleSyncResult = {
      ...emptyResult('read', journalPath, path),
      truncated: journal.truncated, folded, ignored, undated, opened,
    };
    for (const candidate of candidates) {
      if (opts.signal?.aborted) break;
      const pr = candidate.pr;
      if (seen.has(dedupKey(candidate.kind, candidate.sessionId, pr.repo, pr.number))) {
        result.skippedRecorded++;
        continue;
      }
      const attribution = {
        sessionId: candidate.sessionId,
        agent: candidate.agent,
        ...(candidate.model !== null ? { model: candidate.model } : {}),
        ts: candidate.ts,
      };
      const fixes = candidate.kind === 'pr.merged'
        ? followUpFixes?.get(`${pr.repo}#${pr.number}`)
        : undefined;
      const prRef = {
        repo: pr.repo,
        number: pr.number,
        ...(pr.deployedToProduction !== undefined ? { deployedToProduction: pr.deployedToProduction } : {}),
        ...(pr.additions !== undefined ? { additions: pr.additions } : {}),
        ...(pr.deletions !== undefined ? { deletions: pr.deletions } : {}),
        ...(pr.files !== undefined ? { files: pr.files } : {}),
        ...(pr.areas !== undefined ? { areas: pr.areas } : {}),
        ...(pr.userFacing !== undefined ? { userFacing: pr.userFacing } : {}),
        ...(pr.ciPassedFirstTry !== undefined ? { ciPassedFirstTry: pr.ciPassedFirstTry } : {}),
        ...(fixes !== undefined ? { followUpFixes: fixes } : {}),
      };
      // The kind literal must narrow per branch for TelemetryInput's
      // discriminated union.
      const input: TelemetryInput = candidate.kind === 'pr.merged'
        ? { ...attribution, kind: 'pr.merged', pr: prRef }
        : candidate.kind === 'pr.reverted'
          ? { ...attribution, kind: 'pr.reverted', pr: prRef }
          : { ...attribution, kind: 'pr.opened', pr: prRef };
      try {
        recordEvent(input);
        seen.add(dedupKey(candidate.kind, candidate.sessionId, pr.repo, pr.number));
        result.recorded++;
      } catch {
        result.invalid++;
      }
    }
    return result;
  } catch {
    return emptyResult('error', journalPath, path);
  }
}
