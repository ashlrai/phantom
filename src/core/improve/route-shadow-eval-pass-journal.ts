/**
 * route-shadow-eval-pass-journal.ts — per-pass journal of the daemon's
 * route-shadow evaluation sync.
 *
 * The daemon's `route-shadow-eval-sync` off-tick job
 * (src/core/daemon/loop.ts) runs syncRouteShadowEvaluations
 * (src/core/router/shadow-request-sync.ts) on the self-improvement
 * cadence — every twentieth maintenance tick while selfImprove is
 * armed — which folds the route.shadow-request.v1 rows `phm route
 * decide` appends per sampled dispatch past a byte-offset watermark
 * through evaluateShadowPolicy on fresh route sources, router
 * outcomes and controller-quality receipts, and appends the advisory
 * route.shadow.v1 records the shadow report, `phm route explain`'s
 * shadow_comparison, the router-tune cohort shadow block and the
 * shadow backlogs all read — the prospective matched evidence the
 * class-failure-avoidance promotion gate and the tune-weights replay
 * accrual depend on. Its result — {state, requests_seen, invalid_rows,
 * evaluated, failed, deferred_rows, offset} — was returned to the tick
 * wrapper and reduced to the ok/degraded/skipped verdict the tick
 * ledger keeps: a pass whose request journal read 'unreadable' or
 * 'not-file', whose evidence bundle (sources/outcomes/quality reads)
 * kept failing into 'deferred' with valid rows still pending, or whose
 * every evaluate/record call threw ('failed' rows permanently skipped
 * while the watermark advanced and the pass still reported 'read' —
 * settling ok while route.shadow.jsonl starved) looked identical to a
 * healthy pass over a quiet window, and a pass that threw before
 * reporting left only the tick ledger's error bit.
 *
 * appendRouteShadowEvalPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-route-shadow-eval-sync.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and appendRouteShadowEvalPassError journals a pass that threw
 * before reporting. route-shadow-eval-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'            — the pass threw before reporting
 *                               (appendRouteShadowEvalPassError): a
 *                               module load or deadline failure
 *                               inside the tick wrapper. The sync
 *                               has no reported 'error' state — a
 *                               completed pass always carries one of
 *                               its five read/deferred states.
 *  - 'src-requests-<state>'  — the pass reported state:'unreadable' or
 *                               'not-file' for the request journal
 *                               (metrics/route.shadow-requests.jsonl),
 *                               where <state> is the bounded read's
 *                               own answer: the file exists but
 *                               cannot be read as a regular file —
 *                               permission, custody, symlink or
 *                               torn-environment failure. 'missing'
 *                               never signals: the journal's only
 *                               producer is dispatchd's per-tick
 *                               observe_typed_route sample, which
 *                               appends nothing while no ready queue
 *                               row exists — an idle fleet and a
 *                               never-sampled install both read
 *                               'missing', a designed absence this
 *                               fold cannot distinguish from a dark
 *                               producer (route-shadow-starvation-
 *                               backlog owns the supply-side proof).
 *  - 'evidence-deferred'     — the pass reported state:'deferred': the
 *                               sources/outcomes/quality evidence
 *                               bundle read threw while valid
 *                               request rows still waited, so the
 *                               watermark froze and no shadow record
 *                               could be evaluated — retried next
 *                               pass, but a persistent deferral
 *                               starves the whole channel.
 *  - 'invalid-rows'          — state:'read' with invalid_rows > 0:
 *                               request rows failed the producer
 *                               contract (malformed JSON or the
 *                               route.shadow-request.v1 schema) and
 *                               were permanently skipped — producer
 *                               dialect drift or journal corruption
 *                               the pass cannot repair.
 *  - 'rows-failed'           — state:'read' with failed > 0: valid
 *                               request rows whose evaluation or
 *                               record append threw were counted
 *                               and skipped forever — a dead
 *                               route.shadow.jsonl append or an
 *                               evaluator crash class silently
 *                               drops prospective evidence while
 *                               the pass reports healthy.
 *  - 'deferred-rows'         — state:'read' with deferred_rows > 0:
 *                               valid rows were left past the
 *                               per-run cap — the request backlog
 *                               drains slower than production
 *                               feeds it, so the shadow journal
 *                               accrues stale requests (the
 *                               telemetry-sync 'deferred-events'
 *                               precedent).
 *
 * Designed absences emit NO signal: state:'missing' (no request row
 * has ever been recorded — the producer only samples ready queue
 * rows), a 'read' pass over an empty or fully-drained window
 * (requests_seen:0, every tally zero — the common quiet-fleet row),
 * and a pass over a fleet with self-improvement off — the job simply
 * does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded), and nothing is
 * inferred. Tallies the result does not carry stay unprinted, never
 * zeroed. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ShadowEvalSyncResult } from '../router/shadow-request-sync.js';

/** Journal path relative to the runs dir: metrics/improve-route-shadow-eval-sync.jsonl. */
export const ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-route-shadow-eval-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the module constants. */
export const ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 10;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The request journal's read states that signal — 'missing' is the
 * designed absence (no sampled request has ever been recorded), so
 * only the broken-file answers are adverse.
 */
const ADVERSE_REQUEST_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds and the sync's
 * own resolveRouterRunsDir apply.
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
 * Classify one completed pass into bounded adverse signals. The
 * journal read state leads (nothing was scanned), then the deferred
 * verdict (evidence reads failed with rows pending), then the
 * per-row tallies in contract order — invalid rows before failed
 * rows before deferred rows, the order the sync itself counts them.
 */
function classifyPass(result: ShadowEvalSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (typeof result.state === 'string' && ADVERSE_REQUEST_STATES.has(result.state)) {
    signal(`src-requests-${result.state}`);
    return signals;
  }
  if (result.state === 'deferred') {
    signal('evidence-deferred');
    return signals;
  }
  if (result.state === 'read') {
    // Tallies the result does not carry stay unreported — a partial
    // result (a test double, a future slimmer return) signals nothing
    // it did not measure, and unknown is never a zero.
    if (typeof result.invalid_rows === 'number' && result.invalid_rows > 0) signal('invalid-rows');
    if (typeof result.failed === 'number' && result.failed > 0) signal('rows-failed');
    if (typeof result.deferred_rows === 'number' && result.deferred_rows > 0) signal('deferred-rows');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ShadowEvalSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['requests', result.requests_seen],
    ['invalid', result.invalid_rows],
    ['evaluated', result.evaluated],
    ['failed', result.failed],
    ['deferred', result.deferred_rows],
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
  /** Pass outcome; 'degraded' marks a pass that recorded adverse signals, 'error' a thrown pass. */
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
 * Append one row for a completed route-shadow-eval pass
 * (syncRouteShadowEvaluations). A pass over an armed fleet with a
 * readable request journal, working evidence reads and clean row
 * tallies journals a heartbeat row — the row records what the pass
 * saw and a designed absence (a missing request journal on an idle
 * or never-sampled install, an empty drained window) is not adverse
 * evidence.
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
 * job's catch path (a module load, evidence-read setup or deadline
 * failure inside the tick wrapper). `detail` is the caller's scrubbed
 * error text; the pass never measured anything, so the row carries no
 * tallies — unknown is never zeroed.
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
    detail: scrubSecrets(detail).slice(0, MAX_ERROR_DETAIL_CHARS),
  }, opts);
}
