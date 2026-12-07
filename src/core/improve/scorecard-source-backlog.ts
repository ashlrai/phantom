/**
 * Fleet scorecard section source-degradation reasons → self-improvement
 * backlog items.
 *
 * Every FleetScorecard section carries the sourceQuality of the read it
 * was computed from, and computeFleetScorecard (src/core/fleet/scorecard.ts)
 * records its OWN degradation reasons alongside the upstream journals'
 * pass-through stop reasons: 'duplicate-canonical-realized-merge-identity'
 * when two proposals claim the same canonical merge identity,
 * 'cost-join-degraded' when the per-proposal decision read fails under
 * the join (the 'cost-join-capped' bound hit has its own item in
 * scorecard-trend-backlog.ts), 'eval-report-read-error' when the eval
 * store read throws, the memory section's 'impact-evidence-unavailable',
 * 'job-history-too-large', 'invalid-or-legacy-job-memory',
 * 'job-history-unreadable' and 'incomplete-job-memory', and
 * 'unexpected-error' when the proposal store read itself throws
 * (recorded bare on the proposals section and prefixed
 * 'proposals:unexpected-error' on every section whose combined
 * sourceQuality inherits it). scorecardTrendBacklogItems gates every
 * numeric signal on both endpoints' healthy+complete sourceQuality —
 * correct, since a degraded section cannot evidence a regression — but
 * that gate is also a blind spot: a persistently degraded section
 * nulls its fields, every sibling signal goes permanently dark, and
 * until now NOTHING read the recorded reasons back out of the journal.
 * They were write-only evidence inside a JSON blob only the Growth
 * charts render. The north-star merges.realized figure itself reads
 * null under 'duplicate-canonical-realized-merge-identity' — the
 * fleet's own telemetry could fail closed on an integrity conflict
 * and the self-improvement loop would see a clean empty source.
 *
 * scorecardSourceBacklogItems folds the recorded degradation reasons
 * into discoverBacklog, per (window, reason) cell, through the same
 * bounded readScorecardHistory worker read the trend and journal-health
 * folds use.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readScorecardHistory;
 *    nothing is written and no command is run. A missing source, a
 *    failed read or any fold failure yields no items rather than
 *    throwing into discovery.
 *  - Only scorecard-computed reasons count. Upstream pass-through
 *    reasons — the decisions and proposals ledgers' own stop reasons,
 *    bare or 'decisions:'/'proposals:'-prefixed inside combined
 *    sourceQuality — are owned by the upstream journals' own folds
 *    (decisions-backlog, the proposal outcome folds); matching strips
 *    the two known prefixes and then requires membership in the closed
 *    COMPUTED_REASONS vocabulary, so 'decisions:io-error' or
 *    'proposals:file-limit' can never fire here while
 *    'proposals:unexpected-error' correctly joins the proposals
 *    section's bare 'unexpected-error' cell. 'cost-join-capped' is
 *    excluded — the trend fold's dedicated item owns it, and its
 *    evidence already quotes the degraded reasons beside the flag.
 *    'job-history-missing' is excluded too: the memory section is
 *    optional telemetry, so an absent ~/.ashlr/jobs.jsonl is
 *    indistinguishable from a feature never used — absence is not
 *    evidence of malfunction.
 *  - Persistence, not a single bad snapshot. A cell emits only when
 *    the window's NEWEST snapshot still records the reason on a
 *    non-healthy section AND the reason appears on at least
 *    SCORECARD_SOURCE_MIN_DAYS distinct UTC days across the retained
 *    series — one degraded daily snapshot can be a transient read
 *    failure; a reason recorded across days and still recorded is a
 *    stuck degradation. A healed reason simply stops re-adding (item
 *    ids name the (window, reason) cell, never the counts).
 *  - Freshness is required, same bound as the trend fold: the writer
 *    appends at most daily from the daemon's self-improvement off-tick
 *    cadence or a served fleet-history view, so a newest snapshot older than
 *    SCORECARD_SOURCE_FRESH_MS — or dated past the future tolerance —
 *    means the journal is frozen and cannot evidence a current
 *    degradation.
 *  - The cost section's join reasons are suppressed while its own
 *    capped flag is set: buildCostSection records capped:true beside
 *    'cost-join-degraded' exactly when both the bound and a per-proposal
 *    read failure hit, and the dedicated cost-join-capped item already
 *    quotes those reasons — a second item would double-report one
 *    state.
 *  - Degradation is stated, never hidden: when the bounded read
 *    stopped early, skipped invalid rows or hit unreadable partition
 *    files, every prompt says so.
 *  - Fleet machinery only: the journal describes this install's fleet
 *    scorecard and carries no repository column — items emit only for
 *    the fleet's own repository, the same last-segment rule the
 *    sibling scorecard feeds apply.
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readScorecardHistory,
  type ScorecardHistoryReadResult,
  type ScorecardSnapshotRecord,
} from '../fleet/scorecard-history.js';
import type { ScorecardWindow } from '../fleet/scorecard.js';
import { scrubSecrets } from '../util/scrub.js';
import { scorecardSeries } from './scorecard-trend-backlog.js';

/** Records requested per read — the same depth the trend fold uses (~80 days per window). */
export const SCORECARD_SOURCE_READ_LIMIT = 160;
/** The newest snapshot must be this fresh for its window to speak (mirrors the trend fold). */
const SCORECARD_SOURCE_FRESH_MS = 48 * 60 * 60 * 1000;
/** A snapshot dated further than this ahead of the fold clock is unusable (mirrors the trend fold). */
const SCORECARD_SOURCE_FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000;
/** Distinct UTC days a reason must be recorded on before it can be called recurring. */
export const SCORECARD_SOURCE_MIN_DAYS = 2;
/** Most items one call may emit across both windows. */
export const SCORECARD_SOURCE_MAX_ITEMS = 6;
const SCORECARD_SOURCE_ITEM_HARD_MAX = 12;
/** Backlog title cap mirrored from validBacklogItem. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: scorecard evidence is this repo's machinery. */
const FLEET_REPO = 'ashlrai/phantom';
const DAY_MS = 24 * 60 * 60 * 1000;

const WINDOWS: readonly ScorecardWindow[] = ['7d', '30d'];

/** Scorecard sections scanned for recorded degradation reasons, in prompt order. */
const SECTIONS = [
  'proposals', 'judge', 'merges', 'cost', 'latency', 'learning', 'memory', 'capability',
] as const;

export interface ScorecardSourceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Injected history read result (tests); skips the journal read when set. */
  history?: ScorecardHistoryReadResult;
  /** Most items one call emits (default SCORECARD_SOURCE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring freshness and snapshot dates (default: now). */
  now?: Date;
}

// ---------------------------------------------------------------------------
// Reason vocabulary — the closed set of scorecard-computed degradations
// ---------------------------------------------------------------------------

interface SourceReasonSpec {
  /** Normalized reason key — also the item-id suffix. */
  reason: string;
  /** Item title for one window. */
  title(window: ScorecardWindow): string;
  /** Investigation framing naming the owning machinery and what went dark. */
  body: string;
}

const SOURCE_REASONS: readonly SourceReasonSpec[] = [
  {
    reason: 'duplicate-canonical-realized-merge-identity',
    title: (window) => `Fleet scorecard ${window}: realized-merge identity conflict keeps merges, cost, byEngine and memory dark`,
    body: `authenticatedRealizedSelection (src/core/fleet/scorecard.ts) groups the proposal store's realized-merge witnesses by canonical merge identity and refuses to pick when two proposals claim the same one — duplicateCanonicalIdentity fails the whole identity join closed rather than double-count a merge. realized then reads null and identityComplete=false cascades: mergeAttributionOk=false empties the cost section (all cost.* figures null), buildEngineSplits returns [] and the memory section records 'impact-evidence-unavailable' — every merges, cost, per-engine and memory trend signal goes dark at once while proposals, judge, latency and learning keep reporting. The claim is an integrity conflict in the witnessed merge evidence, not missing merges: find the two proposals sharing the canonical identity (the merge commit or PR reference their post-merge witnesses carry, under the proposals store ~/.ashlr/proposals or the fleet's proposal ledger), determine whether a recut or re-dispatch legitimately reused one merge or the witness writer double-claimed it, and verify on GitHub whether the merge actually landed once (\`gh pr view\`). \`phm fleet scorecard --json\` exposes merges.sourceQuality.reasons live.`,
  },
  {
    reason: 'cost-join-degraded',
    title: (window) => `Fleet scorecard ${window}: cost join keeps failing per-proposal decision reads`,
    body: `buildCostSection (src/core/fleet/scorecard.ts) walks the window's realized-merge proposal ids and reads each proposal's full decision history with readDecisions({ requireComplete: true }); a per-proposal read that returns degraded or incomplete sourceQuality — or throws — sets degraded and the whole cost section records 'cost-join-degraded' with every figure null. This is the failure arm of the same join whose bound arm ('cost-join-capped' past MAX_COST_JOIN_PROPOSALS = 500 lookups) has its own item in scorecard-trend-backlog.ts — capped stays quiet here because that item already quotes these reasons beside the flag. All cost trend signals (cost-rise, token-spend-rise, the byEngine cost and token cells) go dark while it persists. Find which side fails: the decisions ledger's per-proposal partitions for the realized-merge ids (unreadable files, invalid rows, io errors — decisions-backlog watches ledger-level health), or proposals whose decision history genuinely cannot complete. \`phm fleet scorecard --json\` exposes cost.sourceQuality.reasons live.`,
  },
  {
    reason: 'eval-report-read-error',
    title: (window) => `Fleet scorecard ${window}: eval report store read keeps failing — capability section dark`,
    body: `buildCapabilitySection (src/core/fleet/scorecard.ts) calls loadLastReport (src/core/eval/swe-bench.ts) for the newest persisted bench report under ~/.ashlr/eval/; when that read throws, the section records 'unavailable' with sourceQuality 'degraded' and reason 'eval-report-read-error'. The sibling capability-unavailable item covers the observed→unavailable transition; this cell covers the persistent degraded read — including a section that was already dark at baseline, where no transition exists to fire. Check the ~/.ashlr/eval/ store itself: permissions or ownership on the directory or report files, disk errors, a partially written report, an ASHLR_HOME move, and whether a fresh \`ashlr eval swe-bench\` run persists a new report. \`phm fleet scorecard --json\` exposes selfEvaluation.capability live.`,
  },
  {
    reason: 'impact-evidence-unavailable',
    title: (window) => `Fleet scorecard ${window}: memory impact withheld — merge attribution unavailable upstream`,
    body: `computeFleetScorecard (src/core/fleet/scorecard.ts) builds the memory section only when merge attribution succeeded (mergesOk && identityComplete); otherwise it records 'impact-evidence-unavailable' and every memory field — jobs, rssGbHours, impact, impactPerGbHour — reads null, so memory-footprint-rise and every memory consumer go dark. This reason is a cascade, not a root cause: the same snapshots' merges, proposals and cost sections carry the upstream reason (a proposals read failure, degraded upstream sourceQuality, or the merge-identity conflict) — read those recorded reasons first, quoted in this item's evidence. If no sibling section shows a degradation, the upstream gate itself is misfiring and that is the bug to find. \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
  },
  {
    reason: 'job-history-too-large',
    title: (window) => `Fleet scorecard ${window}: job memory ledger exceeds the scorecard read bound`,
    body: `buildMemoryImpact (src/core/fleet/scorecard.ts) reads the dedicated memory-jobs ledger ~/.ashlr/jobs.jsonl (appendMemoryJobRecord in src/core/memory/job-accounting.ts is its only writer) and refuses it outright past 16 MiB — 'job-history-too-large' — because the section folds every line in one synchronous read. The ledger is append-only with no rotation, so a fleet that has recorded enough job memory eventually crosses the bound and the whole memory section stays dark until the file is archived or the bound is raised. Check the file's size and growth rate, whether an archival or compaction path exists for the ledger, and whether the 16 MiB bound (mirroring the other ledger caps) should move or the reader should go bounded-tail like readDecisionsDetailed. \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
  },
  {
    reason: 'invalid-or-legacy-job-memory',
    title: (window) => `Fleet scorecard ${window}: job memory ledger holds a row the reader rejects — memory section dark`,
    body: `buildMemoryImpact (src/core/fleet/scorecard.ts) parses every non-empty line of ~/.ashlr/jobs.jsonl as a MemoryJobRecord and fails the whole section closed on the first line isMemoryJobRecord (src/core/memory/job-accounting.ts) rejects — 'invalid-or-legacy-job-memory'. The ledger is dedicated to memory records, so a rejected row means writer/reader contract drift (a schema change on one side only), a legacy row shape the validator never learned, or a foreign append landing in the file. One bad row poisons every snapshot until it is removed or the reader learns the shape — find the offending line (the file is small enough to inspect by hand; it is private 0600 under the Ashlr home), identify which writer produced it, and either teach isMemoryJobRecord the shape or quarantine the row. \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
  },
  {
    reason: 'job-history-unreadable',
    title: (window) => `Fleet scorecard ${window}: job memory ledger read keeps throwing — memory section dark`,
    body: `buildMemoryImpact (src/core/fleet/scorecard.ts) reads ~/.ashlr/jobs.jsonl inside computeFleetScorecard; a read that throws anything but ENOENT — permissions, ownership, an I/O error, a race with the append path — records 'job-history-unreadable' and the whole memory section reads null. Check the file and its directory: private 0600/0700 ownership under the Ashlr home, disk errors, whether appendMemoryJobRecord's appends are landing at all (a missing or stale ledger beside this reason points at the writer, not the reader). \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
  },
  {
    reason: 'incomplete-job-memory',
    title: (window) => `Fleet scorecard ${window}: job memory ledger fails integrity — duplicate id or bad RSS figure`,
    body: `computeMemoryImpact (src/core/fleet/scorecard.ts) folds the window's MemoryJobRecords and fails closed on the first duplicate jobId or non-finite rssGbHours — 'incomplete-job-memory' — the same integrity posture the merge-identity selection takes: a ledger that cannot be trusted to count each job once is not averaged anyway. Find the duplicate or malformed record in ~/.ashlr/jobs.jsonl (the file is inspectable by hand), determine whether the writer double-appended a job's finish record or a record was hand-edited, and whether the reader should dedupe by (jobId, finishedAt) instead of refusing the whole window. \`phm fleet scorecard --json\` exposes selfEvaluation.memory live.`,
  },
  {
    reason: 'unexpected-error',
    title: (window) => `Fleet scorecard ${window}: proposal store read keeps throwing — proposals and dependents dark`,
    body: `buildProposalsSection (src/core/fleet/scorecard.ts) wraps listProposalsDetailed({ requireComplete: true }) in a catch-all that records UNKNOWN_SQ — 'unexpected-error' — on the proposals section, and the same failure flows prefixed 'proposals:unexpected-error' into the combined sourceQuality of merges, cost and every downstream section, so proposals.filed, merges.realized, all cost figures, byEngine and the memory impact gate go dark together while judge, latency and learning (decisions-ledger only) keep reporting. The proposal store read path is failing at snapshot time: check the store's health and permissions (~/.ashlr proposals state), whether listProposalsDetailed throws on a corrupt or oversized record the tolerant readers skip, and whether the upstream proposal folds are dark for the same reason — they fail closed on read errors too, so a persistent throw here can be the only visible witness. \`phm fleet scorecard --json\` exposes proposals.sourceQuality.reasons live.`,
  },
];

const REASON_BY_KEY = new Map(SOURCE_REASONS.map((spec) => [spec.reason, spec]));

/**
 * The upstream prefixes combinedSourceQuality adds when it merges the
 * decisions and proposals reads — stripped before the closed-vocabulary
 * check so 'proposals:unexpected-error' joins the 'unexpected-error'
 * cell while 'decisions:io-error' and 'proposals:file-limit' (upstream
 * stop reasons the sibling folds own) never match.
 */
const UPSTREAM_PREFIX = /^(?:decisions|proposals):/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Fold — degradation cells derived from one bounded read
// ---------------------------------------------------------------------------

/** One section's recorded degradation at a single snapshot. */
interface SectionDegradation {
  section: string;
  sourceState: string;
  complete: boolean;
  /** The section's verbatim recorded reasons (strings only), for evidence. */
  reasons: string[];
}

/**
 * The scorecard-computed degradation reasons one snapshot records, as
 * normalized-reason → per-section sightings. A section counts only when
 * its own sourceQuality is non-healthy (degraded or missing, or
 * complete:false); healthy sections' empty reason lists contribute
 * nothing. The cost section is skipped entirely while its own capped
 * flag is set — the dedicated cost-join-capped item owns that state and
 * already quotes the degraded reasons beside it.
 */
function snapshotDegradations(
  record: ScorecardSnapshotRecord,
): Map<string, Map<string, SectionDegradation>> {
  const out = new Map<string, Map<string, SectionDegradation>>();
  const scorecard: unknown = record.scorecard;
  if (!isRecord(scorecard)) return out;
  for (const section of SECTIONS) {
    const body = scorecard[section];
    if (!isRecord(body)) continue;
    if (section === 'cost' && body['capped'] === true) continue;
    const sq = body['sourceQuality'];
    if (!isRecord(sq)) continue;
    const sourceState = typeof sq['sourceState'] === 'string' ? sq['sourceState'] : 'unknown';
    const complete = sq['complete'] === true;
    if (sourceState === 'healthy' && complete) continue;
    const rawReasons = Array.isArray(sq['reasons'])
      ? sq['reasons'].filter((reason): reason is string => typeof reason === 'string')
      : [];
    const degradation: SectionDegradation = { section, sourceState, complete, reasons: rawReasons };
    for (const raw of rawReasons) {
      const normalized = raw.replace(UPSTREAM_PREFIX, '');
      const spec = REASON_BY_KEY.get(normalized);
      if (spec === undefined) continue;
      let bySection = out.get(spec.reason);
      if (bySection === undefined) {
        bySection = new Map();
        out.set(spec.reason, bySection);
      }
      // First sighting per section wins the verbatim reason list; a
      // reason can appear under several sections (the proposals
      // cascade), each quoted independently.
      if (!bySection.has(section)) bySection.set(section, degradation);
    }
  }
  return out;
}

/** One emittable (window, reason) degradation cell. */
export interface ScorecardSourceCell {
  window: ScorecardWindow;
  reason: string;
  /** Sections recording the reason at the window's newest snapshot, prompt order. */
  newestSections: SectionDegradation[];
  /** Newest snapshot timestamp (ms) — always inside the freshness bound. */
  newestTsMs: number;
  newestTs: string;
  /** Distinct UTC days the reason was recorded on across the retained series. */
  daysObserved: number;
  firstDay: string;
  /** Snapshots in the series carrying the reason (both endpoints counted once each). */
  snapshotsCarrying: number;
  /** Total validated snapshots in the window's series. */
  seriesPoints: number;
  /** Oldest snapshot timestamp (ms) — the series span's start. */
  seriesStartTsMs: number;
}

interface ReasonTally {
  days: Set<string>;
  snapshots: number;
  newestSections: SectionDegradation[] | null;
}

/**
 * Pure: derive the emittable degradation cells from one bounded read.
 * A cell needs the window's newest snapshot fresh (inside
 * SCORECARD_SOURCE_FRESH_MS, not future-dated), the reason recorded on
 * a non-healthy section at that newest snapshot, and sightings on at
 * least SCORECARD_SOURCE_MIN_DAYS distinct UTC days across the series.
 * Missing journals, failed reads, frozen series and healthy scorecards
 * all yield nothing.
 */
export function scorecardSourceCells(
  history: ScorecardHistoryReadResult,
  nowMs: number,
): ScorecardSourceCell[] {
  if (!isRecord(history) || !Array.isArray(history.records)) return [];
  const seriesByWindow = scorecardSeries(history.records);
  const cells: ScorecardSourceCell[] = [];
  for (const window of WINDOWS) {
    const points = seriesByWindow.get(window);
    if (points === undefined || points.length === 0) continue;
    const newest = points[points.length - 1]!;
    if (nowMs - newest.tsMs > SCORECARD_SOURCE_FRESH_MS ||
      newest.tsMs - nowMs > SCORECARD_SOURCE_FUTURE_TOLERANCE_MS) continue;
    const tallies = new Map<string, ReasonTally>();
    for (const point of points) {
      const degradations = snapshotDegradations(point.record);
      for (const [reason, bySection] of degradations) {
        let tally = tallies.get(reason);
        if (tally === undefined) {
          tally = { days: new Set(), snapshots: 0, newestSections: null };
          tallies.set(reason, tally);
        }
        tally.snapshots += 1;
        tally.days.add(utcDay(point.tsMs));
        if (point === newest) {
          tally.newestSections = SECTIONS.flatMap((section) => {
            const degradation = bySection.get(section);
            return degradation === undefined ? [] : [degradation];
          });
        }
      }
    }
    for (const spec of SOURCE_REASONS) {
      const tally = tallies.get(spec.reason);
      if (tally === undefined || tally.newestSections === null ||
        tally.days.size < SCORECARD_SOURCE_MIN_DAYS) continue;
      cells.push({
        window,
        reason: spec.reason,
        newestSections: tally.newestSections,
        newestTsMs: newest.tsMs,
        newestTs: newest.ts,
        daysObserved: tally.days.size,
        firstDay: [...tally.days].sort()[0]!,
        snapshotsCarrying: tally.snapshots,
        seriesPoints: points.length,
        seriesStartTsMs: points[0]!.tsMs,
      });
    }
  }
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

function degradedNote(history: ScorecardHistoryReadResult): string[] {
  const bits: string[] = [];
  if (history.complete === false) {
    const reasons = Array.isArray(history.stopReasons)
      ? history.stopReasons.filter((reason) => typeof reason === 'string')
      : [];
    bits.push(`the bounded read stopped early${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}`);
  }
  if (Number.isInteger(history.unreadableFiles) && history.unreadableFiles > 0) {
    bits.push(`${history.unreadableFiles} partition file(s) unreadable`);
  }
  if (Number.isInteger(history.invalidRows) && history.invalidRows > 0) {
    bits.push(`${history.invalidRows} invalid row(s) skipped`);
  }
  if (bits.length === 0) return [];
  return [
    `The retained history read was degraded — ${bits.join('; ')}. Recorded figures are real, but interior history may be incomplete.`,
    '',
  ];
}

const NO_CHANGE = 'If the recorded degradation is explained — an intentional maintenance hold, a declared eval pause, a ledger rotation already scheduled, or a transient read failure that healed after this read — report no-change and name the evidence.';

function sectionEvidence(section: SectionDegradation): string {
  const reasons = section.reasons.length > 0 ? section.reasons.join(', ') : 'no reasons recorded';
  return `'${section.section}' (sourceState '${section.sourceState}', complete ${section.complete}; reasons: ${reasons})`;
}

function sourcePrompt(
  cell: ScorecardSourceCell,
  history: ScorecardHistoryReadResult,
  repo: string,
): string {
  const spec = REASON_BY_KEY.get(cell.reason);
  const spanDays = Math.max(1, Math.round((cell.newestTsMs - cell.seriesStartTsMs) / DAY_MS));
  const sectionsText = cell.newestSections.map(sectionEvidence).join('; ');
  return [
    `Phantom's fleet scorecard history journal shows the ${cell.window} window's scorecard recording a persistent section degradation for ${repo} — the fleet's own north-star telemetry this backlog exists to act on.`,
    '',
    'Recorded snapshot evidence (append-only journal values, never estimates):',
    `- ${cell.window} sourceQuality reason '${cell.reason}' at the newest snapshot (${utcDay(cell.newestTsMs)}; ${cell.newestTs}): recorded on section(s) ${sectionsText}.`,
    `- Persistence: the reason was recorded on ${cell.daysObserved} distinct UTC day(s) — first ${cell.firstDay}, latest ${utcDay(cell.newestTsMs)} — across ${cell.snapshotsCarrying} of ${cell.seriesPoints} snapshot(s) spanning ~${spanDays} day(s); it is still recorded at the newest endpoint, so the degradation is stuck rather than a single bad snapshot.`,
    ...degradedNote(history),
    '',
    spec?.body ?? `The '${cell.reason}' sourceQuality reason is the scorecard writer's own recorded degradation — investigate what produced it and what it blinds.`,
    '',
    `The journal is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes it and readScorecardHistory reads it (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot and records every section's sourceQuality (src/core/fleet/scorecard.ts). Its readers are the Growth charts, the fleet-history API, readScorecardTrend, scorecardTrendBacklogItems (the value-regression fold — its healthy+complete endpoint gate is exactly why a degraded section produces no trend items and this feed exists) and this fold. \`phm fleet scorecard --json\` computes the live window with the same section sourceQuality. ${NO_CHANGE}`,
  ].join('\n');
}

function sourceItem(
  cell: ScorecardSourceCell,
  history: ScorecardHistoryReadResult,
  repo: string,
): CloudBacklogItem {
  const spec = REASON_BY_KEY.get(cell.reason);
  const title = spec?.title(cell.window) ?? `Fleet scorecard ${cell.window}: section degradation '${cell.reason}' persists`;
  return {
    id: `fleet-scorecard-${cell.window}-source-${cell.reason}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: scrubSecrets(sourcePrompt(cell, history, repo)),
    area: 'fleet-scorecard',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for scorecard-computed section degradation reasons that
 * persist across days in the fleet scorecard history journal — the
 * recorded evidence every numeric trend signal is gated away from.
 * Total: a missing journal, a failed read, a frozen series, healthy
 * sections or any fold failure yields no items rather than throwing
 * into discovery.
 */
export async function scorecardSourceBacklogItems(
  opts: ScorecardSourceItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const history = opts.history ?? readScorecardHistory({ limit: SCORECARD_SOURCE_READ_LIMIT });
    const cells = scorecardSourceCells(history, nowMs);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SCORECARD_SOURCE_MAX_ITEMS, SCORECARD_SOURCE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => sourceItem(cell, history, repo));
  } catch {
    return [];
  }
}
