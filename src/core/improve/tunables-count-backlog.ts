/**
 * Tunables census ledger → self-improvement backlog items.
 *
 * The launchd job `ai.ashlr.tunables-count` runs
 * ~/.ashlr-runs/bin/tunables_count.py once a day (StartInterval 86400,
 * pinned host-side ops machinery outside this repository) and appends
 * one `ashlr.tunables-count/v1` row per run to
 * <runs>/ledger/tunables-count.jsonl. Each row is a full census of the
 * fleet's own code — the ashlrai bare clones under
 * <runs>/self-aware/git, the live scripts in <runs>/bin and the
 * ai.ashlr.* LaunchAgents plists — counting numeric literals its
 * documented keyword heuristic (R1 binding, R2 call, R3 env/config
 * default, R4 flag, R5 cron, R6 launchd) flags as runtime tunables:
 * `total` raw hits, `estimated_true_tunables` (total × the embedded
 * hand-check's precision, null when no check is on record),
 * `with_external_override` (the R3 hits — env/config lookups carrying
 * an in-code default, the only pattern the census credits with an
 * override path), per-repo/per-category breakdowns, top_files, the
 * scanned-file counts, and the `ashlr.tunables-precision/v1` snapshot
 * the writer embeds from state/tunables-precision.json.
 *
 * Until now the ledger had no reader at all: the self-aware folds own
 * ledger/incidents.jsonl and its derived journals, the ops tunables
 * machinery owns state/eng-ops-tunables.json, and nothing counted how
 * fast the fleet's hard-coded knob surface grows or whether the
 * measurement underneath it stays fresh — so a census accelerating
 * past its override coverage, a precision hand-check describing a
 * population the census has long outgrown, and a knob surface that is
 * ~99.6% literals fixed in code never became work.
 * tunablesCountBacklogItems folds the bounded ledger tail into
 * discoverBacklog, one verdict per adverse condition per recorded
 * host.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no process is
 *    inspected. Missing, non-file or unreadable evidence yields no
 *    items — unknown stays unknown, never a guessed tally.
 *  - Rows count only under the writer's contract: the exact
 *    `ashlr.tunables-count/v1` schema tag, a parseable `ts` inside the
 *    window (rows stamped past the evaluation time plus the sibling
 *    feeds' one-minute future skew never count), a non-negative
 *    integer `total`, and structurally valid breakdown fields.
 *    Malformed rows are skipped, never guessed; fields the writer
 *    leaves null contribute no verdict.
 *  - Census rows are per-host snapshots, never a merged stream: the
 *    fold groups window rows by the recorded `host` (the writer's own
 *    host id, 'unknown' when absent or off-shape) and evaluates each
 *    host's census independently, so two hosts' counts can never be
 *    differenced into a growth verdict.
 *  - Growth is measured first→last inside the window only: a cell
 *    needs TUNABLES_COUNT_MIN_ROWS census rows across
 *    TUNABLES_COUNT_MIN_DAYS distinct UTC days, so one noisy pair of
 *    runs never queues a session while a sustained climb does.
 *  - The precision verdict reads the freshest embedded check on
 *    record — max `checked_at` across the host's window rows — against
 *    the latest census `total`. A row whose precision block is
 *    absent, unparseable or off-contract contributes nothing; the
 *    fold never treats a missing measurement as a stale one.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the census rows and counts are a
 *    lower bound.
 *  - The writer and the state files it embeds are pinned ops
 *    machinery. Items therefore emit only when the backlog's repo
 *    name is the fleet's own — the same last-segment rule the sibling
 *    fleet-evidence sources apply — and their prompts direct sessions
 *    to fix what this repository owns (phantom-side tunable
 *    literals, census/heuristic readers and docs) or report no-change
 *    naming pinned/host-side causes.
 *  - Dedup is downstream: the item id hashes the verdict kind and
 *    host — never the counts or timestamps — so a refresh re-derives
 *    the same id while the condition persists and a recovered census
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; at most one verdict per kind per host. */
export const TUNABLES_COUNT_MAX_ITEMS = 8;
const TUNABLES_COUNT_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const TUNABLES_COUNT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on census timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift: a row stamped further ahead
 * than the evaluation time is corrupt or replayed evidence and never
 * reaches a verdict.
 */
export const TUNABLES_COUNT_FUTURE_SKEW_MS = 60_000;
/** Census rows one growth verdict needs inside the window… */
export const TUNABLES_COUNT_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const TUNABLES_COUNT_MIN_DAYS = 2;
/** The census-growth bar: last.total at least this far above first.total. */
export const TUNABLES_COUNT_GROWTH_MIN = 0.05;
/**
 * The precision-staleness bars: the freshest embedded hand-check must
 * be at least this old relative to the latest census row, AND the
 * latest census total must exceed the check's sampled population by at
 * least this fraction — a same-day recheck or a sub-10% drift is not
 * yet unmeasured territory.
 */
export const TUNABLES_COUNT_PRECISION_MIN_AGE_MS = 3 * 24 * 60 * 60 * 1000;
export const TUNABLES_COUNT_PRECISION_DRIFT = 0.10;
/**
 * The override-gap bars: the census must be at least this large for a
 * thin override share to mean anything, and the R3 env/config-lookup
 * hits must stay under this fraction of `total`.
 */
export const TUNABLES_COUNT_OVERRIDE_MIN_TOTAL = 1000;
export const TUNABLES_COUNT_OVERRIDE_MAX_SHARE = 0.02;
/**
 * Bounded tail for the census ledger. Rows run ~13 KB (the embedded
 * precision sample dominates); the daily cadence makes the 7-day
 * window ~90 KB, so 2 MiB covers months of history and truncation is
 * stated as a lower bound when the tail still cuts.
 */
export const TUNABLES_COUNT_TAIL_BYTES = 2 * 1024 * 1024;
/** The journal's path inside the fleet runs dir. */
const TUNABLES_COUNT_LEDGER_RELATIVE = join('ledger', 'tunables-count.jsonl');
/** The only schema tag the fold accepts — anything else is not this writer's row. */
const TUNABLES_COUNT_SCHEMA = 'ashlr.tunables-count/v1';
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Recorded host aliases, repo names, categories and rule keys are writer-shaped identifiers. */
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Defensive caps on per-row breakdown fan-out so one fat row cannot dominate the fold. */
const MAX_BREAKDOWN_KEYS = 32;
const MAX_TOP_FILES = 10;
/** Per-repo and per-category deltas quoted inside one prompt before the remainder is summarized. */
const MAX_DELTA_DETAILS = 3;
const MAX_FILE_DETAILS = 3;

export type TunablesCountKind =
  /** The hit census grew ≥ TUNABLES_COUNT_GROWTH_MIN first→last inside the window. */
  | 'census-growth'
  /** The freshest embedded precision check is stale and outgrown by the latest census. */
  | 'precision-stale'
  /** The R3 env/config-lookup share of the census stays under the override bar. */
  | 'override-gap';

/** The embedded `ashlr.tunables-precision/v1` hand-check snapshot, validated. */
export interface TunablesPrecision {
  /** `checked_at` parsed to epoch ms — the check's own timestamp. */
  checkedAtMs: number;
  /** `checked_at` verbatim, for prompt evidence. */
  checkedAt: string;
  /** `checked_by`, sanitized; 'unrecorded' when absent or blank. */
  checkedBy: string;
  /** `heuristic_version`, sanitized; 'unrecorded' when absent or blank. */
  heuristicVersion: string;
  /** `sample.population_total` — the hit count the check actually sampled. */
  populationTotal: number;
  /** The recorded precision in [0, 1]. */
  precision: number;
  /** `false_positive_rate` when recorded and numeric, else null. */
  falsePositiveRate: number | null;
  /** `true_positive` / `false_positive` sample tallies when recorded, else null. */
  truePositive: number | null;
  falsePositive: number | null;
}

/** One validated census row inside the ledger tail. */
export interface TunablesCountRow {
  atMs: number;
  utcDay: string;
  /** Recorded host alias; 'unknown' when absent or outside the identifier shape. */
  host: string;
  /** Raw heuristic hits counted by the writer. */
  total: number;
  /** The writer's estimated true-tunable count (total × precision); null when no check is embedded. */
  estimatedTrue: number | null;
  /** Hits carrying the R3 env/config-lookup override marker; null when unrecorded. */
  withOverride: number | null;
  /** Recorded hits per scanned repo (identifier keys only, capped). */
  perRepo: Record<string, number>;
  /** Recorded hits per heuristic category (identifier keys only, capped). */
  perCategory: Record<string, number>;
  /** Files holding the most recorded hits, writer order preserved (capped). */
  topFiles: Array<{ repo: string; path: string; count: number }>;
  /** Total files the census scanned; null when unrecorded. */
  filesScanned: number | null;
  /** The freshest embedded precision snapshot this row carried, or null. */
  precision: TunablesPrecision | null;
}

// ---------------------------------------------------------------------------
// Parse — schema-tagged JSONL rows only, structurally valid fields only
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const nonNegativeIntOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

const positiveIntOrNull = (value: unknown): number | null => {
  const n = nonNegativeIntOrNull(value);
  return n !== null && n > 0 ? n : null;
};

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const textOr = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback;
  const text = fieldText(value);
  return text === '' ? fallback : text;
};

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function hostName(value: unknown): string {
  return typeof value === 'string' && HOST_RE.test(value) ? value : 'unknown';
}

/** Identifier-keyed count maps only; anything else contributes nothing. */
function countMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, count] of Object.entries(value).slice(0, MAX_BREAKDOWN_KEYS)) {
    if (!HOST_RE.test(key)) continue;
    const n = nonNegativeIntOrNull(count);
    if (n !== null) out[key] = n;
  }
  return out;
}

function topFiles(value: unknown): Array<{ repo: string; path: string; count: number }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ repo: string; path: string; count: number }> = [];
  for (const entry of value.slice(0, MAX_TOP_FILES)) {
    if (!isRecord(entry)) continue;
    const repo = entry['repo'];
    const path = entry['path'];
    const count = positiveIntOrNull(entry['count']);
    if (typeof repo !== 'string' || !HOST_RE.test(repo)) continue;
    if (typeof path !== 'string' || path === '') continue;
    if (count === null) continue;
    out.push({ repo, path: fieldText(path, 200), count });
  }
  return out;
}

/** The embedded snapshot's own schema tag. */
const TUNABLES_PRECISION_SCHEMA = 'ashlr.tunables-precision/v1';

/**
 * Pure: validate one row's embedded precision block. The writer copies
 * state/tunables-precision.json verbatim, so the contract is the
 * snapshot's own schema: the `ashlr.tunables-precision/v1` tag, a
 * parseable checked_at, a positive-integer sample.population_total and
 * a numeric precision in [0, 1]. Anything less is no measurement at
 * all — null, never a guessed check.
 */
function precisionBlock(value: unknown): TunablesPrecision | null {
  if (!isRecord(value) || value['schema'] !== TUNABLES_PRECISION_SCHEMA) return null;
  const checkedAt = value['checked_at'];
  if (typeof checkedAt !== 'string') return null;
  const checkedAtMs = Date.parse(checkedAt);
  if (!Number.isFinite(checkedAtMs)) return null;
  const sample = value['sample'];
  if (!isRecord(sample)) return null;
  const populationTotal = positiveIntOrNull(sample['population_total']);
  if (populationTotal === null) return null;
  const precision = finiteOrNull(value['precision']);
  if (precision === null || precision < 0 || precision > 1) return null;
  const fpRate = finiteOrNull(value['false_positive_rate']);
  return {
    checkedAtMs,
    checkedAt,
    checkedBy: textOr(value['checked_by'], 'unrecorded'),
    heuristicVersion: textOr(value['heuristic_version'], 'unrecorded'),
    populationTotal,
    precision,
    falsePositiveRate: fpRate !== null && fpRate >= 0 && fpRate <= 1 ? fpRate : null,
    truePositive: nonNegativeIntOrNull(value['true_positive']),
    falsePositive: nonNegativeIntOrNull(value['false_positive']),
  };
}

/**
 * Pure: parse ledger text into validated census rows. Only lines that
 * parse as JSON objects carrying the exact `ashlr.tunables-count/v1`
 * schema tag, a parseable `ts` and a non-negative integer `total`
 * survive; rows outside the caller's window are the fold's concern, so
 * every parseable row is returned.
 */
export function parseTunablesCountLedger(text: string): TunablesCountRow[] {
  const rows: TunablesCountRow[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(value) || value['schema'] !== TUNABLES_COUNT_SCHEMA) continue;
    const ts = value['ts'];
    if (typeof ts !== 'string') continue;
    const atMs = Date.parse(ts);
    if (!Number.isFinite(atMs)) continue;
    const total = nonNegativeIntOrNull(value['total']);
    if (total === null) continue;
    rows.push({
      atMs,
      utcDay: utcDayOf(atMs),
      host: hostName(value['host']),
      total,
      estimatedTrue: nonNegativeIntOrNull(value['estimated_true_tunables']),
      withOverride: nonNegativeIntOrNull(value['with_external_override']),
      perRepo: countMap(value['per_repo']),
      perCategory: countMap(value['per_category']),
      topFiles: topFiles(value['top_files']),
      filesScanned: nonNegativeIntOrNull(value['files_scanned']),
      precision: precisionBlock(value['precision']),
    });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fold — window rows grouped by host, three verdicts per host at most
// ---------------------------------------------------------------------------

/** One recorded first→last delta inside a breakdown map. */
export interface TunablesCountDelta {
  /** Repo name or category key the delta belongs to. */
  key: string;
  from: number;
  to: number;
  delta: number;
}

/** The fold's output: at most three verdicts per recorded host. */
export type TunablesCountVerdict =
  | {
      kind: 'census-growth';
      host: string;
      /** Census rows in the window backing the verdict. */
      rows: number;
      /** Distinct UTC days those rows landed on. */
      days: number;
      firstMs: number;
      lastMs: number;
      /** first.total → last.total and the fractional growth. */
      fromTotal: number;
      toTotal: number;
      growthPct: number;
      /** Recorded estimated-true counts on the bounding rows, when present. */
      fromEstimated: number | null;
      toEstimated: number | null;
      /** Top positive per-repo deltas across repos scanned in both bounding rows. */
      repoDeltas: TunablesCountDelta[];
      /** Top per-category deltas across categories recorded in both bounding rows. */
      categoryDeltas: TunablesCountDelta[];
    }
  | {
      kind: 'precision-stale';
      host: string;
      rows: number;
      days: number;
      firstMs: number;
      lastMs: number;
      /** The latest census row's recorded totals. */
      censusTotal: number;
      censusEstimated: number | null;
      /** The freshest embedded check on record. */
      checkedAtMs: number;
      checkedAt: string;
      checkedBy: string;
      heuristicVersion: string;
      populationTotal: number;
      precision: number;
      falsePositiveRate: number | null;
      truePositive: number | null;
      falsePositive: number | null;
      /** (censusTotal - populationTotal) / populationTotal. */
      driftPct: number;
      /** Days between the freshest check and the latest census row. */
      ageDays: number;
    }
  | {
      kind: 'override-gap';
      host: string;
      rows: number;
      days: number;
      firstMs: number;
      lastMs: number;
      /** The latest census row's recorded totals. */
      censusTotal: number;
      censusEstimated: number | null;
      /** R3 env/config-lookup hits recorded on the latest row. */
      overrideHits: number;
      /** overrideHits / censusTotal. */
      overrideSharePct: number;
      /** The latest row's top hit files, for prompt evidence. */
      topFiles: Array<{ repo: string; path: string; count: number }>;
    };

const KIND_ORDER: Record<TunablesCountKind, number> = {
  'census-growth': 0,
  'precision-stale': 1,
  'override-gap': 2,
};

function breakdownDeltas(
  from: Record<string, number>,
  to: Record<string, number>,
): TunablesCountDelta[] {
  const deltas: TunablesCountDelta[] = [];
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const fromCount = from[key] ?? 0;
    const toCount = to[key] ?? 0;
    const delta = toCount - fromCount;
    if (delta !== 0) deltas.push({ key, from: fromCount, to: toCount, delta });
  }
  return deltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.key.localeCompare(b.key));
}

/**
 * Pure: fold validated census rows into per-host verdicts. Rows outside
 * the window — before its start or past the evaluation time plus the
 * sibling feeds' future skew — contribute nothing. Each host's rows are
 * ordered by timestamp; the growth verdict needs the row/day bars, the
 * precision verdict compares the freshest embedded check on record
 * against the latest census, and the override verdict reads the latest
 * row's own recorded share.
 */
export function foldTunablesCountRows(
  rows: readonly TunablesCountRow[],
  nowMs: number,
  windowMs: number = TUNABLES_COUNT_WINDOW_MS,
): TunablesCountVerdict[] {
  const windowStart = nowMs - windowMs;
  const until = nowMs + TUNABLES_COUNT_FUTURE_SKEW_MS;
  const byHost = new Map<string, TunablesCountRow[]>();
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    const list = byHost.get(row.host);
    if (list === undefined) byHost.set(row.host, [row]);
    else list.push(row);
  }
  const verdicts: TunablesCountVerdict[] = [];
  for (const [host, hostRows] of [...byHost.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ordered = [...hostRows].sort((a, b) => a.atMs - b.atMs);
    const days = new Set(ordered.map((r) => r.utcDay));
    const span = { rows: ordered.length, days: days.size, firstMs: ordered[0]!.atMs, lastMs: ordered[ordered.length - 1]!.atMs };
    const latest = ordered[ordered.length - 1]!;
    const earliest = ordered[0]!;

    // census-growth: first→last totals across enough rows and days.
    if (ordered.length >= TUNABLES_COUNT_MIN_ROWS && days.size >= TUNABLES_COUNT_MIN_DAYS && earliest.total > 0) {
      const growthPct = (latest.total - earliest.total) / earliest.total;
      if (growthPct >= TUNABLES_COUNT_GROWTH_MIN) {
        verdicts.push({
          kind: 'census-growth',
          host,
          ...span,
          fromTotal: earliest.total,
          toTotal: latest.total,
          growthPct,
          fromEstimated: earliest.estimatedTrue,
          toEstimated: latest.estimatedTrue,
          repoDeltas: breakdownDeltas(earliest.perRepo, latest.perRepo)
            .filter((d) => d.delta > 0)
            .slice(0, MAX_DELTA_DETAILS),
          categoryDeltas: breakdownDeltas(earliest.perCategory, latest.perCategory)
            .filter((d) => d.delta > 0)
            .slice(0, MAX_DELTA_DETAILS),
        });
      }
    }

    // precision-stale: freshest embedded check on record vs the latest census.
    let freshest: TunablesPrecision | null = null;
    for (const row of ordered) {
      if (row.precision !== null && (freshest === null || row.precision.checkedAtMs > freshest.checkedAtMs)) {
        freshest = row.precision;
      }
    }
    if (freshest !== null) {
      const ageMs = latest.atMs - freshest.checkedAtMs;
      const driftPct = (latest.total - freshest.populationTotal) / freshest.populationTotal;
      if (ageMs >= TUNABLES_COUNT_PRECISION_MIN_AGE_MS && driftPct >= TUNABLES_COUNT_PRECISION_DRIFT) {
        verdicts.push({
          kind: 'precision-stale',
          host,
          ...span,
          censusTotal: latest.total,
          censusEstimated: latest.estimatedTrue,
          checkedAtMs: freshest.checkedAtMs,
          checkedAt: freshest.checkedAt,
          checkedBy: freshest.checkedBy,
          heuristicVersion: freshest.heuristicVersion,
          populationTotal: freshest.populationTotal,
          precision: freshest.precision,
          falsePositiveRate: freshest.falsePositiveRate,
          truePositive: freshest.truePositive,
          falsePositive: freshest.falsePositive,
          driftPct,
          ageDays: ageMs / 86_400_000,
        });
      }
    }

    // override-gap: the latest row's recorded R3 share under the bar.
    if (latest.withOverride !== null
      && latest.total >= TUNABLES_COUNT_OVERRIDE_MIN_TOTAL
      && latest.withOverride / latest.total < TUNABLES_COUNT_OVERRIDE_MAX_SHARE) {
      verdicts.push({
        kind: 'override-gap',
        host,
        ...span,
        censusTotal: latest.total,
        censusEstimated: latest.estimatedTrue,
        overrideHits: latest.withOverride,
        overrideSharePct: latest.withOverride / latest.total,
        topFiles: latest.topFiles.slice(0, MAX_FILE_DETAILS),
      });
    }
  }
  return verdicts.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.host.localeCompare(b.host));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

interface KindSpec {
  /** Item title; '{host}' expands to the verdict's host. */
  title: string;
  /** Prompt lead sentence. */
  lead: string;
  /** What the recorded evidence means, plus where the agent should look. */
  investigate: string;
}

const KINDS: Record<TunablesCountKind, KindSpec> = {
  'census-growth': {
    title: 'fleet tunable census grew {pct} on {host}',
    lead: 'the daily tunables census keeps counting more hard-coded knobs',
    investigate: 'Each census row is the pinned writer\'s once-a-day count of numeric literals its keyword heuristic (R1-R6, documented in state/schemas/tunables-heuristic.md) flags as runtime tunables across the fleet\'s own code — the ashlrai bare clones, <runs>/bin scripts and ai.ashlr.* LaunchAgents. Growth means the hard-coded knob surface is expanding faster than the window\'s baseline. Check which repos and categories the recorded deltas name, whether the new hits should join an env/config override path instead of new literals, and whether the heuristic needs another refinement round. This repository owns the phantom-side literals and any census readers; knobs counted in other fleet repos or pinned bin/ scripts are evidence, not this repo\'s diff — report no-change naming them when the growth is entirely foreign.',
  },
  'precision-stale': {
    title: 'tunables precision check is {age} old on {host}',
    lead: 'the heuristic\'s hand-checked precision no longer describes the counted population',
    investigate: 'The census embeds the latest hand-check of the counting heuristic (state/tunables-precision.json, schema ashlr.tunables-precision/v1): a sampled true/false-positive verdict that turns raw hits into estimated_true_tunables and underwrites every derived reading. The recorded check is old and its sampled population is well below the latest census total, so the measured precision — and the false-positive rate it implies — is unverified for the hits added since. Re-run the hand-check: the writer\'s own --dump flag writes every hit as JSONL for exactly this review, then the refreshed snapshot updates state/tunables-precision.json (pinned ops state — the repository-side fix is the heuristic documentation under which the check is defined and any reader consuming the snapshot).',
  },
  'override-gap': {
    title: 'only {share} of tunable census hits record an override path on {host}',
    lead: 'almost no counted knob carries an env/config override path',
    investigate: 'The census\'s only override marker is the R3 rule — env or config lookups carrying an in-code default, flagged has_override. The recorded share says the overwhelming majority of counted literals are fixed in code: flapping any of them takes a deploy. Check whether the recorded top hit files and per-category mix concentrate the literals, whether this repository\'s own dispatch/router/session knobs should join an override path (config, env or the ops tunables file precedent), and whether the R3 pattern under-counts overrides that exist through mechanisms the heuristic cannot see — the census only credits its own patterns.',
  },
};

const EVIDENCE = 'The evidence is ledger/tunables-count.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): one `ashlr.tunables-count/v1` JSON row per daily run of the pinned ai.ashlr.tunables-count launchd job (tunables_count.py — ops machinery outside this repository, whose contract is the recorded schema). Each row carries the census totals (total, estimated_true_tunables, with_external_override), the per-repo/per-category/per-rule breakdowns, top_files, the scanned-file counts and the embedded ashlr.tunables-precision/v1 hand-check snapshot. Sibling folds own the rest of the ops picture — the self-aware feeds read ledger/incidents.jsonl and its derived journals, and the ops tunables machinery owns state/eng-ops-tunables.json — so this feed never re-counts them.';

const NO_CHANGE = 'If the window has rolled forward, the census recovered or the condition was transient, the cause is pinned/host-side machinery an agent cannot change, or this checkout is not the fleet repository the journal describes — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(TUNABLES_COUNT_WINDOW_MS / 86_400_000);

const TRUNCATION_NOTE = ' The ledger tail was truncated at the bounded read, so the census rows and every tally are a lower bound.';

const spanText = (v: { firstMs: number; lastMs: number }): string =>
  `first ${new Date(v.firstMs).toISOString()}, last ${new Date(v.lastMs).toISOString()}`;

const hostText = (host: string): string => (host === 'unknown' ? 'an unrecorded host' : `host '${host}'`);

const pct = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`;

function deltaText(label: string, deltas: readonly TunablesCountDelta[]): string {
  if (deltas.length === 0) return '';
  return ` Largest recorded ${label} gains: ${deltas.map((d) => `'${d.key}' +${d.delta} (${d.from}→${d.to})`).join(', ')}.`;
}

function estimatedText(from: number | null, to: number | null): string {
  if (from === null || to === null) return '';
  return ` The writer's estimated-true tally moved ${from}→${to} on the same precision.`;
}

function fileText(files: ReadonlyArray<{ repo: string; path: string; count: number }>): string {
  if (files.length === 0) return '';
  return ` Recorded top hit files: ${files.map((f) => `'${f.repo}:${f.path}' ×${f.count}`).join(', ')}.`;
}

function verdictPrompt(v: TunablesCountVerdict, truncated: boolean): string {
  const spec = KINDS[v.kind];
  let evidence: string;
  switch (v.kind) {
    case 'census-growth':
      evidence = `Inside the ${WINDOW_DAYS}-day window the ledger recorded ${v.rows} census row(s) across ${v.days} distinct UTC day(s) (${spanText(v)}). The hit census moved ${v.fromTotal}→${v.toTotal} (+${pct(v.growthPct)}).${estimatedText(v.fromEstimated, v.toEstimated)}${deltaText('per-repo', v.repoDeltas)}${deltaText('per-category', v.categoryDeltas)}`;
      break;
    case 'precision-stale': {
      const tally = v.truePositive !== null && v.falsePositive !== null
        ? ` (${v.truePositive} true / ${v.falsePositive} false in the recorded sample)`
        : '';
      evidence = `The latest census row (${new Date(v.lastMs).toISOString()}) counts ${v.censusTotal} hit(s)${v.censusEstimated === null ? '' : `, estimated-true ${v.censusEstimated}`}. The freshest embedded precision check on record is '${v.checkedAt}' by ${v.checkedBy} (heuristic ${v.heuristicVersion}): precision ${v.precision}${v.falsePositiveRate === null ? '' : `, false-positive rate ${v.falsePositiveRate}`}${tally}, sampled over a population of ${v.populationTotal} hit(s) — ${pct(v.driftPct)} below the current census and ${v.ageDays.toFixed(1)} day(s) old.`;
      break;
    }
    case 'override-gap':
      evidence = `The latest census row (${new Date(v.lastMs).toISOString()}) counts ${v.censusTotal} hit(s)${v.censusEstimated === null ? '' : `, estimated-true ${v.censusEstimated}`} of which ${v.overrideHits} carry the R3 env/config-lookup override marker — ${pct(v.overrideSharePct)} of the census.${fileText(v.topFiles)}`;
      break;
  }
  const lines = [
    `${spec.lead} on ${hostText(v.host)}.`,
    '',
    evidence,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the window has rolled forward, the census recovered or the condition was transient, the cause is pinned/host-side machinery an agent cannot change, or the evidence does not reproduce — report no-change and name it. ${NO_CHANGE}`,
  ];
  if (truncated) lines.push('', TRUNCATION_NOTE);
  return lines.join('\n');
}

function verdictItem(v: TunablesCountVerdict, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = KINDS[v.kind];
  const hostSlug = v.host === 'unknown' ? 'unknown-host' : v.host;
  const hash = createHash('sha256')
    .update(`tunables-count:${v.kind}:${v.host}:${repo.trim().toLowerCase()}`)
    .digest('hex').slice(0, 16);
  const title = spec.title
    .replaceAll('{host}', hostSlug)
    .replaceAll('{pct}', v.kind === 'census-growth' ? pct(v.growthPct) : '')
    .replaceAll('{age}', v.kind === 'precision-stale' ? `${Math.round(v.ageDays)} days` : '')
    .replaceAll('{share}', v.kind === 'override-gap' ? pct(v.overrideSharePct) : '')
    .slice(0, MAX_TITLE_CHARS);
  return {
    id: `tunables-count-${v.kind}-${hostSlug}-${hash}`,
    title,
    prompt: verdictPrompt(v, truncated),
    area: 'tunables-count',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface TunablesCountItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Ledger override (default: <runsDir>/ledger/tunables-count.jsonl). */
  ledgerPath?: string;
  /** Runs dir for the ledger default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default TUNABLES_COUNT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the tunables census ledger's adverse verdicts, in
 * deterministic order. Total: any read or fold failure yields no items
 * rather than throwing into discovery.
 */
export async function tunablesCountBacklogItems(opts: TunablesCountItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const ledgerPath = opts.ledgerPath ?? join(runsDir, TUNABLES_COUNT_LEDGER_RELATIVE);
    const tail = await readLedgerTail(ledgerPath, TUNABLES_COUNT_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const verdicts = foldTunablesCountRows(parseTunablesCountLedger(tail.text), nowMs);
    if (verdicts.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? TUNABLES_COUNT_MAX_ITEMS, TUNABLES_COUNT_ITEM_HARD_MAX));
    return verdicts.slice(0, limit).map((v) => verdictItem(v, repo, tail.truncated));
  } catch {
    return [];
  }
}
