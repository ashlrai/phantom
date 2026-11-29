/**
 * jobs-telemetry-sync.ts — the fleet producer for the telemetry journal.
 *
 * `metrics/events.jsonl` (`$ASHLR_HOME/metrics/events.jsonl`) is the
 * append-only journal `rollup()`, `recommend()`, `phm metrics summary`,
 * `phm metrics dashboard` and the improve telemetry-quality backlog all
 * read — but until now the only writers were `decide` calls and the manual
 * `phm metrics record` verb. Every `usage`, `session.ended`, `pr.opened`
 * and `pr.merged` consumer saw a permanently near-empty journal: the
 * fleet's own work was never attributed to it. This module closes that
 * gap. On resident daemon ticks (the `telemetry-sync` off-tick job, gated
 * on `foundry.selfImprove` beside reward-sync and empty-tag-sync) and on
 * demand (`phm metrics sync`) it folds the tail of the fleet jobs ledger
 * (`<runs>/metrics/jobs.jsonl`) into telemetry events:
 *
 *   - finish rows -> `session.ended` (exit_code 0 = success, nonzero =
 *     failure, absent = abandoned; wall_s is the wall clock) plus a
 *     `usage` event when the row carries BOTH tokens_in and tokens_out —
 *     the schema requires the pair, so a total-only or null-token row
 *     records nothing rather than a guessed split.
 *   - publish rows and OPEN outcome receipts carrying a github pull URL
 *     -> `pr.opened`, earliest observation per job+PR.
 *   - MERGED outcome receipts (state/phase aliases or merged:true, plus a
 *     named 'merged' event) carrying a pull URL -> `pr.merged`, earliest
 *     observation per job+PR.
 *
 * THE RULES, sharing the ledger dialect with jobTimelines and
 * reward-feed:
 *   - LOCAL EVIDENCE ONLY. Every field comes from the jobs ledger row or
 *     the job's own launch rows; nothing is fetched and no deployment is
 *     claimed. `deployedToProduction` is never set — a merge the ledger
 *     proves still earns no shipment credit until deployment evidence
 *     exists (docs/architecture/metrics.md §1), so `pr.merged` rows are
 *     honest lifecycle evidence, not value.
 *   - FIRST WRITE WINS. Candidates dedup by event fingerprint against the
 *     whole telemetry journal, so a sliding 16 MiB ledger tail, a replayed
 *     row or a rotated jobs.jsonl can never append a second copy of the
 *     same observation. An unreadable or oversized journal skips the pass
 *     rather than risking duplicates.
 *   - ATTRIBUTION IS THE LEDGER'S. sessionId is the job id, agent is the
 *     row's lane (falling back to the job's launch lane), model is the
 *     launch nearest at-or-before the event, repo is the job's single
 *     observed PR repository. Missing pieces stay absent — telemetry
 *     validation refuses empty attribution, so an event with no usable
 *     lane is skipped, never written under a placeholder.
 *   - BOUNDED AND BEST-EFFORT. The jobs tail uses the router-outcome
 *     16 MiB bound; appends per pass are capped; the sync never throws —
 *     ledger problems come back as `state`, a failed append stops the
 *     pass, and callers get a result object.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isNodePoolLedgerRow } from '../fleet/jobs-ledger-dialect.js';
import {
  readLedgerTail,
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';
import {
  firstLedgerString, isPlainRecord, LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS,
  LEDGER_LANE_KEYS, LEDGER_URL_KEYS, parseLedgerTs,
} from './loop.js';
import {
  readTelemetry, recordEvent,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/** Telemetry events appended per pass; the rest drain on later syncs. */
export const TELEMETRY_SYNC_MAX_PER_PASS = 2048;
/** Batch session wrappers and node-pool rows are infrastructure, not fleet jobs. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** Phase aliases across the jobs-ledger dialect (same set reward-feed folds). */
const STATE_KEYS = ['state', 'outcome', 'status', 'phase', 'result', 'conclusion'] as const;
/** Receipt timestamps that date the event itself, preferred before generic ts fields. */
const EVENT_TS_KEYS = ['ended_ts', 'mergedAt', 'merged_at', 'closedAt', 'closed_at', 'ts', 'timestamp', 'at', 'time', 'recordedAt', 'updatedAt'] as const;
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;
/** Epoch-seconds stamps stay below this; larger numbers are already epoch-ms. */
const EPOCH_SECONDS_MAX = 1e12;

export interface JobsTelemetrySyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling syncs). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  now?: () => Date;
  signal?: AbortSignal;
  /** Appends per pass; defaults to TELEMETRY_SYNC_MAX_PER_PASS. */
  maxPerPass?: number;
  /** Telemetry journal reader for the dedup seen-set; defaults to readTelemetry. */
  readEvents?: () => TelemetryEvent[];
  /** Event writer; defaults to recordEvent. */
  record?: (input: TelemetryInput) => TelemetryEvent;
}

export interface JobsTelemetrySyncResult {
  /** Health of the jobs-ledger tail; only 'read' can fold events. */
  state: LedgerReadState | 'error' | 'telemetry-unreadable';
  jobsPath: string;
  /** True when the jobs tail dropped older bytes — some evidence may be out of window. */
  truncated: boolean;
  /** Telemetry events the fold produced from the window. */
  candidates: number;
  /** Candidates not already present in the journal. */
  fresh: number;
  /** Events appended this pass. */
  recorded: number;
  /** Fresh candidates left for later passes (cap or abort). */
  deferred: number;
  /** Existing journal events scanned for dedup; 0 when the journal could not be read. */
  journalEvents: number;
  /** Set when the pass stopped early; absent on a complete run. */
  reason?: 'append-failed' | 'telemetry-unreadable';
}

function emptyResult(state: JobsTelemetrySyncResult['state'], jobsPath: string): JobsTelemetrySyncResult {
  return {
    state, jobsPath, truncated: false, candidates: 0, fresh: 0,
    recorded: 0, deferred: 0, journalEvents: 0,
  };
}

/** `owner/repo#n` parts for a pull URL; null when the URL is not that shape. */
function pullRequestRef(url: string): { repo: string; number: number } | null {
  const match = GITHUB_PULL_URL.exec(url.trim());
  if (!match) return null;
  return { repo: `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`, number: Number(match[3]) };
}

function pullRequestRefOf(row: Record<string, unknown>): { repo: string; number: number } | null {
  for (const key of LEDGER_URL_KEYS) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const ref = pullRequestRef(value);
    if (ref !== null) return ref;
  }
  return null;
}

/** First parseable stamp among the event-time aliases; epoch numbers normalize to ms. */
function rowTsMs(row: Record<string, unknown>): number | null {
  for (const key of EVENT_TS_KEYS) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value < EPOCH_SECONDS_MAX ? value * 1000 : value;
    }
    const parsed = parseLedgerTs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function stateOf(row: Record<string, unknown>): string {
  return (firstLedgerString(row, STATE_KEYS) ?? '').toUpperCase();
}

/** A lane worth attributing: present, non-empty and not the dialect's 'unknown' marker. */
function laneOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lane = value.trim();
  return lane !== '' && lane.toLowerCase() !== 'unknown' ? lane : null;
}

function rowLane(row: Record<string, unknown>): string | null {
  for (const key of LEDGER_LANE_KEYS) {
    const lane = laneOf(row[key]);
    if (lane !== null) return lane;
  }
  return null;
}

function nonnegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

/** Cost is a float; counts are ints. Unknown stays absent, never a rounded guess. */
function nonnegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

interface LaunchMark { ms: number; model: string | null }
interface FinishMark {
  ms: number;
  lane: string | null;
  outcome: 'success' | 'failure' | 'abandoned';
  wallMs: number | null;
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number; wallMs?: number } | null;
}
interface PrMark { ms: number; lane: string | null; pr: { repo: string; number: number } }

interface JobAcc {
  /** Launch/dispatch stamps carrying model attribution, sorted by ms. */
  launches: LaunchMark[];
  /** First usable lane seen on any row — the fallback when a row carries none. */
  lane: string | null;
  finishes: FinishMark[];
  /** Earliest open evidence per `repo#n`. */
  opens: Map<string, PrMark>;
  /** Earliest merge evidence per `repo#n`. */
  merges: Map<string, PrMark>;
}

function newAcc(): JobAcc {
  return { launches: [], lane: null, finishes: [], opens: new Map(), merges: new Map() };
}

function earliest(into: Map<string, PrMark>, key: string, mark: PrMark): void {
  const prev = into.get(key);
  if (prev === undefined || mark.ms < prev.ms) into.set(key, mark);
}

/**
 * Fold jobs.jsonl text into telemetry inputs — pure, never throws. Rows
 * stamped after `nowMs` are ignored so a skewed clock cannot fabricate
 * events. One `pr.opened`/`pr.merged` per job+PR (earliest observation);
 * one `session.ended` plus at most one `usage` per finish row.
 */
export function foldJobsTelemetryInputs(text: string, nowMs: number): TelemetryInput[] {
  const jobs = new Map<string, JobAcc>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(raw)) continue;
    const row = raw;
    if (row['launched'] === false) continue;
    const id = firstLedgerString(row, LEDGER_JOB_KEYS);
    if (id === null || id.startsWith(BATCH_SESSION_PREFIX) || isNodePoolLedgerRow(row)) continue;
    const name = firstLedgerString(row, LEDGER_EVENT_KEYS)?.toLowerCase() ?? null;
    const state = stateOf(row);
    const at = rowTsMs(row);
    if (at === null || at > nowMs) continue;

    let acc = jobs.get(id);
    if (acc === undefined) { acc = newAcc(); jobs.set(id, acc); }

    // Attribution evidence rides on whichever rows carry it: launch rows
    // name the model, any row may name the lane.
    const lane = rowLane(row);
    if (lane !== null && acc.lane === null) acc.lane = lane;
    const model = typeof row['model'] === 'string' && row['model'].trim() !== '' ? row['model'].trim() : null;
    if (model !== null) {
      acc.launches.push({ ms: at, model });
      acc.launches.sort((a, b) => a.ms - b.ms);
    }

    const resolved = state === 'MERGED' || state === 'CLOSED';
    const isMerge = state === 'MERGED' || row['merged'] === true || name === 'merged';
    const isOpen = !isMerge && !resolved && (
      name === 'publish' || name === 'published' || state === 'PUBLISHED' || state === 'OPEN'
    );
    const isFinish = name === 'finish';
    if (!isMerge && !isOpen && !isFinish) continue;

    // PR lifecycle marks and the finish record are independent evidence —
    // a finish row that also carries a pull URL still finishes (the same
    // non-exclusive fold jobTimelines runs).
    const pr = pullRequestRefOf(row);
    if (pr !== null) {
      const key = `${pr.repo}#${pr.number}`;
      if (isMerge) earliest(acc.merges, key, { ms: at, lane, pr });
      else if (isOpen) earliest(acc.opens, key, { ms: at, lane, pr });
    }
    if (!isFinish) continue;

    const wallS = nonnegativeNumber(row['wall_s'] ?? row['wallS']);
    const wallMs = wallS === null ? null : Math.round(wallS * 1000);
    const exit = row['exit_code'] ?? row['exitCode'];
    const outcome: FinishMark['outcome'] =
      exit === 0 ? 'success' : typeof exit === 'number' && Number.isFinite(exit) ? 'failure' : 'abandoned';
    const tokensIn = nonnegativeInt(row['tokens_in'] ?? row['tokensIn']);
    const tokensOut = nonnegativeInt(row['tokens_out'] ?? row['tokensOut']);
    const cached = nonnegativeInt(row['tokens_cached'] ?? row['tokensCached']);
    const cost = nonnegativeNumber(row['cost']);
    const usage: FinishMark['usage'] = tokensIn !== null && tokensOut !== null ? {
      inputTokens: tokensIn,
      outputTokens: tokensOut,
      ...(cached !== null ? { cachedTokens: cached } : {}),
      ...(cost !== null ? { costUsd: cost } : {}),
      ...(wallMs !== null ? { wallMs } : {}),
    } : null;
    acc.finishes.push({ ms: at, lane, outcome, wallMs, usage });
  }

  const inputs: TelemetryInput[] = [];
  const tsIso = (ms: number): string => new Date(ms).toISOString();
  for (const [id, acc] of jobs) {
    // The job's single observed PR repository is the honest repo label for
    // its session events; zero or several stay unattributed.
    const repos = new Set<string>();
    for (const mark of [...acc.opens.values(), ...acc.merges.values()]) repos.add(mark.pr.repo);
    const repo = repos.size === 1 ? [...repos][0]! : undefined;
    const modelFor = (ms: number): string | undefined => {
      let model: string | undefined;
      for (const launch of acc.launches) {
        if (launch.ms > ms) break;
        if (launch.model !== null) model = launch.model;
      }
      return model;
    };
    const base = (agent: string, ms: number) => {
      const model = modelFor(ms);
      return {
        sessionId: id, agent,
        ...(model !== undefined ? { model } : {}),
        ...(repo !== undefined ? { repo } : {}),
        ts: tsIso(ms),
      };
    };

    for (const finish of acc.finishes) {
      const agent = finish.lane ?? acc.lane;
      if (agent === null) continue;
      if (finish.wallMs !== null) {
        inputs.push({ kind: 'session.ended', outcome: finish.outcome, wallMs: finish.wallMs, ...base(agent, finish.ms) });
      }
      if (finish.usage !== null) {
        inputs.push({ kind: 'usage', ...finish.usage, ...base(agent, finish.ms) });
      }
    }
    for (const [kind, marks] of [['pr.opened', acc.opens], ['pr.merged', acc.merges]] as const) {
      for (const mark of marks.values()) {
        const agent = mark.lane ?? acc.lane;
        if (agent === null) continue;
        inputs.push({ kind, pr: { repo: mark.pr.repo, number: mark.pr.number }, ...base(agent, mark.ms) });
      }
    }
  }
  return inputs.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

type Fingerprintable = {
  kind: string; sessionId: string; ts?: string;
  outcome?: string; wallMs?: number;
  inputTokens?: number; outputTokens?: number; cachedTokens?: number; costUsd?: number;
  repo?: string; number?: number;
};

/**
 * Stable identity of one observation: same job, kind, instant and payload
 * folds to the same fingerprint whether it arrives from the ledger tail or
 * was already written to the journal. Fields the kind does not score stay
 * out so attribution drift cannot mint a "new" event.
 */
function eventFingerprint(e: Fingerprintable): string {
  const pr = e.repo !== undefined && e.number !== undefined ? `${e.repo}#${e.number}` : '';
  switch (e.kind) {
    case 'session.ended': return `session.ended|${e.sessionId}|${e.ts}|${e.outcome}|${e.wallMs}`;
    case 'usage': return `usage|${e.sessionId}|${e.ts}|${e.inputTokens}|${e.outputTokens}|${e.cachedTokens ?? ''}|${e.costUsd ?? ''}|${e.wallMs ?? ''}`;
    case 'pr.opened': case 'pr.merged': case 'pr.reverted':
      return `${e.kind}|${e.sessionId}|${e.ts}|${pr}`;
    default: return '';
  }
}

function fingerprintOfInput(input: TelemetryInput): string {
  const pr = 'pr' in input ? input.pr : undefined;
  return eventFingerprint({
    kind: input.kind, sessionId: input.sessionId, ts: input.ts,
    ...(input.kind === 'session.ended' ? { outcome: input.outcome, wallMs: input.wallMs } : {}),
    ...(input.kind === 'usage' ? {
      inputTokens: input.inputTokens, outputTokens: input.outputTokens,
      cachedTokens: input.cachedTokens, costUsd: input.costUsd, wallMs: input.wallMs,
    } : {}),
    ...(pr !== undefined ? { repo: pr.repo, number: pr.number } : {}),
  });
}

function fingerprintOfEvent(ev: TelemetryEvent): string {
  const pr = 'pr' in ev ? ev.pr : undefined;
  return eventFingerprint({
    kind: ev.kind, sessionId: ev.sessionId, ts: ev.ts,
    ...(ev.kind === 'session.ended' ? { outcome: ev.outcome, wallMs: ev.wallMs } : {}),
    ...(ev.kind === 'usage' ? {
      inputTokens: ev.inputTokens, outputTokens: ev.outputTokens,
      cachedTokens: ev.cachedTokens, costUsd: ev.costUsd, wallMs: ev.wallMs,
    } : {}),
    ...(pr !== undefined ? { repo: pr.repo, number: pr.number } : {}),
  });
}

/**
 * Refresh the telemetry journal from the fleet jobs ledger. Runs inside
 * the daemon's telemetry-sync off-tick job on the self-improvement
 * cadence; safe to call any time. Never throws: ledger problems come back
 * as `state`, journal problems as `reason`, and a failed append stops the
 * pass with what was already written kept.
 */
export async function syncJobsTelemetry(
  opts: JobsTelemetrySyncOptions = {},
): Promise<JobsTelemetrySyncResult> {
  const nowMs = (opts.now ?? (() => new Date()))().getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const readEvents = opts.readEvents ?? readTelemetry;
  const record = opts.record ?? ((input: TelemetryInput) => recordEvent(input));
  const maxPerPass = Math.max(0, opts.maxPerPass ?? TELEMETRY_SYNC_MAX_PER_PASS);
  try {
    const jobs: LedgerTailRead = opts.jobsText !== undefined
      ? { state: 'read', text: opts.jobsText, truncated: false }
      : await readLedgerTail(jobsPath);
    if (jobs.state !== 'read') return emptyResult(jobs.state, jobsPath);
    if (opts.signal?.aborted) return { ...emptyResult('read', jobsPath), truncated: jobs.truncated };

    // The journal gates the whole pass: without a complete seen-set a write
    // could append a second copy of an observation already recorded, so an
    // unreadable or oversized journal skips rather than risking duplicates.
    let events: TelemetryEvent[];
    try {
      events = readEvents();
    } catch {
      return { ...emptyResult('read', jobsPath), truncated: jobs.truncated, reason: 'telemetry-unreadable' };
    }
    const seen = new Set<string>();
    for (const ev of events) {
      const fp = fingerprintOfEvent(ev);
      if (fp !== '') seen.add(fp);
    }

    const candidates = foldJobsTelemetryInputs(jobs.text, nowMs);
    const fresh = candidates.filter((input) => {
      const fp = fingerprintOfInput(input);
      return fp !== '' && !seen.has(fp);
    });
    const batch = fresh.slice(0, maxPerPass);
    let recorded = 0;
    for (const input of batch) {
      if (opts.signal?.aborted) break;
      try {
        record(input);
        recorded += 1;
      } catch {
        return {
          state: 'read', jobsPath, truncated: jobs.truncated,
          candidates: candidates.length, fresh: fresh.length, recorded,
          deferred: fresh.length - recorded, journalEvents: events.length,
          reason: 'append-failed',
        };
      }
    }
    return {
      state: 'read', jobsPath, truncated: jobs.truncated,
      candidates: candidates.length, fresh: fresh.length, recorded,
      deferred: fresh.length - recorded, journalEvents: events.length,
    };
  } catch {
    return emptyResult('error', jobsPath);
  }
}
