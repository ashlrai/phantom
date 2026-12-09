/**
 * Route shadow-eval pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncRouteShadowEvaluations
 * (src/core/router/shadow-request-sync.ts) is the daemon's
 * `route-shadow-eval-sync` off-tick job on the self-improvement
 * cadence (every twentieth maintenance tick while selfImprove is
 * armed, launched in src/core/daemon/loop.ts): it folds the
 * route.shadow-request.v1 rows `phm route decide` appends per
 * sampled dispatch (dispatchd's per-tick observe_typed_route samples
 * the first ready queue row) past a byte-offset watermark, evaluates
 * each against every registered shadow policy through
 * evaluateShadowPolicy, and appends the advisory route.shadow.v1
 * records to metrics/route.shadow.jsonl — the prospective matched
 * evidence route-shadow-starvation-backlog and shadow-route-backlog
 * read on the way to any live routing change, the outcome-signal →
 * weight pipeline's prospective verdict.
 *
 * Until route-shadow-eval-pass-journal.ts its whole {state,
 * requests_seen, invalid_rows, evaluated, failed, deferred_rows,
 * offset} result was returned to the tick wrapper and reduced to the
 * bare state word — and the state word alone cannot see the three
 * degradations that all settle 'read': per-policy evaluate/record
 * throws ('failed') whose rows the watermark still passes —
 * permanently skipped evidence while route.shadow.jsonl silently
 * stops growing; valid rows deferred past the per-run cap or by an
 * evidence-read failure ('deferred_rows'); and request lines failing
 * parseShadowRouteRequestRow ('invalid_rows') — upstream dialect
 * drift the fold counted then skipped forever. state 'deferred'
 * (every required evidence read failed with valid rows pending) did
 * settle degraded on the tick ledger, but without the tallies or a
 * durable per-pass record a persistent evidence outage was
 * indistinguishable pass to pass. appendRouteShadowEvalPass now
 * writes one bounded {v:1, at, state, signals[], detail} row per
 * completed pass to <runsDir>/metrics/improve-route-shadow-eval.jsonl
 * — healthy passes included, so the journal doubles as the pass's
 * heartbeat — plus 'pass-error' rows for passes that threw before
 * reporting. routeShadowEvalPassBacklogItems folds that journal into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pass; an unreadable or non-file
 *    one yields the degraded-source item alone rather than folding
 *    partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail. Malformed lines are counted, never
 *    guessed; rows outside the window contribute nothing to signal
 *    cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at ROUTE_SHADOW_EVAL_MIN_PASSES adverse
 *    rows inside the window AND ROUTE_SHADOW_EVAL_MIN_DAYS distinct
 *    UTC days, only while the signal's last sighting sits inside the
 *    ROUTE_SHADOW_EVAL_SIGNAL_RECENT_HOURS recency bound, and only
 *    while no signal-free pass has landed after that sighting — a
 *    condition the pass has since recovered from never queues a
 *    session.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed, off-tick maintenance is enabled and the
 *    tick count lands on the cadence — three designed silences this
 *    fold cannot see (the self-improvement flag lives in fleet config
 *    the backlog does not read, and a stopped daemon journals nothing
 *    anywhere). Silence is a designed absence here, the same call
 *    the sibling pass feeds make; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and routing journals, which maintain this repository's
 *    routing evidence — items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the
 *    sibling feeds apply. Dedup is downstream: the item id hashes the
 *    signal key, never the counts or timestamps, so a refresh
 *    re-derives the same id and appendUserBacklogItems adds only what
 *    is new; a pass that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE,
  ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS,
  ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS,
} from './route-shadow-eval-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const ROUTE_SHADOW_EVAL_BACKLOG_MAX_ITEMS = 10;
const ROUTE_SHADOW_EVAL_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const ROUTE_SHADOW_EVAL_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const ROUTE_SHADOW_EVAL_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const ROUTE_SHADOW_EVAL_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const ROUTE_SHADOW_EVAL_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const ROUTE_SHADOW_EVAL_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity — mirrors the writer's bound. */
const MAX_SIGNAL_CHARS = 96;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const ROUTE_SHADOW_EVAL_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);
const REQUEST_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting — a watermark-state write failure, a module load failure, or the deadline aborting mid-pass inside the route-shadow-eval-sync job',
    title: 'Route shadow-eval pass keeps throwing before reporting',
  },
  'eval-failures': {
    label: 'evaluateShadowPolicy or recordShadowPolicyDecision threw per policy record — the request row\'s watermark still advanced, so those shadow records are permanently skipped while the pass reports \'read\'',
    title: 'Route shadow-eval keeps dropping request records at evaluation',
  },
  'evidence-deferred': {
    label: 'state \'deferred\' — every required evidence read (route sources, router outcomes, controller-quality receipts) threw with valid request rows still pending',
    title: 'Route shadow-eval keeps deferring on failed evidence reads',
  },
  'deferred-rows': {
    label: 'valid request rows remain beyond the per-run evaluation cap, after an evidence-read failure, or at abort — the request backlog drains slower than it fills or keeps getting interrupted',
    title: 'Route shadow-eval request backlog keeps outpacing the per-run cap',
  },
  'invalid-rows': {
    label: 'request lines failed parseShadowRouteRequestRow — permanently skipped as the watermark advances; recurring invalid rows mean the `phm route decide` writer drifted from the reader contract or appends keep landing torn',
    title: 'Route shadow-eval keeps skipping malformed request rows',
  },
};

/**
 * The request journal's description for src-requests-<state> signals:
 * the path, what evidence it carries, and its short name for titles.
 */
const REQUESTS_SOURCE = {
  path: 'metrics/route.shadow-requests.jsonl under the runs dir',
  role: 'the sampled dispatch route-request journal — the fold\'s only input',
  short: 'the route-request journal',
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  unreadable: 'reports \'unreadable\' — a permission, custody, torn-environment or unstable-read failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the journal path',
};

export interface RouteShadowEvalItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-route-shadow-eval.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-route-shadow-eval.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default ROUTE_SHADOW_EVAL_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default ROUTE_SHADOW_EVAL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pass row exactly as the journal's append functions write it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, state, signals[], detail} flattened for the fold. */
export interface RouteShadowEvalPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail. Returns null for
 * a corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass. The fold
 * re-checks the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): RouteShadowEvalPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > ROUTE_SHADOW_EVAL_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > ROUTE_SHADOW_EVAL_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    state: state as RouteShadowEvalPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  signal: string;
  /** Adverse rows carrying this signal inside the window. */
  rows: number;
  /** Distinct UTC days the carrying rows span. */
  days: Set<string>;
  /** Prompt-safe example detail lines (scrubbed, bounded). */
  examples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

export interface RouteShadowEvalFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: RouteShadowEvalPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: RouteShadowEvalPassRow | null;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pass rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] plus the newest-row verdicts. Pure: the
 * same rows always yield the same fold, and rows that cannot be
 * placed inside the window are counted, never guessed. The newest
 * row decides whether the pass is alive and how it ended; a fresh
 * adverse row keeps its signal cells eligible and a fresh 'ok' row
 * suppresses them (the condition recovered).
 */
export function foldRouteShadowEvalPasses(
  rows: readonly RouteShadowEvalPassRow[],
  nowMs: number,
  windowMs: number,
): RouteShadowEvalFold {
  const fold: RouteShadowEvalFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + ROUTE_SHADOW_EVAL_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: RouteShadowEvalPassRow | null = null;
  let newestClean: RouteShadowEvalPassRow | null = null;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      if (newest === null || row.atMs >= newest.atMs) newest = row;
      if (row.signals.length === 0 && (newestClean === null || row.atMs >= newestClean.atMs)) newestClean = row;
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(signal, accum);
      }
      accum.rows++;
      accum.days.add(day);
      if (example !== null && example !== '' && accum.examples.length < MAX_EXAMPLE_DETAILS && !accum.examples.includes(example)) {
        accum.examples.push(example);
      }
      accum.firstMs = accum.firstMs === null ? row.atMs : Math.min(accum.firstMs, row.atMs);
      accum.lastMs = accum.lastMs === null ? row.atMs : Math.max(accum.lastMs, row.atMs);
    }
  }
  fold.newest = newest;
  fold.newestClean = newestClean;
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pass has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". Recency is measured
 * from the fold's clock, not the newest row: rotating failure modes
 * each stay reportable while they keep occurring, where a "newest row
 * must carry the signal" rule would let the latest failure mode
 * silence the others; only a signal-free pass landing after the
 * signal's last sighting proves recovery.
 */
export function routeShadowEvalCells(fold: RouteShadowEvalFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - ROUTE_SHADOW_EVAL_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < ROUTE_SHADOW_EVAL_MIN_PASSES || accum.days.size < ROUTE_SHADOW_EVAL_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-route-shadow-eval.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRouteShadowEvalPass / appendRouteShadowEvalPassError in src/core/improve/route-shadow-eval-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncRouteShadowEvaluations (src/core/router/shadow-request-sync.ts), the daemon\'s route-shadow-eval-sync off-tick job that folds the route.shadow-request.v1 rows `phm route decide` appends per sampled dispatch past a byte-offset watermark, evaluates each against every registered shadow policy through evaluateShadowPolicy, and appends the advisory route.shadow.v1 records to metrics/route.shadow.jsonl — the prospective matched evidence route-shadow-starvation-backlog and shadow-route-backlog read. Until the journal existed the pass\'s whole verdict was reduced to the bare state word on the tick ledger and every tally was dropped, so a channel dropping records at evaluation, deferring its backlog or skipping malformed rows looked identical to a healthy quiet window — state:\'read\' either way.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the route-shadow-eval-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), typed-route sampling is genuinely off so no route decide requests exist to evaluate (a missing request journal is a designed absence, never a signal — verify route.explain.jsonl for observed typed-route rows before calling the channel dark), the request backlog is legitimately capped-draining (deferred_rows inside MAX_SHADOW_EVALS_PER_RUN per pass is designed backpressure — sustained deferral across days is not), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: string; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  const rest = signal.slice(4);
  // The only source name is 'requests'; the state suffix may contain dashes ('not-file').
  const prefix = 'requests-';
  if (!rest.startsWith(prefix)) return null;
  const state = rest.slice(prefix.length);
  return REQUEST_STATES.has(state) ? { name: 'requests', state } : null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    return `the route shadow-eval fold — ${REQUESTS_SOURCE.path} (${REQUESTS_SOURCE.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so no request rows reached evaluation`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the route-shadow-eval pass — it keeps recording '${signal}'`
    : `the route-shadow-eval pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const stateWord = parts.state === 'unreadable' ? 'unreadable'
      : 'not a regular file';
    return `Route shadow-eval keeps finding ${REQUESTS_SOURCE.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Route shadow-eval keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: RouteShadowEvalFold, repo: string): string {
  const windowDays = Math.round(ROUTE_SHADOW_EVAL_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled route shadow-evaluation fold on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${ROUTE_SHADOW_EVAL_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the route.shadow.jsonl prospective-evidence channel is degraded while the daemon looks healthy.`,
    '',
    `The route-shadow-eval-sync off-tick job (syncRouteShadowEvaluations in src/core/router/shadow-request-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds the route.shadow-request.v1 rows \`phm route decide\` appends per sampled dispatch past a byte-offset watermark (metrics/route.shadow-eval.json), evaluates each against every registered shadow policy through evaluateShadowPolicy on evaluation-time sources/outcomes/quality receipts, and appends the advisory route.shadow.v1 records to metrics/route.shadow.jsonl — dispatched:false always, the matched evidence route-shadow-starvation-backlog and shadow-route-backlog fold toward any live routing change. Until appendRouteShadowEvalPass journaled each pass the tick wrapper kept only the state word — every degraded verdict the sync computed was discarded except for the tick ledger's throw-on-degraded mapping, and the per-policy 'failed' tally that names permanently skipped evidence was not even reported. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-requests-*' signal reproduce the read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the metrics/ directory, file ownership and mode (readJournalRange refuses symlinks, non-regular files and unstable reads — a directory at the path reports 'not-file', a permission or custody failure 'unreadable'), and whether \`phm route decide\` is actually being sampled (typed routing active — dispatchd's observe_typed_route samples the first ready queue row per tick, so an idle queue writes no requests and a missing journal is a designed absence, not this signal); for 'eval-failures' find which policy evaluation or recordShadowPolicyDecision append throws — a broken route.shadow.jsonl append path or a throwing evaluateShadowPolicy on a specific request shape both count 'failed' while the watermark advances past the row, so reproduce by replaying the newest request rows through the sync directly; for 'evidence-deferred' check which of the three required evidence reads fails — loadRouteSources, readRouterOutcomes or readControllerQuality — since one throw defers every valid pending row; for 'deferred-rows' check whether the request journal genuinely outpaces MAX_SHADOW_EVALS_PER_RUN (100 evaluations per pass, every twentieth tick) or passes keep aborting mid-drain; for 'invalid-rows' read the first failing request line and compare it to parseShadowRouteRequestRow's contract — the \`phm route decide\` writer and the sync reader share routeRequestSchema, so drift means one side changed without the other; for 'pass-error' find which call threw inside the job — the watermark state write (writeSyncState under metrics/route.shadow-eval.json) is the only throwing write on the happy path. A designed absence — a missing request journal on an install whose sampling never ran, deduped offsets, cap-bounded deferrals inside one pass's allowance, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `route-shadow-eval-degraded-${sha(`route-shadow-eval-degraded:${state}`)}`;
  return {
    id,
    title: 'Route shadow-eval pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's route shadow-eval pass journal at metrics/improve-route-shadow-eval.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled shadow-evaluation fold writes can no longer be folded, so a degraded or dead route.shadow.jsonl producer lane would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendRouteShadowEvalPass functions in src/core/improve/route-shadow-eval-pass-journal.ts inside the daemon\'s route-shadow-eval-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no route-shadow-eval-sync pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'route-shadow-eval',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: RouteShadowEvalFold, repo: string): CloudBacklogItem {
  return {
    id: `route-shadow-eval-${sha(`route-shadow-eval:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'route-shadow-eval',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the route shadow-eval
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function routeShadowEvalPassBacklogItems(opts: RouteShadowEvalItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : ROUTE_SHADOW_EVAL_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, ROUTE_SHADOW_EVAL_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: RouteShadowEvalPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldRouteShadowEvalPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = routeShadowEvalCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? ROUTE_SHADOW_EVAL_BACKLOG_MAX_ITEMS, ROUTE_SHADOW_EVAL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
