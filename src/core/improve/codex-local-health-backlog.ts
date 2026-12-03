/**
 * codex-local-health-backlog.ts — fold the dispatcher's codex-local
 * backend health verdicts into the improvement backlog.
 *
 * Source: the runs-ROOT append-only journal
 * `<runsDir>/dispatch-events.log` — the file contrib/mac/dispatchd.py's
 * ev() appends `<local 'YYYY-MM-DD HH:MM:SS'> <body>` lines to each
 * tick (a different stream from queue/dispatch-events.log, the planner
 * journal, and from queue/lane-target-changes.log, the TypeScript
 * lane-capacity audit log). The codex-local lane — the fleet's
 * loopback model backend on 127.0.0.1:8123 — is gated each tick by a
 * lazy probe: dispatchd.py's _local_healthy() opens one GET against
 * LOCAL_HEALTH ("http://127.0.0.1:8123/v1/models") with a 2 s timeout
 * through a ProxyHandler({}) opener (environment proxies ignored),
 * and any error, timeout or non-200 reads unhealthy. local_ok resets
 * per tick and is evaluated at most once: while the market view is
 * built, a job whose preferred_lane is codex-local records
 * view['codex-local'].unavailable = 'local_unhealthy' (a
 * work-market.jsonl rejected_lanes code — the unfed feed's domain),
 * and when the market's chosen lane is codex-local the claim path
 * requeues the ready line and — only when this was the tick's first
 * health evaluation — records one line:
 *
 *   codex-local unhealthy (http://127.0.0.1:8123/v1/models); codex-local jobs requeued this tick
 *
 * Until now the family had no reader: the line is the only journal
 * trace of the claim-path health verdict (the market-view path leaves
 * local_unhealthy rejected_lanes codes the unfed feed already folds,
 * queue/status.json's lanes.omlx.healthy field covers only omlx —
 * codex-local health never reaches status.json at all — and
 * launch-retry's local-backend-unavailable cells fold post-launch
 * connection failures, jobs that launched and could not reach the
 * backend), while unfed-capacity measures slot starvation, not
 * backend health — so a local model backend that kept failing its
 * probe and silently requeueing codex-local work tick after tick
 * never became work.
 *
 * Honesty rules this feed keeps:
 *  - Read-only, bounded: the journal is read through readLedgerTail at
 *    CODEX_LOCAL_TAIL_BYTES (the same 8 MiB the sibling fleet folds
 *    read this log at); a truncated tail is stated in every prompt as
 *    a lower bound, never hidden.
 *  - Recurring evidence only: a cell emits at CODEX_LOCAL_MIN_ROWS
 *    recorded verdicts across CODEX_LOCAL_MIN_DAYS distinct UTC days
 *    inside the CODEX_LOCAL_WINDOW_HOURS window — the same bars the
 *    sibling per-tick folds apply, so one restart blip stays context,
 *    not a cell.
 *  - The line is a lower bound on unhealthy ticks, and the prompt
 *    says so: the probe is lazy (once per tick, only while codex-local
 *    work is in play) and the ev() fires only when the tick's first
 *    health evaluation ran on the launch-claim path — a tick whose
 *    first probe ran while building a codex-local-preferred job's
 *    market view records local_unhealthy rejection codes in
 *    metrics/work-market.jsonl instead, with no journal line, and a
 *    tick with no codex-local demand probes nothing at all. The
 *    wider rejection picture lives in the unfed feed's cells.
 *  - One row per tick at most and no job ids: each line records that
 *    one or more codex-local-bound jobs were requeued that tick; the
 *    line does not count them, and prompts never claim a job total.
 *  - The probed endpoint is recorded verbatim per row (bounded
 *    tally): the pinned writer always emits the LOCAL_HEALTH
 *    constant, so a different endpoint is itself evidence — quoted,
 *    never assumed away.
 *  - Prefix-scoped drift: only rows opening with the 'codex-local '
 *    family prefix (or the bare token) are this feed's evidence.
 *    Timestamped rows outside it — including the journal's other
 *    lowercase lines — are other feeds' evidence or another writer's
 *    verdicts and are skipped, never counted malformed. Family rows
 *    with an empty body count malformed (the sibling bare-body
 *    accounting); family bodies outside the pinned grammar land in
 *    the single 'fleet:unrecognized' drift cell with bounded scrubbed
 *    samples — pinned-writer drift stays visible, never silently
 *    classified.
 *  - Window context: in-window LAUNCH lines whose lane field is
 *    codex-local are counted as the lane's own recovery evidence —
 *    launches mean the backend answered at those ticks, so unhealthy
 *    rows interleaved with launches read as flapping, not a solid
 *    outage. Launches are window-scoped, never lifetime claims.
 *  - The log's local wall-time stamps carry no zone; reading them as
 *    UTC keeps every row on one clock — the same convention
 *    queue-gate-backlog.ts and the other dispatch-events.log folds
 *    apply to this journal.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch machinery and carries no repo column, so items emit only
 *    when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply. Dedup
 *    is downstream: the item id hashes the cell kind only (never
 *    counts, endpoints or timestamps), so a refresh re-derives the
 *    same id while the pattern persists and a quiet window simply
 *    stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are bounded by kind diversity (two). */
export const CODEX_LOCAL_MAX_ITEMS = 10;
const CODEX_LOCAL_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const CODEX_LOCAL_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds (route-journal, lane-capacity, disk-guard, queue-gate,
 * ready-skip, devin-route, reap-timeout) read this log at. At the
 * observed dispatch cadence that covers several days of ticks; prompts
 * state any truncation as a lower bound.
 */
export const CODEX_LOCAL_TAIL_BYTES = 8 * 1024 * 1024;
/** Recorded verdicts a cell needs inside the window… */
export const CODEX_LOCAL_MIN_ROWS = 3;
/** …all inside this many distinct UTC days. */
export const CODEX_LOCAL_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd.py's ev() appends to (never queue/dispatch-events.log, a different stream). */
export const CODEX_LOCAL_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: health evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct body samples quoted on the unrecognized cell before the remainder is summarized. */
const MAX_CELL_SAMPLES = 3;
/** Per-sample character cap inside a prompt. */
const MAX_SAMPLE_CHARS = 160;
/** Distinct probed endpoints quoted on the unhealthy cell before the remainder is summarized. */
const MAX_CELL_ENDPOINTS = 3;
/** Per-endpoint character cap inside a prompt. */
const MAX_ENDPOINT_CHARS = 120;

const fieldText = (value: string, max: number): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

export interface CodexLocalHealthItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default CODEX_LOCAL_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default CODEX_LOCAL_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The cell-forming verdict kind; 'unrecognized' is the drift bucket. */
export type CodexLocalHealthKind = 'unhealthy';
export type CodexLocalHealthDetail = CodexLocalHealthKind | 'unrecognized';

export interface CodexLocalHealthCell {
  /** The kind itself — 'unhealthy' — or 'fleet:unrecognized' for bodies outside the pinned grammar. */
  cellKey: string;
  kind: CodexLocalHealthDetail;
  /** Total recorded rows folded into the cell. */
  rows: number;
  /** Distinct UTC days the cell's rows span inside the window. */
  days: number;
  /** ISO bounds of the cell's recorded rows; null when none carried a usable timestamp. */
  firstSeen: string | null;
  lastSeen: string | null;
  /** Probed endpoints with row counts on the unhealthy cell, most frequent first; empty on drift. */
  endpoints: { endpoint: string; rows: number }[];
  /** Distinct endpoints seen on the unhealthy cell — exceeds endpoints.length when the tally was capped. */
  endpointDistinct: number;
  /** Up to MAX_CELL_SAMPLES recorded bodies on the unrecognized cell, scrubbed and capped; empty on typed cells. */
  samples: string[];
}

export interface CodexLocalHealthFold {
  cells: CodexLocalHealthCell[];
  /**
   * Structurally broken timestamped rows, family rows with an empty
   * body, and rows whose stamp fails the calendar check. Timestamped
   * rows outside the 'codex-local ' family prefix are other feeds'
   * evidence and are never counted here.
   */
  malformedLines: number;
  /** In-window LAUNCH lines whose lane field is codex-local — the lane's own recovery evidence, window-scoped. */
  codexLocalLaunches: number;
  /** ISO bound of the first recorded codex-local launch inside the window; null when none. */
  launchFirstSeen: string | null;
  /** ISO bound of the last recorded codex-local launch inside the window; null when none. */
  launchLastSeen: string | null;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * queue-gate-backlog.ts and the other dispatch-events.log folds apply
 * to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

const LINE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (.*)$/;
/**
 * This feed's family prefix: the writer's line opens 'codex-local
 * unhealthy (…)' — lowercase, so it never collides with the
 * uppercase-verb events the sibling folds own. The bare token
 * 'codex-local' counts as family too (an empty-body corrupt row);
 * 'codex-localfoo' does not — the space (or end-of-line) boundary
 * keeps lookalike prefixes out.
 */
const FAMILY_HEAD = 'codex-local ';
/**
 * The pinned body grammar, anchored, matched against the whole
 * post-timestamp remainder: 'codex-local unhealthy (<endpoint>);
 * codex-local jobs requeued this tick'. The endpoint is the
 * writer's LOCAL_HEALTH constant rendered verbatim — captured as
 * evidence, never validated against a guessed value.
 */
const GRAMMAR = /^codex-local unhealthy \(([^()\s]+)\); codex-local jobs requeued this tick$/;
/** LAUNCH rows carry 'LAUNCH <job> <repo> <lane> <tier>' — the lane field is the fourth token of the split remainder (index 3), with the tier field behind it. */
const LAUNCH_VERB = 'LAUNCH ';
const LAUNCH_MIN_TOKENS = 5;
const LAUNCH_LANE_INDEX = 3;
const CODEX_LOCAL_LANE = 'codex-local';

interface ParsedRow {
  ms: number;
  /** 'cell' for the pinned unhealthy grammar, 'drift' for family bodies outside it. */
  kind: 'cell' | 'drift';
  /** The recorded probed endpoint on 'cell' rows; null on drift. */
  endpoint: string | null;
  /** The recorded remainder — kept verbatim (bounded) as drift evidence. */
  body: string;
}

/**
 * Parse one journal line's post-timestamp remainder into a health
 * row. Returns null when the line is not this feed's evidence at all
 * (every uppercase-verb event and every other lowercase line belongs
 * to another feed), and a ParsedRow for family rows — typed for the
 * pinned grammar, 'drift' kind for a body outside it. Family rows
 * with an empty body return 'malformed'.
 */
function parseRow(rest: string, ms: number): ParsedRow | 'malformed' | null {
  const isFamily = rest === CODEX_LOCAL_LANE || rest.startsWith(FAMILY_HEAD);
  if (!isFamily) return null;
  const body = rest === CODEX_LOCAL_LANE ? '' : rest.slice(FAMILY_HEAD.length);
  // A bare family token or a whitespace-only tail is corrupt content —
  // the same malformed accounting the sibling folds apply to empty bodies.
  if (body.trim() === '') return 'malformed';

  const drift = (): ParsedRow =>
    ({ ms, kind: 'drift', endpoint: null, body: rest });

  const m = GRAMMAR.exec(rest);
  if (m === null) return drift();
  return { ms, kind: 'cell', endpoint: m[1]!, body: rest };
}

interface Acc {
  rows: number;
  days: Set<string>;
  /** Probed endpoint → row count on the unhealthy cell. */
  endpoints: Map<string, number>;
  /** Distinct endpoints seen — tracks before the display cap applies. */
  endpointDistinct: number;
  samples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

const newAcc = (): Acc => ({
  rows: 0, days: new Set(), endpoints: new Map(), endpointDistinct: 0, samples: [], firstMs: null, lastMs: null,
});

/** Record one row: bump tallies, keep the endpoint tally on typed rows and bounded distinct samples on drift, track the UTC day and time bounds. */
const touch = (acc: Acc, ms: number, row: ParsedRow): void => {
  acc.rows += 1;
  acc.days.add(dayOfMs(ms));
  if (row.endpoint !== null) {
    if (!acc.endpoints.has(row.endpoint)) acc.endpointDistinct += 1;
    acc.endpoints.set(row.endpoint, (acc.endpoints.get(row.endpoint) ?? 0) + 1);
  }
  if (row.kind === 'drift' && acc.samples.length < MAX_CELL_SAMPLES && !acc.samples.includes(row.body)) {
    acc.samples.push(row.body === '' ? '(none)' : fieldText(row.body, MAX_SAMPLE_CHARS));
  }
  acc.firstMs = acc.firstMs === null ? ms : Math.min(acc.firstMs, ms);
  acc.lastMs = acc.lastMs === null ? ms : Math.max(acc.lastMs, ms);
};

function cellOf(key: string, kind: CodexLocalHealthDetail, acc: Acc): CodexLocalHealthCell {
  const endpoints = [...acc.endpoints.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CELL_ENDPOINTS)
    .map(([endpoint, rows]) => ({ endpoint: fieldText(endpoint, MAX_ENDPOINT_CHARS), rows }));
  return {
    cellKey: key,
    kind,
    rows: acc.rows,
    days: acc.days.size,
    firstSeen: acc.firstMs === null ? null : new Date(acc.firstMs).toISOString(),
    lastSeen: acc.lastMs === null ? null : new Date(acc.lastMs).toISOString(),
    endpoints,
    endpointDistinct: acc.endpointDistinct,
    samples: acc.samples,
  };
}

/**
 * Pure: fold one journal tail into per-kind health cells plus the
 * in-window codex-local launch context. Only family rows and codex-local
 * LAUNCH rows inside [nowMs - windowHours, nowMs] count; other event
 * kinds, out-of-window rows, non-family lowercase lines and malformed
 * bodies are skipped or counted malformed per the header's rules.
 */
export function foldCodexLocalHealthEvents(
  text: string,
  nowMs: number,
  windowHours: number,
): CodexLocalHealthFold {
  const since = nowMs - windowHours * 3_600_000;
  const fold: CodexLocalHealthFold = {
    cells: [],
    malformedLines: 0,
    codexLocalLaunches: 0,
    launchFirstSeen: null,
    launchLastSeen: null,
  };
  const typed = new Map<CodexLocalHealthKind, Acc>();
  const drift = newAcc();
  let launchFirstMs: number | null = null;
  let launchLastMs: number | null = null;

  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (m === null) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > nowMs) continue;
    const rest = m[3]!;

    const parsed = parseRow(rest, ms);
    if (parsed === 'malformed') { fold.malformedLines += 1; continue; }
    if (parsed === null) {
      // Not this feed's family — the only other row shape this fold
      // reads is the lane's own LAUNCH evidence ('LAUNCH <job> <repo>
      // <lane> <tier>'; the lane field is the fourth token). A launch
      // row that does not carry the codex-local lane is another feed's
      // evidence and is skipped without comment.
      if (rest.startsWith(LAUNCH_VERB)) {
        const parts = rest.split(/\s+/);
        if (parts.length >= LAUNCH_MIN_TOKENS && parts[LAUNCH_LANE_INDEX] === CODEX_LOCAL_LANE) {
          fold.codexLocalLaunches += 1;
          launchFirstMs = launchFirstMs === null ? ms : Math.min(launchFirstMs, ms);
          launchLastMs = launchLastMs === null ? ms : Math.max(launchLastMs, ms);
        }
      }
      continue;
    }

    if (parsed.kind === 'drift') {
      touch(drift, parsed.ms, parsed);
      continue;
    }

    // kind 'cell' rows always carry the 'unhealthy' detail — 'drift'
    // continued above — so the cast narrows the union.
    const key = 'unhealthy' as CodexLocalHealthKind;
    let acc = typed.get(key);
    if (acc === undefined) {
      acc = newAcc();
      typed.set(key, acc);
    }
    touch(acc, parsed.ms, parsed);
  }

  fold.launchFirstSeen = launchFirstMs === null ? null : new Date(launchFirstMs).toISOString();
  fold.launchLastSeen = launchLastMs === null ? null : new Date(launchLastMs).toISOString();

  const cells: CodexLocalHealthCell[] = [];
  for (const [key, acc] of typed.entries()) {
    cells.push(cellOf(key, key, acc));
  }
  if (drift.rows > 0) {
    cells.push(cellOf('fleet:unrecognized', 'unrecognized', drift));
  }

  fold.cells = cells.sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: cells whose recorded health evidence reaches the recurring
 * bars — every kind needs enough recorded verdicts across enough
 * distinct UTC days (the same row/day bars the sibling per-tick folds
 * apply; the writer emits at most one row per tick, so the day bar is
 * what separates a sustained outage from a single incident). Sorted
 * by row count descending — the most persistent patterns first — then
 * day count, then cell key.
 */
export function codexLocalHealthCells(fold: CodexLocalHealthFold): CodexLocalHealthCell[] {
  return fold.cells
    .filter((cell) => cell.rows >= CODEX_LOCAL_MIN_ROWS && cell.days >= CODEX_LOCAL_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || b.days - a.days || a.cellKey.localeCompare(b.cellKey));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal contrib/mac/dispatchd.py\'s ev() writes each adapt tick (contrib/mac/restock.py, branch-gardener.py and the worktree pruners share the stream for their own verdicts), a different stream from queue/dispatch-events.log (planner events: LEADER, GUARDIAN, AUTOAUTHOR, QUEUE_* steers) and queue/lane-target-changes.log. Each tick dispatchd.py resets local_ok and probes the codex-local loopback backend lazily — _local_healthy() issues one GET against LOCAL_HEALTH (http://127.0.0.1:8123/v1/models) with a 2 s timeout through a ProxyHandler({}) opener that ignores environment proxies, and any error, timeout or non-200 reads unhealthy — at most once per tick: a job whose preferred_lane is codex-local records view.codex-local.unavailable = local_unhealthy in the market view (a work-market.jsonl rejected_lanes code), and a market-chosen codex-local job whose tick\'s first probe failed is requeued with the \'codex-local unhealthy (…)\' line. The probe, the once-per-tick caching and the ev() call are pinned, Security-reviewed ops machinery in contrib/mac that agents never edit live.';

const PINNED_NOTE = ' contrib/mac/dispatchd.py is pinned dispatcher machinery: a fix there (the probe contract, LOCAL_HEALTH, the once-per-tick lazy evaluation, the ev() line itself) needs Security review and re-pin before install — prefer evidence-backed changes in this repository\'s src/ where the cause lives (the queue producers\' codex-local hints and specs, the router weight and outcome folds, the lane-admission and market evidence readers), and document pinned-side findings for the owner rather than working around them.';

const NO_CHANGE = 'If the window has rolled forward, the pattern traced to deliberate operator state (a maintenance window, a since-restarted local model service, a since-landed supply or routing repair), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

function seenText(cell: CodexLocalHealthCell): string {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
}

function endpointsText(cell: CodexLocalHealthCell): string {
  if (cell.endpoints.length === 0) return '';
  const tally = cell.endpoints.map((e) => `'${e.endpoint}' (${e.rows} row(s))`).join(', ');
  const more = cell.endpointDistinct > cell.endpoints.length
    ? ` — ${cell.endpointDistinct} distinct endpoints recorded, top ${cell.endpoints.length} shown`
    : '';
  return ` Probed endpoint(s): ${tally}${more}.`;
}

function launchesText(fold: CodexLocalHealthFold): string {
  if (fold.codexLocalLaunches === 0) {
    return 'No LAUNCH line for the codex-local lane is recorded inside the same retained window — inside these verdicts the backend never answered a launch attempt here, though it also means no codex-local launch was recorded at all in the window.';
  }
  const span = fold.launchFirstSeen !== null && fold.launchLastSeen !== null && fold.launchFirstSeen !== fold.launchLastSeen
    ? ` (${fold.launchFirstSeen} through ${fold.launchLastSeen})`
    : '';
  return `${fold.codexLocalLaunches} LAUNCH line(s) for the codex-local lane are recorded inside the same retained window${span} — the backend answered at those ticks, so the failures read as intermittent or clustered rather than one solid outage.`;
}

function samplesText(cell: CodexLocalHealthCell): string {
  return cell.samples.length === 0 ? '' : ` Recorded body sample(s): ${cell.samples.map((s) => `'${s}'`).join(', ')}.`;
}

/** What each kind means and where to hunt — keyed by kind. */
const KIND_TEXT: Record<CodexLocalHealthDetail, { what: string; meaning: string; hunt: string }> = {
  unhealthy: {
    what: 'codex-local backend health failures',
    meaning: 'dispatchd\'s once-per-tick loopback probe of the codex-local model backend kept reading unhealthy — the claim path requeued codex-local-bound ready work tick after tick across distinct UTC days',
    hunt: 'decide which side is broken before changing anything: the loopback model backend itself — a host-side service that may be down, restarting, or slower than the probe\'s 2 s timeout (a host finding is reported, not patched here); the pinned probe contract in contrib/mac/dispatchd.py (_local_healthy, LOCAL_HEALTH, the lazy once-per-tick evaluation — Security review and re-pin to change); or this repository\'s own routing — producers minting codex-local preferred_lane hints or router weights favoring a lane whose backend is dark, and the evidence readers that should agree. Join metrics/work-market.jsonl route_decision rows for the wider local_unhealthy rejection picture this journal line undercounts (the unfed feed folds those cells), metrics/jobs.jsonl for what the requeued jobs did next, and queue/status.json for the lane\'s live running/target state. Note the omlx lane\'s health is a different evidence path — OMLX_OK projects into status.json\'s lanes.omlx.healthy field and local_unhealthy market rejections with no per-tick journal line — already covered by the unfed feed; do not expect a symmetric line here. If launches kept firing between unhealthy ticks the backend is flapping — treat it as capacity evidence, not an outage',
  },
  unrecognized: {
    what: 'unrecognized codex-local journal rows',
    meaning: 'codex-local-prefixed rows keep landing outside the writer\'s pinned body grammar — pinned-writer drift (a reworded tail, a new emit shape, a changed probe endpoint contract) or journal corruption the fold refuses to classify',
    hunt: 'read the recorded body samples and diff them against contrib/mac/dispatchd.py\'s ev("codex-local unhealthy …") call site and the _local_healthy()/LOCAL_HEALTH contract — a new legitimate emit shape means the pinned grammar in this feed (and any sibling reader of the journal) needs the new shape added deliberately, never guessed; corruption means the journal writer itself is suspect, which is pinned-side evidence to report',
  },
};

function codexLocalHealthPrompt(cell: CodexLocalHealthCell, fold: CodexLocalHealthFold, lowerBound: boolean): string {
  const text = KIND_TEXT[cell.kind];
  const recurring = `${cell.rows} recorded verdict(s)`;
  const drift = cell.kind === 'unrecognized'
    ? ' The recorded bodies sit outside the writer\'s pinned grammar — pinned-writer drift or journal corruption, never silently classified.'
    : '';
  const lowerBoundNote = cell.kind === 'unhealthy'
    ? ' Each row is one tick\'s verdict at most — the probe is lazy and the line fires only when the tick\'s first health evaluation ran on the launch-claim path, so these rows are a lower bound on unhealthy ticks; ticks whose first probe ran on the market-view path leave local_unhealthy rejection codes in metrics/work-market.jsonl instead.'
    : '';
  return [
    `Phantom's dispatcher keeps recording codex-local '${cell.kind}' verdicts — ${recurring} spanning ${cell.days} UTC day(s) inside the window, the self-improvement work this backlog exists for.`,
    '',
    `Each row is dispatchd's own per-tick record of the codex-local backend health gate: ${text.meaning}.${drift}${lowerBoundNote}${seenText(cell)}${endpointsText(cell)}${samplesText(cell)}${launchesText(fold)}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the recurring ${text.what} before changing anything: ${text.hunt}. Fix what lives here — the queue producers' codex-local hints and specs, the router weight and outcome folds, or the lane-admission and market evidence readers themselves. ${PINNED_NOTE}`,
    '',
    `If the window has rolled forward, the pattern traced to deliberate operator state, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const KIND_TITLE: Record<CodexLocalHealthDetail, string> = {
  unhealthy: 'The codex-local backend keeps failing dispatchd\'s loopback health probe',
  unrecognized: 'Unrecognized codex-local rows keep landing in the dispatch journal',
};

function codexLocalHealthItem(cell: CodexLocalHealthCell, fold: CodexLocalHealthFold, repo: string, truncated: boolean): CloudBacklogItem {
  return {
    id: `fleet-codex-local-health-${sha(`codex-local-health:${cell.cellKey}`)}`,
    title: KIND_TITLE[cell.kind].slice(0, MAX_TITLE_CHARS),
    prompt: codexLocalHealthPrompt(cell, fold, truncated),
    area: 'codex-local-health',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the dispatch-events journal's recurring codex-local
 * health cells. Total: any read or fold failure yields no items rather
 * than throwing into discovery.
 */
export async function codexLocalHealthBacklogItems(opts: CodexLocalHealthItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? CODEX_LOCAL_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, CODEX_LOCAL_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, CODEX_LOCAL_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldCodexLocalHealthEvents(tail.text, nowMs, windowHours);
    const cells = codexLocalHealthCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? CODEX_LOCAL_MAX_ITEMS, CODEX_LOCAL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => codexLocalHealthItem(cell, fold, repo, tail.truncated));
  } catch {
    return [];
  }
}
