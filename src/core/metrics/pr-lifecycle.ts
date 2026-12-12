/**
 * pr-lifecycle.ts — the fleet producer for the telemetry PR-lifecycle kinds.
 *
 * `metrics/events.jsonl` carries `pr.opened`/`pr.merged`/`pr.reverted` rows in
 * its event vocabulary, and the scoring, quality and capture feeds all read
 * them — but nothing ever wrote them: `recordEvent`'s only callers were the
 * decide path and the manual `phm metrics record` command, so every PR
 * consumer saw an empty channel. This module closes that gap. On resident
 * daemon ticks (the `pr-telemetry-sync` off-tick job, gated on
 * `foundry.selfImprove`) it folds the tail of the fleet jobs ledger
 * (`<runs>/metrics/jobs.jsonl`) into `pr.merged`/`pr.reverted` telemetry
 * inputs and appends them with `recordEvent`.
 *
 * THE RULES, and why:
 *   - MERGE VERDICTS ONLY. A `pr.merged` row is emitted for a job whose PR
 *     lifecycle reached an authoritative MERGED resolution — the same
 *     dialect the reward feed applies: a terminal phase across
 *     phase|state|outcome|status|result|conclusion, a 'merged' event name
 *     when no phase field resolves, or merged:true, stamped by mergedAt/
 *     merged_at when present and the receipt timestamp otherwise. Closed-
 *     unmerged and still-open jobs produce no row: their merge state is
 *     unknown or negative, not a merge.
 *   - UNAMBIGUOUS CLAIMS ONLY. The PR must be named by exactly one job
 *     across the whole tail — the same `owner/repo#n` claim rule
 *     reward-feed, skill-nudge and outcome-learning apply. A contested or
 *     foreign claim never resolves, so one PR can never credit two
 *     sessions. Batch session ids and node-pool producer rows are a
 *     different dialect and never claim.
 *   - REVERTS ARE RECORDED, NOT HIDDEN. A merge the jobs ledger's revert
 *     receipts or the caller-supplied standing revert set proves did not
 *     hold still emits its `pr.merged` row — the merge commit existed and
 *     reached the default branch — plus a `pr.reverted` row carrying the
 *     recorded revert stamp, or the observation time when only the
 *     standing set proves the revert. Scoring already zeroes quality for
 *     reverted PR keys; hiding the merge would lose the attempt evidence.
 *   - deployedToProduction IS EVIDENCE, NOT A DEFAULT. The fleet's merge
 *     machinery lands PRs only on the repository's default branch (the
 *     sanctioned production ref), so a resolved MERGED verdict is real
 *     deployment evidence and the flag is set true. Nothing else sets it:
 *     a revert row carries no deployment claim, and fields no evidence
 *     records — coverage deltas — stay absent rather than guessed.
 *   - DIFF SIZE IS THE LEDGER'S TOTAL, NOT A SPLIT. Finish rows record
 *     `diff_lines` (numstat additions plus deletions; null when untracked
 *     files make the total unknowable), carried onto pr.merged/pr.reverted
 *     as `diffLines` — the same churn measure the outside-PR channel's
 *     additions+deletions sum records, so significance()'s size term sees
 *     fleet merges instead of reading every one as zero-line. The split
 *     itself is never fabricated by this channel: `diffLines` is emitted
 *     only when a nonnegative integer was actually recorded, latest
 *     measurement wins.
 *   - THE ADDITIONS/DELETIONS SPLIT IS THE MERGE GATE'S OWN RECORD.
 *     The same authority-ledger `merge:landed` tail the risk fold reads
 *     carries each landing's measured diff scope — `files`,
 *     `linesAdded`, `linesDeleted` — which the sync folds through
 *     foldAuthorityLedgerMergeDiff into `pr.additions`/`pr.deletions`,
 *     the numstat split scoring.ts's significance() prefers over the
 *     diffLines total (and the only source of it: the jobs ledger
 *     records no split). `files` stamps from the landing only when the
 *     job's finish rows recorded no diff_files count — recorded
 *     evidence always wins over the fallback. A positive `files` count
 *     is the measured-scope proof: the landing writer defaults the
 *     triple to 0 when the diff measure failed, so `files: 0` means
 *     unmeasured and the whole triple stays absent — unknown stays
 *     unknown, never a fabricated zero. Only positive merge landings
 *     count, on the same row contract as risk; a missing or unreadable
 *     authority ledger withholds the split on every row rather than
 *     blocking the lifecycle rows.
 *   - AREAS ARE THE RECORDED BATCH LABEL. `batch_claim` receipts carry the
 *     dispatcher's own `area` classification — contrib/mac/batcher.py's
 *     area_of, the source directory a task's prompt names most (or the
 *     job-id family fallback) — stamped on every member's claim row, and
 *     batch members publish their own PRs under their member job ids, so
 *     the fold sees it on exactly the jobs whose merges it emits. It rides
 *     onto pr.merged/pr.reverted as `areas`, latest recorded wins like the
 *     diff fields; a null or absent label never clears an earlier one.
 *     Jobs the ledger never batched stay absent here — the outside-PR
 *     channel derives its own `areas` from gh's recorded file paths
 *     (outside-pr-outcomes.ts → outside-pr-lifecycle.ts) through the
 *     same telemetry.ts area vocabulary. Unknown stays unknown:
 *     significance()'s area term then sees real fleet evidence instead of
 *     scoring every merge at the default weight.
 *   - USER-FACING IS THE AREA LABEL'S OWN VERDICT. The same recorded batch
 *     `area` also carries the only surface evidence the ledger holds, so a
 *     label naming a product surface a user touches — the console
 *     (src/web-ui), the terminal UI (src/tui), the editor extension
 *     (src/raycast), the CLI itself (src/cli), the desktop app (desktop),
 *     the site and the published docs — stamps `userFacing: true` onto
 *     pr.merged/pr.reverted, feeding significance()'s largest single term
 *     (+2.5 vs the 0.5 default) instead of scoring every merge at the
 *     default. The classification is deliberately narrow: internal
 *     machinery areas (src/core, src/fleet, scripts, contrib, ci, test),
 *     family:/rebase: labels that name no surface, and jobs with no
 *     recorded area all leave the field absent — an unproven surface is
 *     unknown, never claimed false, because a batch scoped to shared
 *     code can still ship a user-visible change.
 *   - CI FIRST-PASS IS THE MERGE QUEUE'S OWN RECORD. The jobs ledger
 *     carries no CI verdict, but <runs>/metrics/merge-events.jsonl — the
 *     fleet merge observer's journal the router-outcome read already
 *     folds — records each watched PR's check observations, retries,
 *     recuts and the once-per-PR checks_passed boundary. The sync folds
 *     that tail through the same foldMergeEventsCiFirstPass verdict the
 *     router read applies to outcome.ci_first_pass and stamps the
 *     resolved boolean onto pr.merged/pr.reverted as
 *     `ciPassedFirstTry` — the field scoring.ts's quality() (+0.1) and
 *     telemetryQualityBacklogItems' ciNotFirstTry cell already consume.
 *     A recorded check failure reads false even beside a later green
 *     boundary; a checks_passed boundary with complete coverage and no
 *     failures, retries or recuts reads true; absent, cut, unattributed
 *     or unproven evidence leaves the field absent — unknown stays
 *     unknown. An unreadable or missing merge-events ledger withholds
 *     the flag on every row rather than guessing.
 *   - RISK IS THE MERGE GATE'S OWN VERDICT. The authority ledger's
 *     `merge:landed` entries carry the LandingRecord the standing
 *     merge pass wrote at landing time — including `risk`, the
 *     low/medium class the merge gates computed from the landed
 *     diff's path classes (`high` is path-class only and is never
 *     mergeable, so a landed record can only ever record low or
 *     medium). The sync folds the ledger tail into a per-PR risk map
 *     and stamps it onto pr.merged/pr.reverted as `risk`, feeding
 *     significance()'s boldness term (+1 medium vs the 0.3 default)
 *     instead of scoring every merge at the default. Entries count
 *     only as positive merge landings: `revert:landed` rows and
 *     merge:landed rows whose payload says `kind: 'revert'` name the
 *     revert PR, not the shipped change, and malformed, future-dated
 *     or off-contract rows contribute nothing. PRs with no recorded
 *     landing — human merges, closes, and landings outside the
 *     retained tail — keep the field absent: unknown stays unknown,
 *     and a missing or unreadable authority ledger withholds the
 *     field on every row rather than blocking the lifecycle rows.
 *   - REVIEW FINDINGS ARE THE REVIEW GATE'S OWN RECORD.
 *     `<ashlr>/devin/review-signals.jsonl` — the bounded journal
 *     recordDevinReviewSignal appends one v:1 row per fleetDevinReview
 *     gate call to — records each observed head's devin-bot findings
 *     count. The sync folds the tail through the same foldReviewSignals
 *     verdict the router outcome read applies to outcome.review_load —
 *     the latest non-conflicting observation per `owner/repo#n` — and
 *     stamps the recorded count onto pr.merged/pr.reverted as
 *     `reviewFindings`. Only a recorded count stamps: a null
 *     findingsCount (the fetch failed or the gate refused) is unknown,
 *     never zero, and a missing, unreadable or oversized journal
 *     withholds the field on every row rather than blocking the
 *     lifecycle rows.
 *   - FOLLOW-UP FIXES ARE THE BISECT PIPELINE'S OWN RECORD.
 *     `<runs>/metrics/red-master.jsonl` — the merge-throughput pipeline's
 *     incident journal `redMasterRow` appends to — records each
 *     red-default-branch incident's culprit PR and, once the fix lands,
 *     the fix PR and span. The sync folds the tail through
 *     redMasterFollowUpFixCounts — the same last-row-per-incident
 *     contract foldRedMasterRows applies — into a per-PR count of
 *     resolved incidents naming the merge as culprit, and stamps it
 *     onto pr.merged/pr.reverted as `followUpFixes`, the count
 *     quality()'s −0.15-per-fix term (capped −0.5) and the
 *     telemetry-quality backlog's followUpFixes cell consume. Only
 *     resolved incidents count: an open incident is breakage evidence
 *     (the breakage-key fold outcome-learning already consumes), not a
 *     recorded fix, and a culprit the journal never attributes
 *     contributes nothing. The journal carries no repo column, so each
 *     count lands under both of the hub repository's reviewed labels —
 *     the same claim rule redMasterBreakageKeys applies — and a
 *     truncated tail counts only the incidents it still carries:
 *     recorded floors, never fabricated totals. A missing, unreadable
 *     or oversized journal withholds the field on every row rather than
 *     blocking the lifecycle rows.
 *   - pr.opened IS THE PUBLISH RECEIPT'S OWN STAMP. A publish/open row —
 *     the same evidence jobTimelines folds into `openedAt` for the loop
 *     report's opens_per_hour — records when the fleet opened the PR: a
 *     named 'publish'/'published' event or a PUBLISHED/OPEN phase on a
 *     row carrying a pull URL, and never a MERGED/CLOSED-resolved row,
 *     which is merge/close evidence rather than a fresh open. Each job
 *     keeps the earliest stamp per claimed PR and emits one pr.opened
 *     row under the same unambiguous-claim rule merges apply,
 *     independent of whether the merge verdict sits inside the tail —
 *     an opened PR is funnel-top evidence even when its merge lands
 *     later or never does. The row carries repo/number and attribution
 *     only: diff size, areas and deployment are merge-time facts the
 *     open cannot know, so they stay absent.
 *   - FIRST WRITE WINS. `(kind, sessionId, repo#number)` tuples already
 *     in the telemetry journal are never reconsidered, so a sliding tail
 *     cannot rewrite history; `recordEvent` mints fresh row ids, so the
 *     dedup key is content, not id.
 *   - BOUNDED AND BEST-EFFORT. The jobs tail uses the router-outcome 16
 *     MiB bound; syncPrLifecycleTelemetry never throws — ledger problems
 *     come back as `state`, an unreadable telemetry journal fails closed
 *     (no dedup possible means no writes), and per-row write failures are
 *     counted, never raised.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ashlrHome } from '../cloud/store.js';
import { ledgerPath } from '../authority/ledger.js';
import type { MergeRisk } from '../fleet/fleet-types.js';
import { isNodePoolLedgerRow } from '../fleet/jobs-ledger-dialect.js';
import { hasRevertEvidence } from '../fleet/slot-yield.js';
import {
  MERGE_BISECT_TAIL_BYTES, redMasterFollowUpFixCounts, RED_MASTER_JOURNAL_RELATIVE,
} from '../improve/merge-bisect-backlog.js';
import {
  foldMergeEventsCiFirstPass,
  foldReviewSignals,
  readLedgerTail,
  ROUTER_MERGE_EVENTS_LEDGER_RELATIVE,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  ROUTER_REVIEW_SIGNAL_LEDGER_RELATIVE,
  type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';
import {
  firstLedgerString, isPlainRecord, LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS,
  LEDGER_LANE_KEYS, LEDGER_URL_KEYS, parseLedgerTs,
} from './loop.js';
import { REWARD_JOB_ID_PATTERN, REWARD_POOL_PATTERN, REWARD_REPO_PATTERN } from './reward-signal.js';
import {
  metricsFile, prAreaLabel, readTelemetry, recordEvent, userFacingArea,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

const STATE_KEYS = ['phase', 'state', 'outcome', 'status', 'result', 'conclusion'] as const;
// Terminal timestamps belong to the matching verdict. Generic receipt
// timestamps can date any row and independently bound when a verdict
// becomes observable.
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'recordedAt', 'updatedAt'] as const;
const MERGED_AT_KEYS = ['mergedAt', 'merged_at'] as const;
const REVERTED_AT_KEYS = ['revertedAt', 'reverted_at'] as const;

/** Batch session wrappers carry aggregate telemetry. Members have their own job ids. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

const MERGE_STATES: ReadonlySet<string> = new Set(['MERGED']);
// Open evidence mirrors jobTimelines' openedAt rule (src/core/metrics/
// loop.ts): a PUBLISHED or OPEN phase claims the PR was seen open. Any
// MERGED or CLOSED phase anywhere on the row resolves it instead — a
// resolved row is merge/close evidence, never a fresh open claim.
const OPEN_PHASES: ReadonlySet<string> = new Set(['PUBLISHED', 'OPEN']);
const RESOLVED_PHASES: ReadonlySet<string> = new Set(['MERGED', 'CLOSED']);

const MAX_EPOCH_MS = 8_640_000_000_000_000;

/**
 * Prefer a terminal verdict across the phase aliases. With no terminal
 * phase, an observed nonterminal phase still blocks the event fallback —
 * the same resolution the reward feed applies.
 */
function outcomeStateOf(row: Record<string, unknown>): string {
  let observedPhase = false;
  for (const key of STATE_KEYS) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const state = value.trim().toUpperCase();
    if (MERGE_STATES.has(state)) return state;
    if (state !== '' && state !== 'UNKNOWN') observedPhase = true;
  }
  return observedPhase ? '' : firstLedgerString(row, LEDGER_EVENT_KEYS)?.toUpperCase() ?? '';
}

/** The first parseable ISO or epoch-millisecond stamp among the given aliases. */
function timestampOf(row: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'number' && value > 0 && value <= MAX_EPOCH_MS) return value;
    const parsed = parseLedgerTs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

/** `owner/repo#n` (lowercase) for a pull URL; null when the URL is not that shape. */
function pullRequestKey(url: string): string | null {
  const match = GITHUB_PULL_URL.exec(url);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}` : null;
}

function receiptPrKeys(row: Record<string, unknown>): string[] {
  const keys = new Set<string>();
  for (const field of LEDGER_URL_KEYS) {
    const value = row[field];
    const key = typeof value === 'string' ? pullRequestKey(value.trim()) : null;
    if (key !== null) keys.add(key);
  }
  return [...keys];
}

/**
 * The PR keys a row claims as freshly opened, or null. Mirrors
 * jobTimelines' openedAt rule (src/core/metrics/loop.ts): a named
 * 'publish'/'published' event or a PUBLISHED/OPEN phase on a row
 * carrying pull URLs, and never a MERGED/CLOSED-resolved row — a
 * resolved state makes the row merge/close evidence, not a fresh open.
 * Every phase alias is scanned, the same resolution outcomeStateOf
 * applies to merges: a terminal value anywhere vetoes the claim.
 */
function openClaimPrKeys(row: Record<string, unknown>, prKeys: readonly string[]): string[] | null {
  if (prKeys.length === 0) return null;
  let openPhase = false;
  for (const key of STATE_KEYS) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const state = value.trim().toUpperCase();
    if (RESOLVED_PHASES.has(state)) return null;
    if (OPEN_PHASES.has(state)) openPhase = true;
  }
  const named = firstLedgerString(row, LEDGER_EVENT_KEYS);
  if (named !== 'publish' && named !== 'published' && !openPhase) return null;
  return [...prKeys];
}

/** A unique lane label observed on the job's rows; null when none recorded. */
function laneOf(row: Record<string, unknown>): string | null {
  for (const key of LEDGER_LANE_KEYS) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const lane = value.trim();
    if (lane.toLowerCase() !== 'unknown' && REWARD_POOL_PATTERN.test(lane)) return lane;
  }
  return null;
}

/** A recorded model label on the job's rows; null when none recorded. */
function modelOf(row: Record<string, unknown>): string | null {
  const value = row['model'];
  if (typeof value !== 'string') return null;
  const model = value.trim();
  return model === '' || model.length > 500 ? null : model;
}

/** The latest recorded diff_files/diffFiles count on the job's rows. */
function diffFilesOf(row: Record<string, unknown>): number | null {
  for (const key of ['diff_files', 'diffFiles'] as const) {
    const value = row[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  }
  return null;
}

/**
 * The latest recorded diff_lines/diffLines total on the job's rows —
 * numstat additions plus deletions, or null on the row when untracked
 * files made the measurement unknowable. A null never clears an earlier
 * recorded total: it is this receipt's absent measurement, not a
 * retraction.
 */
function diffLinesOf(row: Record<string, unknown>): number | null {
  for (const key of ['diff_lines', 'diffLines'] as const) {
    const value = row[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  }
  return null;
}

/**
 * The recorded area label on the job's rows — dispatchd stamps the shared
 * batch's `area` (batcher.area_of's output: `src/<a>/<b>`, `<top>/<a>`,
 * `test/<a>` or `family:<PFX>`) on each member's `batch_claim` receipt.
 * Latest recorded wins, like the diff fields; the label alphabet and
 * validation live in ./telemetry.js, shared with the outside-PR channel.
 */
function areaOf(row: Record<string, unknown>): string | null {
  return prAreaLabel(row['area']);
}

interface ResolutionMark {
  resolvedMs: number;
  prKeys: string[];
}

function latestResolution(current: ResolutionMark | null, next: ResolutionMark): ResolutionMark {
  if (current === null || next.resolvedMs > current.resolvedMs) return next;
  if (next.resolvedMs < current.resolvedMs) return current;
  // Receipt time controls visibility, not identity. A delayed replay of the
  // same resolution cannot erase earlier PR claims.
  return { ...current, prKeys: [...new Set([...current.prKeys, ...next.prKeys])] };
}

interface PrJobAccum {
  /** Latest merge-resolution row: effective resolution time and its PR keys. */
  merge: ResolutionMark | null;
  /** Latest effective revert per PR or repository, with null for job-wide receipts. */
  reverts: Map<string | null, number>;
  /** Distinct lane/model labels observed on the job's rows — attribution stays honest. */
  lanes: Set<string>;
  models: Set<string>;
  /** Latest recorded PR file count; null stays unknown. */
  diffFiles: number | null;
  /** Latest recorded PR churn total (added+deleted lines); null stays unknown. */
  diffLines: number | null;
  /** Latest recorded batch area label; null stays unknown. */
  area: string | null;
  /** Earliest recorded open stamp per claimed PR key; empty when none recorded. */
  opened: Map<string, number>;
}

function newAccum(): PrJobAccum {
  return { merge: null, reverts: new Map(), lanes: new Set(), models: new Set(), diffFiles: null, diffLines: null, area: null, opened: new Map() };
}

/**
 * The standing revert-set join, identical to the reward feed's: a merge
 * whose `owner/repo#n` key stands in the supplied set counts as reverted —
 * git-history, outcome-ledger, cloud-task, scan-ledger, post-merge and
 * authority-ledger reverts the jobs
 * ledger never spelled. Absent, empty or unmatched keys change nothing, and
 * a contested or foreign claim never resolves.
 */
function standingReverted(
  id: string,
  key: string,
  claims: ReadonlyMap<string, ReadonlySet<string>>,
  keys: ReadonlySet<string> | null | undefined,
): boolean {
  if (keys === null || keys === undefined || !keys.has(key)) return false;
  const claimants = claims.get(key);
  return claimants?.size === 1 && claimants.has(id);
}

export interface PrLifecycleCandidate {
  kind: 'pr.opened' | 'pr.merged' | 'pr.reverted';
  sessionId: string;
  agent: string;
  model?: string;
  ts: string;
  pr: {
    repo: string;
    number: number;
    deployedToProduction?: boolean;
    files?: number;
    diffLines?: number;
    additions?: number;
    deletions?: number;
    areas?: string[];
    userFacing?: boolean;
    ciPassedFirstTry?: boolean;
    reviewFindings?: number;
    followUpFixes?: number;
    risk?: MergeRisk;
  };
}

/**
 * The merge-gate risk class each landed PR recorded — folded from the
 * authority ledger's `merge:landed` tail into `owner/repo#n` (lowercase)
 * → MergeRisk. Only positive merge landings count: the entry kind must
 * be `merge:landed` and the LandingRecord payload must say
 * `kind: 'merge'` — `revert:landed` rows and merge:landed rows carrying
 * a revert payload name the revert PR, never the shipped change.
 * `risk` must be one of the recorded MergeRisk values ('low' | 'medium';
 * 'high' is path-class only and is never mergeable, so no landed record
 * can carry it), `repo` must match the bounded repo-label shape and
 * `prNumber` must be a positive safe integer; the entry's own `at` must
 * parse and not postdate `throughMs`. A later row for the same PR wins —
 * append order is landing order. Malformed lines and off-contract rows
 * are skipped, never partially trusted; the fold never throws.
 */
export function foldAuthorityLedgerMergeRisk(
  text: string, throughMs: number,
): Map<string, MergeRisk> {
  const risks = new Map<string, MergeRisk>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch { continue; }
    if (!isPlainRecord(entry) || entry['kind'] !== 'merge:landed') continue;
    const at = parseLedgerTs(entry['at']);
    if (at === null || at > throughMs) continue;
    const data = entry['data'];
    if (!isPlainRecord(data) || data['kind'] !== 'merge') continue;
    const risk = data['risk'];
    if (risk !== 'low' && risk !== 'medium') continue;
    const repo = data['repo'];
    if (typeof repo !== 'string' || !REWARD_REPO_PATTERN.test(repo)) continue;
    const prNumber = data['prNumber'];
    if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber < 1) continue;
    risks.set(`${repo.toLowerCase()}#${prNumber}`, risk);
  }
  return risks;
}

/** The merge gate's measured diff triple for one landed PR. */
export interface MergeLandingDiff {
  files: number;
  additions: number;
  deletions: number;
}

/**
 * The diff size each landed PR's merge gate measured — folded from the
 * same authority-ledger `merge:landed` tail foldAuthorityLedgerMergeRisk
 * reads, into `owner/repo#n` (lowercase) → {files, additions, deletions}.
 * The LandingRecord's `files`/`linesAdded`/`linesDeleted` are the scope
 * measurement the merge pass ran on the landed diff — the same numstat
 * additions/deletions split the telemetry schema's `additions`/
 * `deletions` fields and scoring.ts's significance() churn term consume,
 * which the jobs ledger never records (its finish rows carry only the
 * diff_files count and diff_lines total).
 *
 * MEASURED OR NOTHING. The landing writer defaults all three fields to 0
 * when measureAutoMergeDiffScope returned !ok — an unmeasured scope is
 * indistinguishable from a real zero-churn landing on the record alone.
 * `files` is the proof: a parsed scope always names at least one changed
 * file (empty diffs fail the measure), so a positive `files` count means
 * the triple was measured and `linesAdded`/`linesDeleted` are real values
 * — including a recorded 0 on a mode-only or pure-deletion landing. A
 * row whose `files` is absent, non-integer or below 1, or whose line
 * counts are missing or negative, contributes nothing: unknown stays
 * unknown, never a fabricated zero.
 *
 * The row contract mirrors the risk fold exactly — `merge:landed` entry
 * kind, `data.kind: 'merge'` (revert payloads name the revert PR, never
 * the shipped change), the bounded repo-label shape, a positive
 * prNumber, and an `at` that parses and does not postdate `throughMs`.
 * Risk validity is deliberately NOT required here: the diff triple is
 * independent evidence of what landed, so a landing whose risk field is
 * off-contract still stamps its measured size. A later row for the same
 * PR wins — append order is landing order. Malformed lines and
 * off-contract rows are skipped, never partially trusted; the fold never
 * throws.
 */
export function foldAuthorityLedgerMergeDiff(
  text: string, throughMs: number,
): Map<string, MergeLandingDiff> {
  const diffs = new Map<string, MergeLandingDiff>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch { continue; }
    if (!isPlainRecord(entry) || entry['kind'] !== 'merge:landed') continue;
    const at = parseLedgerTs(entry['at']);
    if (at === null || at > throughMs) continue;
    const data = entry['data'];
    if (!isPlainRecord(data) || data['kind'] !== 'merge') continue;
    const repo = data['repo'];
    if (typeof repo !== 'string' || !REWARD_REPO_PATTERN.test(repo)) continue;
    const prNumber = data['prNumber'];
    if (typeof prNumber !== 'number' || !Number.isSafeInteger(prNumber) || prNumber < 1) continue;
    const files = data['files'];
    if (typeof files !== 'number' || !Number.isSafeInteger(files) || files < 1) continue;
    const additions = data['linesAdded'];
    const deletions = data['linesDeleted'];
    if (typeof additions !== 'number' || !Number.isSafeInteger(additions) || additions < 0) continue;
    if (typeof deletions !== 'number' || !Number.isSafeInteger(deletions) || deletions < 0) continue;
    diffs.set(`${repo.toLowerCase()}#${prNumber}`, { files, additions, deletions });
  }
  return diffs;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Fold jobs.jsonl text into pr.opened/pr.merged/pr.reverted telemetry
 * inputs — one open row per publish/open receipt with an unambiguous
 * single-PR claim, one merge row per resolved merge, plus a revert row
 * when revert evidence proves the merge did not hold. Pure; never
 * throws. Future-dated verdicts and receipts contribute nothing.
 *
 * `revertedPrKeys` is the caller-resolved standing revert set (`owner/repo#n`
 * keys from the outcome ledger, cloud tasks, the revert-outcomes scan,
 * post-merge observations and the authority ledger's revert:landed
 * evidence — the same set reward-feed and skill-nudge consume). When supplied, a merge
 * whose key stands in the set emits its revert row; absent or unmatched
 * keys change nothing.
 *
 * `ciFirstPass` is the caller-folded per-PR CI first-pass verdict map
 * (`owner/repo#n` → boolean, foldMergeEventsCiFirstPass's output over the
 * merge-events ledger). Only resolved verdicts stamp
 * `pr.ciPassedFirstTry`; PRs absent from the map keep the field unset —
 * unknown stays unknown.
 *
 * `mergeRisk` is the caller-folded per-PR merge-gate risk map
 * (`owner/repo#n` → MergeRisk, foldAuthorityLedgerMergeRisk's output over
 * the authority ledger). Only recorded landings stamp `pr.risk`; PRs
 * absent from the map keep the field unset — a merge the ledger never
 * recorded (human merges, landings outside the retained tail) stays
 * unknown rather than scored at a guessed class.
 *
 * `reviewFindings` is the caller-folded per-PR Devin review-gate findings
 * map (`owner/repo#n` → count, the sync's foldReviewSignals-derived map
 * over the review-signals journal). Only a recorded count stamps
 * `pr.reviewFindings` — including a recorded zero, which is real
 * evidence the gate ran and found nothing; PRs absent from the map keep
 * the field unset — an unobserved or fetch-failed review stays unknown
 * rather than counted as clean.
 *
 * `mergeDiff` is the caller-folded per-PR merge-gate diff map
 * (`owner/repo#n` → {files, additions, deletions},
 * foldAuthorityLedgerMergeDiff's output over the authority ledger). Only
 * measured landings stamp `pr.additions`/`pr.deletions` — the numstat
 * split the jobs ledger never records — and `pr.files` only when the
 * job's own finish rows recorded no diff_files count (the landing's
 * measured count fills the gap, never overrides recorded evidence).
 * PRs absent from the map keep every field unset — a merge the ledger
 * never recorded, or one whose scope measurement failed, stays unknown
 * rather than scored at a guessed size.
 *
 * `followUpFixes` is the caller-folded per-PR fix count map
 * (`owner/repo#n` → count, redMasterFollowUpFixCounts's output over the
 * red-master incident journal). Only recorded counts stamp
 * `pr.followUpFixes` — each resolved incident naming the merge as
 * culprit is one recorded follow-up fix; PRs absent from the map keep
 * the field unset — a merge the journal never blamed, or one whose
 * incidents are still open, stays unknown rather than counted.
 */
export function foldJobsLedgerPrLifecycle(
  text: string, nowMs: number, revertedPrKeys?: ReadonlySet<string> | null,
  ciFirstPass?: ReadonlyMap<string, boolean> | null,
  mergeRisk?: ReadonlyMap<string, MergeRisk> | null,
  reviewFindings?: ReadonlyMap<string, number> | null,
  mergeDiff?: ReadonlyMap<string, MergeLandingDiff> | null,
  followUpFixes?: ReadonlyMap<string, number> | null,
): { candidates: PrLifecycleCandidate[]; folded: number; ambiguous: number; opened: number } {
  const jobs = new Map<string, PrJobAccum>();
  // Canonical PR key -> claiming job ids, collected for every row that
  // names a pull URL — the same unambiguous-claim evidence pass the reward
  // feed, skill-nudge and outcome-learning run, so a contested or foreign
  // URL never resolves. Node-pool producer rows are a different dialect
  // and batch session ids are infrastructure: neither ever claims.
  const claims = new Map<string, Set<string>>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isPlainRecord(parsed)) continue;
      row = parsed;
    } catch { continue; }
    if (row['launched'] === false) continue;
    const id = firstLedgerString(row, LEDGER_JOB_KEYS);
    if (id === null || id.startsWith(BATCH_SESSION_PREFIX) || isNodePoolLedgerRow(row)) continue;
    const state = outcomeStateOf(row);
    const isMerge = row['merged'] === true || MERGE_STATES.has(state);
    const resolvedAt = isMerge ? timestampOf(row, MERGED_AT_KEYS) : null;
    const at = timestampOf(row, TS_KEYS) ?? resolvedAt;
    const explicitRevertMs = timestampOf(row, REVERTED_AT_KEYS);
    const receiptAt = at ?? explicitRevertMs;
    if (receiptAt !== null && receiptAt > nowMs) continue;
    // A future verdict cannot establish PR ownership or supply other evidence yet.
    if (resolvedAt !== null && resolvedAt > nowMs) continue;
    const prKeys = receiptPrKeys(row);
    for (const key of prKeys) {
      const set = claims.get(key) ?? new Set<string>();
      set.add(id);
      claims.set(key, set);
    }
    if (!REWARD_JOB_ID_PATTERN.test(id)) continue;
    if (receiptAt === null) continue;
    let acc = jobs.get(id);
    if (!acc) {
      acc = newAccum();
      jobs.set(id, acc);
    }
    const lane = laneOf(row);
    if (lane !== null) acc.lanes.add(lane);
    const model = modelOf(row);
    if (model !== null) acc.models.add(model);
    const files = diffFilesOf(row);
    if (files !== null) acc.diffFiles = files;
    const lines = diffLinesOf(row);
    if (lines !== null) acc.diffLines = lines;
    const area = areaOf(row);
    if (area !== null) acc.area = area;
    const revertedAtMs = explicitRevertMs ?? (hasRevertEvidence(row) ? at : null);
    if (revertedAtMs !== null && revertedAtMs <= nowMs) {
      const repo = repoLabelOf(row, prKeys);
      const pr = prKeys.length === 1 ? prKeys[0]! : null;
      const repoLabel = row['repo'];
      const repoOmitted = repoLabel == null || (typeof repoLabel === 'string' && repoLabel.trim() === '');
      if (pr !== null || (firstLedgerString(row, LEDGER_URL_KEYS) === null
          && (typeof repo === 'string' || repoOmitted))) {
        const key = pr ?? repo ?? null;
        acc.reverts.set(key, Math.max(acc.reverts.get(key) ?? 0, revertedAtMs));
      }
    }
    if (at === null) continue;
    const openedKeys = openClaimPrKeys(row, prKeys);
    if (openedKeys !== null) {
      for (const key of openedKeys) {
        const prev = acc.opened.get(key);
        if (prev === undefined || at < prev) acc.opened.set(key, at);
      }
    }
    if (isMerge) {
      acc.merge = latestResolution(acc.merge, {
        resolvedMs: resolvedAt ?? at, prKeys,
      });
    }
  }
  const candidates: PrLifecycleCandidate[] = [];
  let folded = 0;
  let ambiguous = 0;
  let opened = 0;
  for (const [id, acc] of jobs) {
    const agent = acc.lanes.size === 1 ? [...acc.lanes][0]! : 'unknown';
    const model = acc.models.size === 1 ? [...acc.models][0]! : undefined;
    const attribution = {
      sessionId: id, agent,
      ...(model !== undefined ? { model } : {}),
    };
    // pr.opened rows are independent of merge resolution: an opened PR is
    // funnel-top evidence even when its merge verdict sits outside the
    // tail or never lands. The same unambiguous-claim and key-parse rules
    // merges apply; contested or malformed claims simply never emit.
    for (const [key, openedMs] of acc.opened) {
      const claimants = claims.get(key);
      if (claimants === undefined || claimants.size !== 1 || !claimants.has(id)) continue;
      const hash = key.lastIndexOf('#');
      const oRepo = key.slice(0, hash);
      const oNumber = Number(key.slice(hash + 1));
      if (!Number.isSafeInteger(oNumber) || oNumber < 1) continue;
      opened++;
      candidates.push({
        ...attribution, kind: 'pr.opened', ts: iso(openedMs),
        pr: { repo: oRepo, number: oNumber },
      });
    }
    const merge = acc.merge;
    if (merge === null) continue;
    folded++;
    const key = merge.prKeys.length === 1 ? merge.prKeys[0]! : null;
    if (key === null) { ambiguous++; continue; }
    const claimants = claims.get(key);
    if (claimants === undefined || claimants.size !== 1 || !claimants.has(id)) { ambiguous++; continue; }
    const hash = key.lastIndexOf('#');
    const repo = key.slice(0, hash);
    const number = Number(key.slice(hash + 1));
    if (!Number.isSafeInteger(number) || number < 1) { ambiguous++; continue; }
    const ciFirstTry = ciFirstPass?.get(key) ?? null;
    const risk = mergeRisk?.get(key) ?? null;
    const findings = reviewFindings?.get(key) ?? null;
    const diffSize = mergeDiff?.get(key) ?? null;
    const fixes = followUpFixes?.get(key) ?? null;
    const base = {
      ...attribution,
      pr: {
        repo, number,
        ...(ciFirstTry !== null ? { ciPassedFirstTry: ciFirstTry } : {}),
        ...(findings !== null ? { reviewFindings: findings } : {}),
        ...(fixes !== null ? { followUpFixes: fixes } : {}),
        ...(risk !== null ? { risk } : {}),
        ...(diffSize !== null ? { additions: diffSize.additions, deletions: diffSize.deletions } : {}),
        ...(acc.diffFiles !== null ? { files: acc.diffFiles } : diffSize !== null ? { files: diffSize.files } : {}),
        ...(acc.diffLines !== null ? { diffLines: acc.diffLines } : {}),
        ...(acc.area !== null ? { areas: [acc.area] } : {}),
        ...(acc.area !== null && userFacingArea(acc.area) ? { userFacing: true } : {}),
      },
    };
    candidates.push({
      ...base, kind: 'pr.merged', ts: iso(merge.resolvedMs),
      pr: { ...base.pr, deployedToProduction: true },
    });
    const revertedAt = Math.max(
      acc.reverts.get(null) ?? Number.NEGATIVE_INFINITY,
      acc.reverts.get(key) ?? Number.NEGATIVE_INFINITY,
      acc.reverts.get(repo) ?? Number.NEGATIVE_INFINITY,
    );
    const standing = standingReverted(id, key, claims, revertedPrKeys);
    if (standing || merge.resolvedMs <= revertedAt) {
      // A ledger-stamped revert carries its recorded time; a standing-set
      // proof with no ledger stamp is observed now — the honest bound.
      const ts = revertedAt > merge.resolvedMs ? iso(revertedAt) : iso(nowMs);
      candidates.push({ ...base, kind: 'pr.reverted', ts, pr: { ...base.pr } });
    }
  }
  return { candidates, folded, ambiguous, opened };
}

/**
 * A unique PR repository takes precedence over the receipt's repo label —
 * the same resolution the reward feed's repoOf applies: conflicting PR
 * repos resolve null, a single canonical repo wins, and only a
 * pattern-valid receipt repo is observed (lowercased).
 */
function repoLabelOf(row: Record<string, unknown>, prKeys: readonly string[]): string | null | undefined {
  const repos = new Set(prKeys.map((key) => key.slice(0, key.lastIndexOf('#')))
    .filter((repo) => REWARD_REPO_PATTERN.test(repo)));
  if (repos.size > 1) return null;
  if (repos.size === 1) return [...repos][0];
  const repo = firstLedgerString(row, ['repo']);
  return repo !== null && REWARD_REPO_PATTERN.test(repo) ? repo.toLowerCase() : undefined;
}

export interface PrLifecycleSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as router outcomes). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  /**
   * Injected merge-events ledger tail text; skips the merge-events.jsonl
   * read when set. A missing, unreadable or oversized merge-events tail
   * withholds `ciPassedFirstTry` on every row — the flag stays unknown
   * rather than guessed, and pr lifecycle rows still emit.
   */
  mergeEventsText?: string;
  /**
   * Injected authority-ledger tail text; skips the ledger.jsonl read when
   * set. A missing, unreadable or oversized authority-ledger tail
   * withholds `risk` on every row — the field stays unknown rather than
   * guessed, and pr lifecycle rows still emit. Truncation only loses the
   * oldest landings, so retained rows still stamp their recorded class.
   */
  authorityLedgerText?: string;
  /**
   * Injected review-signals journal tail text; skips the
   * `<ashlr>/devin/review-signals.jsonl` read when set. A missing,
   * unreadable or oversized journal tail withholds `reviewFindings` on
   * every row — the field stays unknown rather than guessed, and pr
   * lifecycle rows still emit.
   */
  reviewSignalsText?: string;
  /**
   * Injected red-master incident journal tail text; skips the
   * `<runs>/metrics/red-master.jsonl` read when set. A missing,
   * unreadable or oversized journal tail withholds `followUpFixes` on
   * every row — the field stays unknown rather than guessed, and pr
   * lifecycle rows still emit.
   */
  redMasterText?: string;
  /**
   * Standing revert keys (`owner/repo#n`) the caller resolved from the
   * outcome ledger, cloud tasks, the revert-outcomes scan ledger,
   * post-merge observations and the authority ledger's revert:landed
   * evidence — the same set reward-feed and skill-nudge consume. A merge
   * whose key stands in the set emits its pr.reverted row; absent or
   * unmatched keys change nothing.
   */
  revertedPrKeys?: ReadonlySet<string> | null;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface PrLifecycleSyncResult {
  /** Health of the jobs-ledger tail; only 'read' can produce rows. */
  state: LedgerReadState | 'error' | 'telemetry-unreadable';
  jobsPath: string;
  /** True when the jobs tail dropped older bytes — some merges may be out of window. */
  truncated: boolean;
  /** Jobs with a resolved merge verdict in the tail. */
  folded: number;
  /** Merges withheld because the PR claim was missing, contested or malformed. */
  ambiguous: number;
  /** pr.opened candidates the fold produced from publish/open receipts. */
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
  state: PrLifecycleSyncResult['state'], jobsPath: string, path: string,
): PrLifecycleSyncResult {
  return {
    state, jobsPath, truncated: false, folded: 0, ambiguous: 0, opened: 0,
    skippedRecorded: 0, recorded: 0, invalid: 0, path,
  };
}

/**
 * The dedup key for first-write-wins: kind, session and canonical PR
 * identity. `recordEvent` mints fresh row ids, so content — not id — is
 * what makes a replayed fold a no-op.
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
  injected: string | undefined, path: string, maxBytes?: number,
): Promise<LedgerTailRead> {
  if (injected !== undefined) return { state: 'read', text: injected, truncated: false };
  return maxBytes === undefined ? readLedgerTail(path) : readLedgerTail(path, maxBytes);
}

/**
 * The per-PR Devin review-gate findings counts the lifecycle rows stamp —
 * foldReviewSignals' latest non-conflicting observation per
 * `owner/repo#n`, keeping only observations that recorded a findings
 * count. A null count — the fetch failed or the gate refused — is
 * unknown, never zero, so it contributes no map entry; a recorded zero
 * is real evidence the gate ran and found nothing and does stamp.
 */
function foldReviewSignalFindings(text: string): Map<string, number> {
  const findings = new Map<string, number>();
  for (const [key, evidence] of foldReviewSignals(text)) {
    if (evidence.findings !== null) findings.set(key, evidence.findings);
  }
  return findings;
}

/**
 * Refresh the telemetry PR-lifecycle channel from the fleet jobs ledger.
 * Runs inside the daemon's pr-telemetry-sync off-tick job; safe to call any
 * time. Never throws: ledger problems come back as `state`, an unreadable
 * telemetry journal as `state: 'telemetry-unreadable'` with no writes
 * (dedup is impossible, so appending could double-count), and per-event
 * write failures as `invalid`.
 */
export async function syncPrLifecycleTelemetry(
  opts: PrLifecycleSyncOptions = {},
): Promise<PrLifecycleSyncResult> {
  const nowDate = (opts.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const path = metricsFile();
  try {
    const jobs = await tailOrInjected(opts.jobsText, jobsPath);
    if (jobs.state !== 'read') return emptyResult(jobs.state, jobsPath, path);
    if (opts.signal?.aborted) {
      return { ...emptyResult('read', jobsPath, path), truncated: jobs.truncated };
    }

    // First-write-wins needs the journal's existing keys. An unreadable or
    // oversized journal means dedup cannot be proven — fail closed rather
    // than risk double-counting shipped PRs.
    let seen: Set<string>;
    try {
      seen = existingKeys(readTelemetry());
    } catch {
      return { ...emptyResult('read', jobsPath, path), state: 'telemetry-unreadable', truncated: jobs.truncated };
    }

    // The merge-events tail is additive evidence: only a 'read' state
    // produces verdicts, and every other state — missing, unreadable,
    // not-file — withholds ciPassedFirstTry rather than blocking the
    // lifecycle rows the jobs ledger already proved.
    const mergeEvents = await tailOrInjected(
      opts.mergeEventsText, join(runsDir, ROUTER_MERGE_EVENTS_LEDGER_RELATIVE),
    );
    const ciFirstPass = mergeEvents.state === 'read'
      ? foldMergeEventsCiFirstPass(mergeEvents.text, {
        truncated: mergeEvents.truncated, throughMs: nowMs,
      })
      : null;

    // The authority-ledger tail is additive evidence on the same terms:
    // only a 'read' state produces risk verdicts, and every other state —
    // missing, unreadable, not-file — withholds `risk` rather than
    // blocking the lifecycle rows the jobs ledger already proved.
    const authorityLedger = await tailOrInjected(opts.authorityLedgerText, ledgerPath());
    const mergeRisk = authorityLedger.state === 'read'
      ? foldAuthorityLedgerMergeRisk(authorityLedger.text, nowMs)
      : null;
    // The same authority tail carries the merge gate's measured diff
    // triple — a second fold over the identical rows, withheld on the
    // same terms as risk: only a 'read' state produces sizes.
    const mergeDiff = authorityLedger.state === 'read'
      ? foldAuthorityLedgerMergeDiff(authorityLedger.text, nowMs)
      : null;

    // The review-signals journal is additive evidence on the same terms:
    // only a 'read' state produces findings counts, and every other
    // state — missing, unreadable, not-file — withholds reviewFindings
    // rather than blocking the lifecycle rows the jobs ledger already
    // proved. The journal lives under the ASHLR home root, not runsDir —
    // the same root the router outcome read resolves it under.
    const reviewSignals = await tailOrInjected(
      opts.reviewSignalsText, join(ashlrHome(), ROUTER_REVIEW_SIGNAL_LEDGER_RELATIVE),
    );
    const reviewFindings = reviewSignals.state === 'read'
      ? foldReviewSignalFindings(reviewSignals.text)
      : null;

    // The red-master incident journal is additive evidence on the same
    // terms: only a 'read' state produces fix counts, and every other
    // state — missing, unreadable, not-file — withholds followUpFixes
    // rather than blocking the lifecycle rows the jobs ledger already
    // proved. It lives under runsDir beside jobs.jsonl at the
    // merge-bisect feeds' own 4 MiB tail bound.
    const redMaster = await tailOrInjected(
      opts.redMasterText, join(runsDir, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES,
    );
    const followUpFixes = redMaster.state === 'read'
      ? redMasterFollowUpFixCounts(redMaster.text)
      : null;

    const { candidates, folded, ambiguous, opened } = foldJobsLedgerPrLifecycle(
      jobs.text, nowMs, opts.revertedPrKeys, ciFirstPass, mergeRisk, reviewFindings, mergeDiff, followUpFixes,
    );
    const result: PrLifecycleSyncResult = {
      ...emptyResult('read', jobsPath, path),
      truncated: jobs.truncated, folded, ambiguous, opened,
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
        ...(candidate.model !== undefined ? { model: candidate.model } : {}),
        ts: candidate.ts,
      };
      const prRef = {
        repo: pr.repo,
        number: pr.number,
        ...(pr.deployedToProduction !== undefined ? { deployedToProduction: pr.deployedToProduction } : {}),
        ...(pr.files !== undefined ? { files: pr.files } : {}),
        ...(pr.diffLines !== undefined ? { diffLines: pr.diffLines } : {}),
        ...(pr.additions !== undefined ? { additions: pr.additions } : {}),
        ...(pr.deletions !== undefined ? { deletions: pr.deletions } : {}),
        ...(pr.areas !== undefined ? { areas: pr.areas } : {}),
        ...(pr.userFacing !== undefined ? { userFacing: pr.userFacing } : {}),
        ...(pr.ciPassedFirstTry !== undefined ? { ciPassedFirstTry: pr.ciPassedFirstTry } : {}),
        ...(pr.reviewFindings !== undefined ? { reviewFindings: pr.reviewFindings } : {}),
        ...(pr.followUpFixes !== undefined ? { followUpFixes: pr.followUpFixes } : {}),
        ...(pr.risk !== undefined ? { risk: pr.risk } : {}),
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
    return emptyResult('error', jobsPath, path);
  }
}
