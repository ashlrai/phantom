/**
 * Portfolio scanner coverage gaps → self-improvement backlog items.
 *
 * Every work item the fleet discovers flows through the portfolio scanner
 * pipeline: buildBacklog() runs SCANNER_REGISTRATIONS against each enrolled
 * repo and persists the result to ~/.ashlr/backlog.json. Each scanner
 * invocation is wrapped in runScannerWithObservations, which records a
 * metadata-only ScannerObservation per (repo, scannerId) — 'present' when
 * items were found, 'absent' when an exhaustive scanner confirmed an empty
 * source, and 'unavailable' when the scanner could not vouch for coverage
 * at all. The same file carries skippedScanners, the per-scan list of
 * scanners that blew the per-invocation deadline or were cancelled when the
 * tick's backlog-refresh phase aborted.
 *
 * Until now NOTHING read the unavailable half of that envelope: `phm
 * backlog` prints items, onboard/best-of-n consume items, and the
 * resolution-witness fold reads a different ledger. A scanner that kept
 * failing, timing out or reading an inconsistent source went dark silently
 * — the fleet simply discovered less work, every tick, with no signal
 * anywhere. scannerCoverageBacklogItems carries the same evidence into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the empty-tag, tick-health and
 * producer-maintenance sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. ~/.ashlr/backlog.json is read through loadBacklog(), the
 *    same bounded, sanitized reader every other consumer uses; nothing is
 *    written and no network is touched. A missing or malformed file yields
 *    no items.
 *  - Latest-state evidence, not a recurrence count. mergeConcurrent-
 *    Observations keeps only the newest observation per (repo, scannerId),
 *    so the envelope proves the scanner is unavailable NOW — it cannot
 *    prove how many scans in a row it has been. The emit bar therefore
 *    measures breadth instead of depth: a scanner emits only when
 *    actionable unavailable observations span at least
 *    SCANNER_COVERAGE_MIN_REPOS distinct enrolled repos, the signature of
 *    fleet-wide coverage loss rather than one repo's transient state.
 *  - Two recorded reasons are deliberately excluded. 'phase-cancelled'
 *    is the tick's backlog-refresh phase deadline firing — tick-health-
 *    backlog already folds the phase timeout itself, so folding it again
 *    here would double-count one fact. 'legacy-empty-result' is not a
 *    failure at all: legacy scanners cannot distinguish empty from
 *    degraded, so every quiet scan records it.
 *  - Freshness is required. The envelope keeps only the newest
 *    observation per key, so an old file is indistinguishable from a live
 *    one except by its timestamps: a cell emits only while its newest
 *    actionable observation is within SCANNER_COVERAGE_MAX_AGE_MS of now.
 *    A dead daemon's stale snapshot goes quiet here — the daemon-health
 *    feeds own that signal.
 *  - Repo paths stay local. Observations carry resolved absolute repo
 *    paths; prompts quote counts and timestamps only, never paths, so no
 *    local layout leaks into cloud sessions.
 *  - The scanner pipeline is this repository's machinery (scanners.ts,
 *    backlog.ts's deadline/skip logic, the observation types). Items emit
 *    only when the backlog target's repository is this fleet's own —
 *    the same last-segment rule the sibling sources apply.
 *  - Dedup is downstream. Item ids name the scanner
 *    (`fleet-scanner-coverage-<scannerId>`), never the counts, so a
 *    refresh re-derives the same id and appendUserBacklogItems adds only
 *    what is new; a scanner that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: reason→repo counts
 *    are quoted only as recorded, skippedScanners' deadline durations are
 *    labelled as the persisted snapshot's latest scan, and the brief tells
 *    the session the envelope is latest-state with the usual no-change
 *    escape when the default branch no longer reproduces it.
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { loadBacklog } from '../portfolio/backlog.js';
import type { Backlog, ScannerObservation, ScannerObservationReason } from '../types.js';

/** Items one call may emit; registered scanners are a closed set of ~11. */
export const SCANNER_COVERAGE_MAX_ITEMS = 8;
const SCANNER_COVERAGE_ITEM_HARD_MAX = 25;
/**
 * Distinct enrolled repos an actionable unavailable observation must span
 * before the scanner counts as a fleet-wide coverage gap. The envelope
 * keeps only latest-state rows, so breadth — not a scan-count we cannot
 * see — is the honest recurrence proxy; one repo's transient dirty or
 * raced worktree stays silent.
 */
export const SCANNER_COVERAGE_MIN_REPOS = 2;
/**
 * Newest actionable observation must be this fresh to emit. Daemon ticks
 * rescan constantly, so a live fleet's rows are minutes old; 72h tolerates
 * a paused daemon while a dead one's stale snapshot goes quiet (daemon
 * health feeds own that signal).
 */
export const SCANNER_COVERAGE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: scanner machinery is this repo's, never another target's. */
const FLEET_REPO = 'ashlrai/phantom';
/** Example repo paths are never quoted; this bounds the per-reason repo sets kept in memory. */
const MAX_REASON_KEYS = 32;

/**
 * Unavailable reasons that evidence a coverage gap worth work. Excluded by
 * design: 'phase-cancelled' (the tick's backlog-refresh phase timeout —
 * tick-health-backlog folds the phase record itself) and
 * 'legacy-empty-result' (legacy scanners cannot tell empty from degraded;
 * every quiet scan records it). 'item-observed' and
 * 'source-confirmed-empty' are not unavailable statuses.
 */
export const SCANNER_COVERAGE_REASONS: ReadonlySet<ScannerObservationReason> = new Set([
  'scanner-deadline',
  'scanner-failed',
  'source-unavailable',
  'objective-hash-unavailable',
  'scanner-revision-unknown',
  'config-unavailable',
  'source-unreadable',
  'source-malformed',
  'source-snapshot-unavailable',
  'source-dirty',
  'source-raced',
]);

export interface ScannerCoverageItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /**
   * Parsed backlog snapshot (tests); when undefined the module reads
   * ~/.ashlr/backlog.json through loadBacklog(). An explicit null means
   * "no snapshot" and yields no items.
   */
  backlog?: Backlog | null;
  /** Clock anchoring observation freshness (default: now). */
  now?: Date;
  /** Most items one call emits (default SCANNER_COVERAGE_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** One reason's share of a scanner's coverage gap. */
export interface ScannerCoverageReasonTally {
  reason: ScannerObservationReason;
  /** Distinct enrolled repos whose newest observation carries this reason. */
  repos: number;
  /** Newest observedAt among those rows. */
  newestObservedAt: string;
}

/** One scanner's folded coverage-gap cell. */
export interface ScannerCoverageCell {
  scannerId: string;
  domain: string;
  source: ScannerObservation['source'];
  /** Distinct enrolled repos with an actionable unavailable observation. */
  repos: number;
  /** Repos the persisted snapshot scanned (the coverage denominator). */
  enrolled: number;
  /** Per-reason tallies, sorted by repo count descending then reason. */
  reasons: ScannerCoverageReasonTally[];
  /** Newest actionable observedAt across the cell. */
  newestObservedAt: string;
}

interface ReasonAccum {
  repos: Set<string>;
  newestObservedAt: string;
}

interface ScannerAccum {
  domain: string;
  source: ScannerObservation['source'];
  reasons: Map<ScannerObservationReason, ReasonAccum>;
  newestObservedAt: string;
}

/**
 * Pure: fold a persisted backlog snapshot's unavailable observations into
 * per-scanner coverage cells. Only SCANNER_COVERAGE_REASONS count;
 * observations older than `nowMs - SCANNER_COVERAGE_MAX_AGE_MS` are dropped
 * per reason so a stale row cannot keep a cell alive — a scanner whose
 * newest actionable row aged out simply does not appear. Cells below
 * SCANNER_COVERAGE_MIN_REPOS distinct repos are dropped too.
 */
export function foldScannerCoverage(backlog: Backlog, nowMs: number): ScannerCoverageCell[] {
  const cutoffMs = nowMs - SCANNER_COVERAGE_MAX_AGE_MS;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const scanners = new Map<string, ScannerAccum>();
  for (const observation of backlog.observations ?? []) {
    if (observation.status !== 'unavailable') continue;
    if (!SCANNER_COVERAGE_REASONS.has(observation.reason)) continue;
    // observedAt is ISO-validated upstream by sanitizeScannerObservation;
    // the lexical compare is exact for canonical ISO timestamps.
    if (observation.observedAt < cutoffIso) continue;
    let acc = scanners.get(observation.scannerId);
    if (!acc) {
      acc = { domain: observation.domain, source: observation.source, reasons: new Map(), newestObservedAt: '' };
      scanners.set(observation.scannerId, acc);
    }
    if (observation.domain) acc.domain = observation.domain;
    acc.source = observation.source;
    let reasonAcc = acc.reasons.get(observation.reason);
    if (!reasonAcc) {
      if (acc.reasons.size >= MAX_REASON_KEYS) continue;
      reasonAcc = { repos: new Set(), newestObservedAt: '' };
      acc.reasons.set(observation.reason, reasonAcc);
    }
    reasonAcc.repos.add(observation.repo);
    if (observation.observedAt > reasonAcc.newestObservedAt) reasonAcc.newestObservedAt = observation.observedAt;
    if (observation.observedAt > acc.newestObservedAt) acc.newestObservedAt = observation.observedAt;
  }
  const enrolled = backlog.repos.length;
  const cells: ScannerCoverageCell[] = [];
  for (const [scannerId, acc] of scanners) {
    const reasons: ScannerCoverageReasonTally[] = [...acc.reasons.entries()]
      .map(([reason, tally]) => ({ reason, repos: tally.repos.size, newestObservedAt: tally.newestObservedAt }))
      .sort((a, b) => b.repos - a.repos || a.reason.localeCompare(b.reason));
    const repos = new Set<string>();
    for (const tally of acc.reasons.values()) for (const repo of tally.repos) repos.add(repo);
    if (repos.size < SCANNER_COVERAGE_MIN_REPOS) continue;
    cells.push({
      scannerId,
      domain: acc.domain,
      source: acc.source,
      repos: repos.size,
      enrolled,
      reasons,
      newestObservedAt: acc.newestObservedAt,
    });
  }
  cells.sort((a, b) => b.repos - a.repos || a.scannerId.localeCompare(b.scannerId));
  return cells;
}

/** Per-scanner deadline-skip stats from the snapshot's skippedScanners (latest scan only). */
function scannerDeadlineSkips(backlog: Backlog): Map<string, { count: number; maxDurationMs: number }> {
  const out = new Map<string, { count: number; maxDurationMs: number }>();
  for (const skip of backlog.skippedScanners ?? []) {
    if (skip.reason !== 'scanner-deadline') continue;
    const prior = out.get(skip.scannerId) ?? { count: 0, maxDurationMs: 0 };
    prior.count += 1;
    if (skip.durationMs > prior.maxDurationMs) prior.maxDurationMs = skip.durationMs;
    out.set(skip.scannerId, prior);
  }
  return out;
}

/** What each actionable reason points at, for the prompt's where-to-look lines. */
const REASON_GUIDANCE: Record<ScannerObservationReason, string> = {
  'scanner-deadline': 'the scanner exceeded its per-invocation deadline (BACKLOG_SCANNER_DEADLINE_MS in src/core/portfolio/backlog.ts) — profile and bound its reads in src/core/portfolio/scanners.ts, or the enrolled repo outgrew the scan budget',
  'scanner-failed': 'the scanner threw and its catch-all recorded the failure — reproduce it against an enrolled repo and fix the throw in src/core/portfolio/scanners.ts',
  'source-unavailable': 'the queued-autonomy durable store reported an incomplete read — check src/core/portfolio/queued-autonomy.ts and the ~/.ashlr self-heal/queue stores it joins',
  'objective-hash-unavailable': 'items were found but existingWorkItemObjectiveHash returned null — the objective-hash inputs changed under the scanner',
  'scanner-revision-unknown': 'the SCANNER_REGISTRATIONS descriptor lacks a valid scannerRevision — a registration bug in src/core/portfolio/scanners.ts',
  'config-unavailable': 'buildSourceBaseDigest returned null — the source/config snapshot inputs could not be digested',
  'source-unreadable': 'detectRepoExecutionProfile could not read the enrolled repo\'s project profile — the detector in src/core/portfolio/scanners.ts or the repo\'s own manifests',
  'source-unsafe': '',
  'source-malformed': 'the enrolled repo\'s profile input parsed as malformed — same detector path as source-unreadable',
  'source-snapshot-unavailable': 'the double-read git observation state could not be established — git state reads failing or racing in the enrolled repo',
  'source-dirty': 'the enrolled repo\'s worktree was dirty at scan time, so merge-verify-contract discarded its observations — recurring dirt means mirrors are not clean snapshots',
  'source-raced': 'the enrolled repo\'s HEAD or contract source moved mid-scan — recurring races mean scans land while fleet jobs are writing the mirror',
  'phase-cancelled': '',
  'legacy-empty-result': '',
  'item-observed': '',
  'source-confirmed-empty': '',
};

const NO_CHANGE = 'The envelope keeps only the newest observation per repo+scanner — this is latest recorded state, not a scan count. If the scanner is healthy on the default branch now (`phm backlog refresh --json` then inspect loadBacklog().observations), or the unavailable rows trace to an owner-only cause (credentials, a protected repo, billing), report no-change and name the evidence.';

function coveragePrompt(
  cell: ScannerCoverageCell,
  deadlineSkip: { count: number; maxDurationMs: number } | undefined,
  generatedAt: string | undefined,
): string {
  const reasonLines = cell.reasons.map((tally) => {
    const skip = tally.reason === 'scanner-deadline' && deadlineSkip && deadlineSkip.count > 0
      ? `; the snapshot's latest scan also skipped it ${deadlineSkip.count} time(s), longest ${deadlineSkip.maxDurationMs}ms`
      : '';
    return `- ${tally.reason}: ${tally.repos} repo(s), newest ${tally.newestObservedAt}${skip} — ${REASON_GUIDANCE[tally.reason]}`;
  });
  return [
    `Phantom's work-discovery scanner '${cell.scannerId}' (domain '${cell.domain}', source '${cell.source}') is reporting 'unavailable' on ${cell.repos} of ${cell.enrolled} enrolled repos in the persisted backlog snapshot — every scan contributes zero verified items for those repos, and until now no reader folded the evidence.`,
    '',
    `Snapshot generatedAt: ${generatedAt ?? 'unknown'}. Per-reason tallies (distinct repos, newest observation):`,
    ...reasonLines,
    '',
    'The scanner pipeline lives in this repository: implementations and SCANNER_REGISTRATIONS in src/core/portfolio/scanners.ts, the per-invocation deadline and skip recording in src/core/portfolio/backlog.ts buildBacklog, the observation types in src/core/types/backlog.ts, and the persisted envelope at ~/.ashlr/backlog.json. queued-autonomy rows join the durable self-heal/invent stores through src/core/portfolio/queued-autonomy.ts.',
    '',
    NO_CHANGE,
  ].join('\n');
}

function coverageItem(
  cell: ScannerCoverageCell,
  repo: string,
  deadlineSkip: { count: number; maxDurationMs: number } | undefined,
  generatedAt: string | undefined,
): CloudBacklogItem {
  return {
    id: `fleet-scanner-coverage-${cell.scannerId}`,
    title: `Work-discovery scanner '${cell.scannerId}' is unavailable across enrolled repos`.slice(0, MAX_TITLE_CHARS),
    prompt: coveragePrompt(cell, deadlineSkip, generatedAt),
    area: 'fleet-scanner-coverage',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for scanners whose persisted coverage envelope shows
 * actionable 'unavailable' observations spanning enough enrolled repos.
 * Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function scannerCoverageBacklogItems(opts: ScannerCoverageItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const backlog = opts.backlog !== undefined ? opts.backlog : loadBacklog();
    if (!backlog) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const cells = foldScannerCoverage(backlog, nowMs);
    if (cells.length === 0) return [];
    const skips = scannerDeadlineSkips(backlog);
    const generatedAt = typeof backlog.generatedAt === 'string' ? backlog.generatedAt : undefined;
    const limit = Math.max(1, Math.min(opts.limit ?? SCANNER_COVERAGE_MAX_ITEMS, SCANNER_COVERAGE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) =>
      coverageItem(cell, repo, skips.get(cell.scannerId), generatedAt));
  } catch {
    return [];
  }
}

