/**
 * route-shadow-eval-pass-journal.ts — per-pass journal of the daemon's
 * route shadow-evaluation sync.
 *
 * The daemon's `route-shadow-eval-sync` off-tick job
 * (src/core/daemon/loop.ts) runs syncRouteShadowEvaluations
 * (src/core/router/shadow-request-sync.ts) on the self-improvement
 * cadence — every twentieth maintenance tick while selfImprove is
 * armed — which folds the route.shadow-request.v1 rows `phm route
 * decide` appends per sampled dispatch (dispatchd's per-tick
 * observe_typed_route samples the first ready queue row) past a
 * byte-offset watermark, evaluates each against every registered
 * shadow policy through evaluateShadowPolicy, and appends the
 * advisory route.shadow.v1 records recordShadowPolicyDecision writes
 * to metrics/route.shadow.jsonl — the prospective matched evidence
 * route-shadow-starvation-backlog and shadow-route-backlog read on
 * the way to any live routing change.
 *
 * Its result — {state, requests_seen, invalid_rows, evaluated,
 * failed, deferred_rows, offset} — was returned to the tick wrapper
 * and reduced to the bare state word: the requests journal's read
 * state ('read' | 'missing' | 'unreadable' | 'not-file' |
 * 'deferred') settled the off-tick phase, and every tally was
 * dropped. Three degradations therefore looked identical to a
 * healthy pass over a quiet window — state:'read' either way:
 *
 *  - 'failed' counts request rows whose per-policy evaluate or
 *    record append threw. The watermark still advances past them
 *    (offset = entry.end runs after the policy loop), so a persistently
 *    throwing evaluation or a broken shadow-ledger append silently
 *    drops real request evidence forever — the pass reports 'read'
 *    and settles ok while route.shadow.jsonl stops growing.
 *  - 'deferred_rows' counts valid rows left beyond the per-run cap,
 *    after an evidence-read failure, or at abort. Cap backpressure is
 *    designed, but a request journal that outpaces the
 *    MAX_SHADOW_EVALS_PER_RUN drain — or a pass that keeps aborting —
 *    never catches up, and only the tally shows it.
 *  - 'invalid_rows' counts request lines that failed
 *    parseShadowRouteRequestRow — permanently skipped as the offset
 *    advances. Recurring invalid rows mean the `phm route decide`
 *    writer drifted from the reader contract or appends keep landing
 *    torn; the fold counted them and nothing surfaced the count.
 *  - state 'deferred' means every required evidence read
 *    (loadRouteSources, readRouterOutcomes, readControllerQuality)
 *    threw with valid rows still pending — retried next pass, but a
 *    persistent evidence outage starves the channel while each pass
 *    still reports a state word the tick ledger throws on without
 *    keeping why.
 *
 * appendRouteShadowEvalPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-route-shadow-eval.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as the
 * pass's heartbeat, and route-shadow-eval-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass threw before reporting
 *                          (appendRouteShadowEvalPassError): a
 *                          watermark-state write failure, a module
 *                          load failure, or the deadline aborting
 *                          mid-pass. The sync itself has no 'error'
 *                          state — it reports or throws.
 *  - 'src-requests-<s>'  — the request journal's read state is
 *                          'unreadable' or 'not-file': a present-but-
 *                          broken ledger is never a designed
 *                          absence. 'missing' emits NO signal — the
 *                          journal legitimately does not exist on an
 *                          install whose typed-route sampling never
 *                          ran or whose queue stayed empty, the same
 *                          call the sibling feeds make for
 *                          feature-conditional journals.
 *  - 'eval-failures'     — failed > 0: per-policy evaluate/record
 *                          throws whose rows the watermark already
 *                          passed — permanently skipped evidence.
 *  - 'evidence-deferred' — state 'deferred': all required evidence
 *                          reads failed with valid rows pending.
 *  - 'deferred-rows'     — deferred_rows > 0: valid rows beyond the
 *                          per-run cap, an evidence failure, or an
 *                          abort — the backlog drains slower than it
 *                          fills or keeps getting interrupted.
 *  - 'invalid-rows'      — invalid_rows > 0: request lines failing
 *                          the producer contract, permanently
 *                          skipped — upstream dialect drift.
 *
 * Designed absences emit NO signal: state 'missing' (no request
 * journal yet), a quiet pass with requests_seen 0, dedup-by-offset
 * (rows already evaluated are never rescanned — the mechanism
 * working), and a pass over a fleet with self-improvement off — the
 * job simply does not launch, which is expected silence, not
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing
 * is inferred. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ShadowEvalSyncResult } from '../router/shadow-request-sync.js';

/** Journal path relative to the runs dir: metrics/improve-route-shadow-eval.jsonl. */
export const ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-route-shadow-eval.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source states plus the pass-level keys. */
export const ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/**
 * Request-journal read states that always signal when reported: a
 * present-but-broken or non-file ledger is never a designed absence.
 * 'missing' is handled separately — it is a designed absence on an
 * install whose sampling never ran, so it never signals.
 */
const ADVERSE_REQUEST_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function routeShadowEvalRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: routeShadowEvalRunsDir()). */
export function routeShadowEvalPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? routeShadowEvalRunsDir(), ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * source state leads, then the request journal's read state, then the
 * evaluation and deferral tallies — fixed order so the same pass
 * always yields the same row.
 */
function classifyPass(result: ShadowEvalSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (ADVERSE_REQUEST_STATES.has(result.state)) signal(`src-requests-${result.state}`);
  if (result.state === 'deferred') signal('evidence-deferred');
  if (result.failed > 0) signal('eval-failures');
  if (result.deferred_rows > 0) signal('deferred-rows');
  if (result.invalid_rows > 0) signal('invalid-rows');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ShadowEvalSyncResult): string {
  const parts: Array<readonly [string, number | string | undefined]> = [
    ['state', result.state],
    ['seen', result.requests_seen],
    ['invalid', result.invalid_rows],
    ['eval', result.evaluated],
    ['failed', result.failed],
    ['defer', result.deferred_rows],
    ['off', result.offset],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract route-shadow-eval-pass-backlog.ts validates. */
export interface RouteShadowEvalPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendRouteShadowEvalRow(
  row: RouteShadowEvalPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? routeShadowEvalPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed route-shadow-eval-sync pass
 * (syncRouteShadowEvaluations). A pass over a request journal that
 * read clean with every row evaluated or designed-skipped journals a
 * clean heartbeat row — the row records what the pass saw and a
 * designed absence (a missing request journal on an install whose
 * typed-route sampling never ran, cap-bounded deferrals, deduped
 * offsets, quiet windows) is not by itself adverse evidence beyond
 * the signals the armed-fleet rules assign.
 */
export function appendRouteShadowEvalPass(
  result: ShadowEvalSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendRouteShadowEvalRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper, or a watermark-state write that threw). `detail` is the
 * caller's scrubbed error text; the pass never measured anything, so
 * the row carries no tallies — unknown is never zeroed.
 */
export function appendRouteShadowEvalPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendRouteShadowEvalRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
