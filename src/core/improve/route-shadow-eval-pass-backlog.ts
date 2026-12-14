/**
 * Route-shadow-eval pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. syncRouteShadowEvaluations
 * (src/core/router/shadow-request-sync.ts) is the daemon's
 * `route-shadow-eval-sync` off-tick job on the self-improvement
 * cadence (every twentieth maintenance tick while selfImprove is
 * armed, launched in src/core/daemon/loop.ts): it folds the
 * route.shadow-request.v1 rows `phm route decide` appends per
 * sampled dispatch past a byte-offset watermark through
 * evaluateShadowPolicy on fresh route sources, router outcomes and
 * controller-quality receipts, and appends the advisory
 * route.shadow.v1 records — the prospective matched evidence the
 * class-failure-avoidance promotion gate requires and the
 * tune-weights shadow policy's first consumer replays — that
 * `phm route shadow report`, `phm route explain`'s
 * shadow_comparison, the router-tune cohort shadow block and the
 * shadow backlogs all read. Until route-shadow-eval-pass-journal.ts
 * its whole {state, requests_seen, invalid_rows, evaluated, failed,
 * deferred_rows, offset} result was returned to the tick wrapper and
 * dropped except for the ok/degraded/skipped verdict the tick ledger
 * kept — and the verdict cannot see inside a 'read' pass: valid
 * rows whose evaluate/record calls threw were counted 'failed',
 * permanently skipped and still settled ok while route.shadow.jsonl
 * starved; a 'deferred' pass (the evidence bundle read failing with
 * rows pending) and a broken request journal degraded the run but
 * named no cause; and a pass that threw before reporting left only
 * the tick ledger's error bit.
 * appendRouteShadowEvalPass now writes one bounded {v:1, at, state,
 * signals[], detail} row per completed pass to
 * <runsDir>/metrics/improve-route-shadow-eval-sync.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * plus 'pass-error' rows for passes that threw before reporting.
 * routeShadowEvalSyncPassBacklogItems folds that journal into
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
 *    signal cell emits only at ROUTE_SHADOW_EVAL_SYNC_MIN_PASSES
 *    adverse rows inside the window AND
 *    ROUTE_SHADOW_EVAL_SYNC_MIN_DAYS distinct UTC days, only while
 *    the signal's last sighting sits inside the
 *    ROUTE_SHADOW_EVAL_SYNC_SIGNAL_RECENT_HOURS recency bound, and
 *    only while no signal-free pass has landed after that sighting —
 *    a condition the pass has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring.
 *  - NO STALL ITEM, deliberately: the pass launches only while
 *    selfImprove is armed and the tick count lands on the cadence —
 *    designed silences this fold cannot see (the self-improvement
 *    flag lives in fleet config the backlog does not read, and a
 *    stopped daemon journals nothing anywhere). Silence is a
 *    designed absence here, the same call the sibling pass feeds
 *    make for their on-cadence jobs; the degraded journal and
 *    recurring-signal cells are the whole feed.
 *  - Fleet machinery only: the journal describes this install's runs
 *    dir and its shadow-evaluation pipeline — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is
 *    downstream: the item id hashes the signal key, never the
 *    counts or timestamps, so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; a pass that
 *    recovers simply stops re-adding.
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
export const ROUTE_SHADOW_EVAL_SYNC_BACKLOG_MAX_ITEMS = 8;
const ROUTE_SHADOW_EVAL_SYNC_ITEM_HARD_MAX = 16;
/** A signal cell emits only at this many adverse rows inside the window... */
export const ROUTE_SHADOW_EVAL_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const ROUTE_SHADOW_EVAL_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const ROUTE_SHADOW_EVAL_SYNC_WINDOW_HOURS = 168;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. The pass runs every twentieth self-improvement tick,
 * so a day of silence already means many missed cadences or a
 * recovered condition.
 */
export const ROUTE_SHADOW_EVAL_SYNC_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one row per cadence pass keeps months inside this. */
const ROUTE_SHADOW_EVAL_SYNC_TAIL_BYTES = 512 * 1024;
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
const ROUTE_SHADOW_EVAL_SYNC_FUTURE_SKEW_MS = 60_000;

const PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** The one source cell the writer's src-<name>-<state> signals name. */
type SourceName = 'requests';

const SOURCE_NAMES: readonly SourceName[] = ['requests'];

/** Per-source read states the writer signals on — the vocabulary src-<name>-<state> draws from. */
const SOURCE_STATES: Record<SourceName, ReadonlySet<string>> = {
  // 'missing' never signals — an unrecorded request journal is the
  // designed absence on an install whose dispatchd never sampled a
  // ready row (or whose fleet is idle); only the broken-file answers
  // are adverse.
  requests: new Set(['unreadable', 'not-file']),
};

/** Human-facing names for the pass-level signal keys, used across titles and prompts. */
const PASS_SIGNAL_LABELS: Record<string, { label: string; title: string }> = {
  'pass-error': {
    label: 'the pass threw before reporting — a module load, evidence-read setup or deadline failure inside the tick wrapper, journaled by appendRouteShadowEvalPassError',
    title: 'Route-shadow eval pass keeps throwing before reporting',
  },
  'evidence-deferred': {
    label: 'the pass deferred — the route-sources/outcomes/quality evidence bundle read threw while valid request rows still waited, freezing the watermark so no shadow record could be evaluated',
    title: 'Route-shadow eval keeps deferring on failed evidence reads',
  },
  'invalid-rows': {
    label: 'request rows failed the route.shadow-request.v1 producer contract and were permanently skipped — producer dialect drift or journal corruption the pass cannot repair',
    title: 'Route-shadow eval keeps skipping malformed request rows',
  },
  'rows-failed': {
    label: 'valid request rows whose evaluation or route.shadow.jsonl record append threw were counted and skipped forever — the pass still reported \'read\' while prospective shadow evidence silently dropped',
    title: 'Route-shadow eval keeps failing row evaluations or appends',
  },
  'deferred-rows': {
    label: 'valid request rows were left past the per-run cap — the request backlog drains slower than production feeds it, so the shadow journal accrues stale requests',
    title: 'Route-shadow eval keeps deferring rows past its per-run cap',
  },
};

/**
 * Per-source descriptions for src-<name>-<state> signals: the path,
 * what evidence it carries, and its short name for titles.
 */
const SOURCE_LABELS: Record<SourceName, { path: string; role: string; short: string }> = {
  requests: {
    path: 'metrics/route.shadow-requests.jsonl',
    role: 'the route.shadow-request.v1 journal — the sync\'s only input, appended by `phm route decide` on each dispatchd-typed-route sample',
    short: 'the request journal',
  },
};

const SOURCE_STATE_TEXT: Record<string, string> = {
  unreadable: 'reports \'unreadable\' — a permission, custody, symlink or torn-environment failure',
  'not-file': 'reports \'not-file\' — a directory or other non-file sits at the journal path',
};

export interface RouteShadowEvalSyncPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-route-shadow-eval-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-route-shadow-eval-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default ROUTE_SHADOW_EVAL_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default ROUTE_SHADOW_EVAL_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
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
export interface RouteShadowEvalSyncPassRow {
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
function projectRow(value: unknown): RouteShadowEvalSyncPassRow | null {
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
    state: state as RouteShadowEvalSyncPassRow['state'],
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

export interface RouteShadowEvalSyncPassFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Newest retained row by timestamp — the journal's last word on whether the pass is alive and how it ended. */
  newest: RouteShadowEvalSyncPassRow | null;
  /** Newest signal-free ('ok') row — a clean pass newer than a signal's last sighting is recovery evidence. */
  newestClean: RouteShadowEvalSyncPassRow | null;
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
export function foldRouteShadowEvalSyncPasses(
  rows: readonly RouteShadowEvalSyncPassRow[],
  nowMs: number,
  windowMs: number,
): RouteShadowEvalSyncPassFold {
  const fold: RouteShadowEvalSyncPassFold = { cells: new Map(), newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + ROUTE_SHADOW_EVAL_SYNC_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pass is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pass look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pass
  // alive nor mark a recovery, so they never become the newest.
  let newest: RouteShadowEvalSyncPassRow | null = null;
  let newestClean: RouteShadowEvalSyncPassRow | null = null;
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
export function routeShadowEvalSyncPassCells(fold: RouteShadowEvalSyncPassFold): SignalAccum[] {
  const recentFloorMs = fold.nowMs - ROUTE_SHADOW_EVAL_SYNC_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < ROUTE_SHADOW_EVAL_SYNC_MIN_PASSES || accum.days.size < ROUTE_SHADOW_EVAL_SYNC_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-route-shadow-eval-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendRouteShadowEvalPass / appendRouteShadowEvalPassError in src/core/improve/route-shadow-eval-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncRouteShadowEvaluations (src/core/router/shadow-request-sync.ts), the daemon\'s route-shadow-eval-sync off-tick job that folds the route.shadow-request.v1 rows `phm route decide` appends per sampled dispatch past its byte-offset watermark through evaluateShadowPolicy on fresh route sources, router outcomes and controller-quality receipts, and appends the advisory route.shadow.v1 records `phm route shadow report`, `phm route explain`\'s shadow_comparison, the router-tune cohort shadow block and the shadow backlogs read — the prospective matched evidence the class-failure-avoidance promotion gate requires and the tune-weights replay accrues — on the self-improvement cadence. Until the journal existed the pass\'s whole result was dropped except for the tick ledger\'s ok/degraded/skipped verdict: a \'read\' pass whose every evaluate/record call threw still settled ok while route.shadow.jsonl starved, a \'deferred\' pass named no cause, and a thrown pass left only the tick ledger\'s error bit.';

const NO_CHANGE = 'If the condition was a bounded incident the later passes recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), self-improvement was turned off or the daemon stopped (the route-shadow-eval-sync job launches only while selfImprove is armed on the off-tick cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), the fleet is genuinely idle (for \'src-requests-*\' verify dispatchd\'s observe_typed_route is still sampling ready queue rows and `phm route decide` still appends — a quiet fleet and a dark producer both leave the request journal absent, which is why \'missing\' never signals; count metrics/route.explain.jsonl observed rows as the routing-activity witness the way route-shadow-starvation-backlog does), the request journal legitimately does not exist yet on this install (no sampled dispatch has ever recorded one — a designed absence the writer does not signal), or repairing the cause needs an owner decision (credentials, billing, a protected gate, or the host-pinned dispatcher machinery — report no-change and name the evidence).';

/** Split a src- signal into its source name and read state; null for pass-level keys or foreign shapes. */
function sourceSignalParts(signal: string): { name: SourceName; state: string } | null {
  if (!signal.startsWith('src-')) return null;
  for (const name of SOURCE_NAMES) {
    const prefix = `src-${name}-`;
    if (!signal.startsWith(prefix)) continue;
    const state = signal.slice(prefix.length);
    return SOURCE_STATES[name].has(state) ? { name, state } : null;
  }
  return null;
}

function signalKindText(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    return `the route-shadow eval pass — ${spec.path} (${spec.role}) ${SOURCE_STATE_TEXT[parts.state] ?? `reports '${parts.state}'`}, so no request row could be folded`;
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  return spec === undefined
    ? `the route-shadow eval pass — it keeps recording '${signal}'`
    : `the route-shadow eval pass — ${spec.label}`;
}

function signalTitle(signal: string): string {
  const parts = sourceSignalParts(signal);
  if (parts !== null) {
    const spec = SOURCE_LABELS[parts.name];
    const stateWord = parts.state === 'unreadable' ? 'unreadable' : 'not a regular file';
    return `Route-shadow eval keeps finding ${spec.short} ${stateWord}`.slice(0, MAX_TITLE_CHARS);
  }
  const spec = PASS_SIGNAL_LABELS[signal];
  if (spec !== undefined) return spec.title.slice(0, MAX_TITLE_CHARS);
  return `Route-shadow eval keeps recording '${signal.slice(0, 60)}'`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: RouteShadowEvalSyncPassFold, repo: string): string {
  const windowDays = Math.round(ROUTE_SHADOW_EVAL_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled route-shadow evaluation on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pass row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${ROUTE_SHADOW_EVAL_SYNC_SIGNAL_RECENT_HOURS} hours with no clean pass since, so the prospective shadow-policy evidence pipeline is degraded while the daemon looks healthy.`,
    '',
    `The route-shadow-eval-sync off-tick job (syncRouteShadowEvaluations in src/core/router/shadow-request-sync.ts, launched from src/core/daemon/loop.ts on the self-improvement cadence) folds the route.shadow-request.v1 rows \`phm route decide\` appends per sampled dispatch past its byte-offset watermark through evaluateShadowPolicy on fresh route sources, router outcomes and controller-quality receipts, and appends the advisory route.shadow.v1 records the shadow report, \`phm route explain\`'s shadow_comparison, the router-tune cohort shadow block and the shadow backlogs read — the matched evidence the class-failure-avoidance promotion gate requires and the tune-weights replay accrues — so a dark fold or journal starves every future shadow verdict. Until appendRouteShadowEvalPass journaled each pass the tick wrapper kept only the ok/degraded/skipped verdict — and a 'read' pass whose evaluate/record calls all threw still settled ok. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for a 'src-requests-*' signal reproduce the request journal's bounded read — check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs for the daemon process vs this read), the metrics/ directory, file ownership and mode (readJournalRange refuses symlinks and non-regular files), and whether \`phm route decide\` still appends route.shadow-request.v1 rows (count them under the resolved metrics/route.shadow-requests.jsonl directly, and check metrics/route.explain.jsonl observed rows as the routing-activity witness); for 'evidence-deferred' find which of the three evidence reads (loadRouteSources, readRouterOutcomes, readControllerQuality — the tune-weights weights read is best-effort and cannot defer) keeps throwing inside syncRouteShadowEvaluations, since the result collapses them into one 'deferred' verdict — reproduce each read against the resolved runs dir; for 'invalid-rows' inspect the retained request journal tail for rows failing parseShadowRouteRequestRow — producer dialect drift or a foreign writer; for 'rows-failed' check whether recordShadowPolicyDecision's append to metrics/route.shadow.jsonl is refusing (path, mode, custody) or evaluateShadowPolicy is throwing on a request class — the failed tally counts evaluate+record throws together and the row's detail quotes the pass tallies; for 'deferred-rows' check whether request production outpaces the per-run drain — MAX_SHADOW_REQUESTS_PER_RUN request rows on the default budget (or the explicit maxEvals record cap) — count pending valid rows past metrics/route.shadow-eval.json's watermark offset; for 'pass-error' find which call threw inside the tick wrapper before the pass reported — the bounded error text rides the row's detail. A designed absence — a missing request journal (no sampled dispatch has ever recorded one), an empty drained window, self-improvement off — emits no signal and still journals its tallies. If the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `route-shadow-eval-sync-degraded-${sha(`route-shadow-eval-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Route-shadow eval pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's route-shadow eval pass journal at metrics/improve-route-shadow-eval-sync.jsonl under the runs dir reads as '${state}' — the per-pass evidence the scheduled shadow-policy evaluation writes can no longer be folded, so a degraded or dead prospective-evidence pipeline would go dark exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendRouteShadowEvalPass functions in src/core/improve/route-shadow-eval-pass-journal.ts inside the daemon\'s route-shadow-eval-sync off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no route-shadow-eval pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function signalItem(accum: SignalAccum, fold: RouteShadowEvalSyncPassFold, repo: string): CloudBacklogItem {
  return {
    id: `route-shadow-eval-sync-${sha(`route-shadow-eval-sync:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: scrubSecrets(signalPrompt(accum, fold, repo)),
    area: 'route-shadow',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the route-shadow-eval
 * pass journal. Total: a missing journal yields no items (no pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery. There
 * is deliberately no stall item: the pass launches only while
 * self-improvement is armed on the off-tick cadence, so silence is a
 * designed absence this fold cannot distinguish from a dead daemon.
 */
export async function routeShadowEvalSyncPassBacklogItems(opts: RouteShadowEvalSyncPassItemsOptions): Promise<CloudBacklogItem[]> {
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
      : ROUTE_SHADOW_EVAL_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, ROUTE_SHADOW_EVAL_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: RouteShadowEvalSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldRouteShadowEvalSyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = routeShadowEvalSyncPassCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? ROUTE_SHADOW_EVAL_SYNC_BACKLOG_MAX_ITEMS, ROUTE_SHADOW_EVAL_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
