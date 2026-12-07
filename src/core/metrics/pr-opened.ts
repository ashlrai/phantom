/**
 * pr-opened.ts — the telemetry producer for the pr.opened kind.
 *
 * `metrics/events.jsonl` carries `pr.opened`/`pr.merged`/`pr.reverted`
 * rows in its event vocabulary, and pr-lifecycle.ts /
 * outside-pr-lifecycle.ts already fill the merge and revert halves —
 * but pr.opened stayed producer-less: the scoring rollup could see when
 * a PR merged yet never when it opened, so open→merge latency was
 * unmeasurable. This module closes that gap on the same self-improvement
 * cadence (the `pr-opened-telemetry-sync` off-tick job, gated on
 * `foundry.selfImprove`), folding BOTH recorded open-evidence channels
 * into pr.opened telemetry inputs.
 *
 * THE EVIDENCE, and why it is honest:
 *   - FLEET PUBLISH/OPEN RECEIPTS. metrics/loop.ts's jobTimelines already
 *     derives each job's openedAt from jobs.jsonl and loop-stages.ts
 *     spends it on the finished_to_pr / pr_to_merged stage gaps — the
 *     fleet's own convention is that a publish receipt's timestamp IS the
 *     recorded open stamp. This fold applies the same rule: a row naming
 *     a pull URL whose phase is not a resolution (MERGED/CLOSED) and
 *     whose event is 'publish' — named, 'published'-normalized, or
 *     inferred from a PUBLISHED phase — or whose phase reads OPEN,
 *     supplies the open stamp; the earliest such stamp per job wins.
 *   - OUTSIDE GH createdAt. The outside-PR outcome journal
 *     (`<runs>/metrics/outside-pr-outcomes.jsonl`) records gh's own
 *     createdAt — the PR's open timestamp — on every merged outcome row
 *     and every closed-without-merge row. Closed PRs opened too, so both
 *     row kinds feed the channel; the earliest recorded createdAt per
 *     `owner/repo#n` wins.
 *
 * THE RULES, and why:
 *   - UNAMBIGUOUS CLAIMS ONLY, SAME AS MERGE. A fleet open emits only
 *     when its PR key is claimed by exactly one job across the whole
 *     jobs tail — the same `owner/repo#n` claim rule pr-lifecycle,
 *     reward-feed and outcome-learning apply; batch session ids and
 *     node-pool producer rows never claim.
 *   - ATTRIBUTION IS RECORDED, NOT GUESSED. Fleet candidates carry the
 *     job's single observed lane as agent (unknown on conflict) and its
 *     single observed model when one exists; outside candidates carry
 *     the journal's recorded agent slug or 'unknown' — gh records no
 *     model so none is emitted.
 *   - OPEN-TIME FIELDS STAY UNKNOWN. Diff size, CI verdict, reviews and
 *     the deployment flag are merge-frozen or later evidence — none is
 *     known at open, so the emitted pr ref carries only repo and number.
 *   - FIRST WRITE WINS. `(kind, sessionId, repo#number)` tuples already
 *     in the telemetry journal are never reconsidered; `recordEvent`
 *     mints fresh row ids, so the dedup key is content, not id.
 *   - BOUNDED AND BEST-EFFORT. The jobs tail uses the router-outcome
 *     16 MiB bound and the outside journal the same 8 MiB cap its merge
 *     producer applies; syncPrOpenedTelemetry never throws — source
 *     problems come back as per-source `state`, an unreadable telemetry
 *     journal fails closed (no dedup possible means no writes), and
 *     per-row write failures are counted, never raised.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isNodePoolLedgerRow } from '../fleet/jobs-ledger-dialect.js';
import {
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
} from '../fleet/outside-pr-outcome-ledger.js';
import {
  readLedgerTail, tailTruncated,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';
import {
  firstLedgerString, isPlainRecord,
  LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS, LEDGER_LANE_KEYS, LEDGER_URL_KEYS,
  parseLedgerTs,
} from './loop.js';
import { REWARD_JOB_ID_PATTERN, REWARD_POOL_PATTERN } from './reward-signal.js';
import {
  metricsFile, readTelemetry, recordEvent,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/**
 * The jobs-ledger dialect this fold shares with metrics/loop.ts's
 * jobTimelines — the module whose openedAt this producer emits. Phase
 * aliases in loop.ts's order (state first), the full timestamp field
 * set eventTs scans for non-terminal rows (mergedAt/closedAt included —
 * an unresolved row carrying one is contradictory evidence, not an open
 * stamp, but the field order stays identical so both folds read the
 * same receipt clock), and the named-event-then-phase inference.
 */
const PHASE_KEYS = ['state', 'outcome', 'status', 'phase', 'result', 'conclusion'] as const;
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;
/** Claim-gate stamps add the revert receipt clocks pr-lifecycle's receiptAt covers. */
const CLAIM_TS_KEYS = [...TS_KEYS, 'revertedAt', 'reverted_at'] as const;

/** Batch session wrappers carry aggregate telemetry. Members have their own job ids. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

const MAX_EPOCH_MS = 8_640_000_000_000_000;

/**
 * Journal tail bound — the same 8 MiB cap outside-pr-lifecycle's dedup
 * read uses, defined locally for the same reason: importing the sync
 * module would pull the gh/secrets producer chain into the daemon's
 * metrics import graph.
 */
const OUTSIDE_PR_JOURNAL_TAIL_BYTES = 8 * 1024 * 1024;

/**
 * Future-stamp skew allowance for gh's createdAt (GitHub's clock) against
 * the local clock — the same bound outside-pr-lifecycle applies to
 * mergedAt. A PR stamped slightly ahead still lands; one stamped beyond
 * the skew is corrupt evidence and waits for a later pass.
 */
const CREATED_AT_FUTURE_SKEW_MS = 60_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** First non-empty phase-alias value, uppercased — loop.ts stateOf's dialect. */
function stateOf(row: Record<string, unknown>): string {
  return (firstLedgerString(row, PHASE_KEYS) ?? '').toUpperCase();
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

/**
 * The row's lifecycle event in ledger vocabulary — loop.ts ledgerEvent's
 * dialect: a named event|type|kind wins ('published' normalizes to
 * 'publish'); with none, PUBLISHED infers 'publish' and
 * MERGED/CLOSED/OPEN infer 'outcome'; anything else is null.
 */
function ledgerEventOf(row: Record<string, unknown>, state: string): string | null {
  const named = firstLedgerString(row, LEDGER_EVENT_KEYS);
  if (named !== null) return named === 'published' ? 'publish' : named;
  if (state === 'PUBLISHED') return 'publish';
  if (state === 'MERGED' || state === 'CLOSED' || state === 'OPEN') return 'outcome';
  return null;
}

/** `owner/repo#n` (lowercase) for a pull URL; null when the URL is not that shape. */
function pullRequestKey(url: string): string | null {
  const match = GITHUB_PULL_URL.exec(url);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}` : null;
}

/** Every distinct PR key the row's link fields name — pr-lifecycle's claim dialect. */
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
 * jobTimelines' open-claim predicate, verbatim: the row names a pull URL,
 * its phase is not a resolution, and its event is a publish (named or
 * PUBLISHED-inferred) or its phase reads OPEN. The receipt's own stamp —
 * checked by the caller — is the recorded open time.
 */
function isOpenReceipt(state: string, event: string | null, prKeys: readonly string[]): boolean {
  if (prKeys.length === 0) return false;
  const resolved = state === 'MERGED' || state === 'CLOSED';
  return !resolved && (event === 'publish' || state === 'PUBLISHED' || state === 'OPEN');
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

interface OpenMark {
  openedMs: number;
  prKeys: string[];
}

/** Earliest open stamp wins; a same-stamp replay unions the receipt's PR keys. */
function earliestOpen(current: OpenMark | null, next: OpenMark): OpenMark {
  if (current === null || next.openedMs < current.openedMs) return next;
  if (next.openedMs > current.openedMs) return current;
  return { ...current, prKeys: [...new Set([...current.prKeys, ...next.prKeys])] };
}

interface OpenJobAccum {
  /** Earliest open receipt: its stamp and the PR keys that receipt named. */
  open: OpenMark | null;
  /** Distinct lane/model labels observed on the job's rows — attribution stays honest. */
  lanes: Set<string>;
  models: Set<string>;
}

export interface PrOpenedCandidate {
  kind: 'pr.opened';
  sessionId: string;
  agent: string;
  model?: string;
  ts: string;
  pr: { repo: string; number: number };
}

/**
 * Fold jobs.jsonl text into pr.opened telemetry inputs — one candidate
 * per job whose ledger rows carry an open receipt (a publish event or an
 * unresolved PUBLISHED/OPEN phase naming a pull URL) with an unambiguous
 * single-PR claim. Pure; never throws. Future-dated receipts contribute
 * nothing; undated rows still contest claims but supply no stamp.
 */
export function foldJobsLedgerPrOpened(
  text: string, nowMs: number,
): { candidates: PrOpenedCandidate[]; opened: number; ambiguous: number } {
  const jobs = new Map<string, OpenJobAccum>();
  // Canonical PR key -> claiming job ids, collected for every row that
  // names a pull URL and is not future-dated — the same unambiguous-claim
  // evidence pass pr-lifecycle runs, so a contested or foreign URL never
  // resolves. Node-pool producer rows are a different dialect and batch
  // session ids are infrastructure: neither ever claims.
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
    // A receipt stamped ahead of the local clock is not evidence yet —
    // it neither claims the PR nor supplies an open stamp.
    const claimStamp = timestampOf(row, CLAIM_TS_KEYS);
    if (claimStamp !== null && claimStamp > nowMs) continue;
    const prKeys = receiptPrKeys(row);
    for (const key of prKeys) {
      const set = claims.get(key) ?? new Set<string>();
      set.add(id);
      claims.set(key, set);
    }
    if (!REWARD_JOB_ID_PATTERN.test(id)) continue;
    // Undated rows contest claims but carry no attribution — the same
    // receipt-stamp gate pr-lifecycle applies before accumulating.
    if (claimStamp === null) continue;
    let acc = jobs.get(id);
    if (!acc) {
      acc = { open: null, lanes: new Set(), models: new Set() };
      jobs.set(id, acc);
    }
    const lane = laneOf(row);
    if (lane !== null) acc.lanes.add(lane);
    const model = modelOf(row);
    if (model !== null) acc.models.add(model);
    const state = stateOf(row);
    const openStamp = timestampOf(row, TS_KEYS);
    if (openStamp !== null && openStamp <= nowMs && isOpenReceipt(state, ledgerEventOf(row, state), prKeys)) {
      acc.open = earliestOpen(acc.open, { openedMs: openStamp, prKeys });
    }
  }
  const candidates: PrOpenedCandidate[] = [];
  let opened = 0;
  let ambiguous = 0;
  for (const [id, acc] of jobs) {
    const mark = acc.open;
    if (mark === null) continue;
    opened++;
    if (mark.prKeys.length !== 1) { ambiguous++; continue; }
    const key = mark.prKeys[0]!;
    const claimants = claims.get(key);
    if (claimants === undefined || claimants.size !== 1 || !claimants.has(id)) { ambiguous++; continue; }
    const hash = key.lastIndexOf('#');
    const repo = key.slice(0, hash);
    const number = Number(key.slice(hash + 1));
    if (!Number.isSafeInteger(number) || number < 1) { ambiguous++; continue; }
    const agent = acc.lanes.size === 1 ? [...acc.lanes][0]! : 'unknown';
    const model = acc.models.size === 1 ? [...acc.models][0]! : undefined;
    candidates.push({
      kind: 'pr.opened', sessionId: id, agent,
      ...(model !== undefined ? { model } : {}),
      ts: iso(mark.openedMs),
      pr: { repo, number },
    });
  }
  return { candidates, opened, ambiguous };
}

/** `owner/name` canonicalised the way every consumer keys PR identity — lowercased, never re-cased. */
function canonicalRepo(repo: string): string {
  return repo.toLowerCase();
}

function sessionIdOf(repo: string, number: number): string {
  return `outside-pr:${repo}#${number}`;
}

/**
 * Fold outside-pr-outcomes.jsonl text into pr.opened telemetry inputs —
 * one candidate per outside PR whose journal rows record a parseable,
 * not-future createdAt, keyed `outside-pr:<repo>#<n>` under the journal's
 * recorded agent attribution. Merged outcomes and closed-unmerged rows
 * both opened; the earliest createdAt per PR wins. Pure; never throws.
 * `throughMs` bounds journal receipts the same way the sibling folds do.
 */
export function foldOutsidePrOpenedJournal(
  text: string, nowMs: number,
): { candidates: PrOpenedCandidate[]; opened: number; ignored: number; undated: number } {
  const parsed = parseOutsidePrOutcomeJournal(text, nowMs);
  interface OpenedPr { repo: string; number: number; agent: string; openedMs: number }
  const byPr = new Map<string, OpenedPr>();
  let undated = 0;
  const consider = (repo: string, number: number, agent: string | null, createdAt: string | null): void => {
    const openedMs = createdAt === null ? Number.NaN : Date.parse(createdAt);
    if (!Number.isFinite(openedMs) || openedMs > nowMs + CREATED_AT_FUTURE_SKEW_MS) {
      undated++;
      return;
    }
    const canonical = canonicalRepo(repo);
    const key = `${canonical}#${number}`;
    const current = byPr.get(key);
    if (current === undefined || openedMs < current.openedMs) {
      byPr.set(key, { repo: canonical, number, agent: agent ?? 'unknown', openedMs });
    }
  };
  for (const row of parsed.outcomes) consider(row.repo, row.number, row.agent, row.createdAt);
  for (const row of parsed.closures) consider(row.repo, row.number, row.agent, row.createdAt);
  const candidates: PrOpenedCandidate[] = [...byPr.values()].map((pr) => ({
    kind: 'pr.opened',
    sessionId: sessionIdOf(pr.repo, pr.number),
    agent: pr.agent,
    ts: iso(pr.openedMs),
    pr: { repo: pr.repo, number: pr.number },
  }));
  return { candidates, opened: byPr.size, ignored: parsed.ignored, undated };
}

export interface PrOpenedSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling syncs). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  /** Injected outside-PR journal text; skips the outside-pr-outcomes.jsonl read when set. */
  journalText?: string;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface PrOpenedSyncResult {
  /**
   * 'read' when at least one source tail read (a missing sibling source
   * still lets the other channel produce); when neither reads, the jobs
   * source's state — journalState reports its own either way.
   * 'telemetry-unreadable' when dedup could not be proven with the
   * telemetry journal otherwise readable; 'error' on an unexpected throw.
   */
  state: LedgerReadState | 'error' | 'telemetry-unreadable';
  /** Health of the jobs-ledger tail; only 'read' can produce fleet rows. */
  jobsState: LedgerReadState | 'error';
  /** Health of the outside-PR journal tail; only 'read' can produce outside rows. */
  journalState: LedgerReadState | 'error';
  jobsPath: string;
  journalPath: string;
  /** True when a tail dropped older bytes — some opens may be out of window. */
  jobsTruncated: boolean;
  journalTruncated: boolean;
  /** Fleet jobs carrying an open receipt in the tail. */
  opened: number;
  /** Fleet opens withheld because the PR claim was missing, contested or malformed. */
  ambiguous: number;
  /** Outside PRs whose journal rows recorded a usable createdAt. */
  journalOpened: number;
  /** Outside rows skipped: createdAt missing, unparseable or future-dated. */
  journalUndated: number;
  /** Journal lines the parser dropped (malformed or foreign kind). */
  journalIgnored: number;
  /** Events already present in the telemetry journal — never reconsidered. */
  skippedRecorded: number;
  recorded: number;
  /** Candidates recordEvent refused (contract or secret-shape violations). */
  invalid: number;
  /** Telemetry journal path written to. */
  path: string;
}

function emptyResult(
  jobsState: PrOpenedSyncResult['jobsState'],
  journalState: PrOpenedSyncResult['journalState'],
  jobsPath: string, journalPath: string, path: string,
): PrOpenedSyncResult {
  return {
    state: jobsState === 'read' || journalState === 'read' ? 'read' : jobsState,
    jobsState, journalState,
    jobsPath, journalPath, jobsTruncated: false, journalTruncated: false,
    opened: 0, ambiguous: 0, journalOpened: 0, journalUndated: 0, journalIgnored: 0,
    skippedRecorded: 0, recorded: 0, invalid: 0, path,
  };
}

/**
 * The dedup key for first-write-wins: kind, session and canonical PR
 * identity — the same content-keyed shape the sibling producers run.
 */
function dedupKey(kind: string, sessionId: string, repo: string, number: number): string {
  return `${kind}|${sessionId}|${repo.toLowerCase()}#${number}`;
}

function existingKeys(events: readonly TelemetryEvent[]): Set<string> {
  const keys = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'pr.opened') continue;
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
 * Refresh the telemetry pr.opened channel from both recorded open-evidence
 * sources: the fleet jobs ledger's publish/open receipts and the
 * outside-PR outcome journal's gh createdAt stamps. Runs inside the
 * daemon's pr-opened-telemetry-sync off-tick job; safe to call any time.
 * Never throws: source problems come back as per-source state, an
 * unreadable telemetry journal as `state: 'telemetry-unreadable'` with
 * no writes (dedup is impossible, so appending could double-count), and
 * per-event write failures as `invalid`.
 */
export async function syncPrOpenedTelemetry(
  opts: PrOpenedSyncOptions = {},
): Promise<PrOpenedSyncResult> {
  const nowDate = (opts.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const journalPath = outsidePrOutcomeJournalPath(runsDir);
  const path = metricsFile();
  try {
    const [jobs, journal] = await Promise.all([
      tailOrInjected(opts.jobsText, jobsPath),
      tailOrInjected(opts.journalText, journalPath, OUTSIDE_PR_JOURNAL_TAIL_BYTES),
    ]);
    if (jobs.state !== 'read' && journal.state !== 'read') {
      return emptyResult(jobs.state, journal.state, jobsPath, journalPath, path);
    }
    if (opts.signal?.aborted) {
      return {
        ...emptyResult(jobs.state, journal.state, jobsPath, journalPath, path),
        state: 'read',
        jobsTruncated: tailTruncated(jobs), journalTruncated: tailTruncated(journal),
      };
    }

    // First-write-wins needs the journal's existing keys. An unreadable or
    // oversized telemetry journal means dedup cannot be proven — fail
    // closed rather than risk double-counting opened PRs.
    let seen: Set<string>;
    try {
      seen = existingKeys(readTelemetry());
    } catch {
      return {
        ...emptyResult(jobs.state, journal.state, jobsPath, journalPath, path),
        state: 'telemetry-unreadable',
        jobsTruncated: tailTruncated(jobs), journalTruncated: tailTruncated(journal),
      };
    }

    const fleet = jobs.state === 'read'
      ? foldJobsLedgerPrOpened(jobs.text, nowMs)
      : { candidates: [] as PrOpenedCandidate[], opened: 0, ambiguous: 0 };
    const outside = journal.state === 'read'
      ? foldOutsidePrOpenedJournal(journal.text, nowMs)
      : { candidates: [] as PrOpenedCandidate[], opened: 0, ignored: 0, undated: 0 };
    const candidates = [...fleet.candidates, ...outside.candidates];
    const result: PrOpenedSyncResult = {
      state: 'read',
      jobsState: jobs.state, journalState: journal.state,
      jobsPath, journalPath,
      jobsTruncated: tailTruncated(jobs), journalTruncated: tailTruncated(journal),
      opened: fleet.opened, ambiguous: fleet.ambiguous,
      journalOpened: outside.opened, journalUndated: outside.undated, journalIgnored: outside.ignored,
      skippedRecorded: 0, recorded: 0, invalid: 0, path,
    };
    for (const candidate of candidates) {
      if (opts.signal?.aborted) break;
      const pr = candidate.pr;
      if (seen.has(dedupKey(candidate.kind, candidate.sessionId, pr.repo, pr.number))) {
        result.skippedRecorded++;
        continue;
      }
      const input: TelemetryInput = {
        kind: 'pr.opened',
        sessionId: candidate.sessionId,
        agent: candidate.agent,
        ...(candidate.model !== undefined ? { model: candidate.model } : {}),
        ts: candidate.ts,
        pr: { repo: pr.repo, number: pr.number },
      };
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
    return emptyResult('error', 'error', jobsPath, journalPath, path);
  }
}
