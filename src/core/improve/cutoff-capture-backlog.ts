/**
 * Cutoff-observation capture health → self-improvement backlog items.
 *
 * The daemon's cutoff-observation capture is the fleet's own forensics
 * recorder: after a durable resident tick
 * (scheduleCutoffCheckpointAfterTick in src/core/daemon/loop.ts) the
 * scheduler in src/core/daemon/cutoff-checkpoint-scheduler.ts reserves an
 * attempt — success cadence CUTOFF_CAPTURE_SUCCESS_CADENCE_MS (24h),
 * failure retry CUTOFF_CAPTURE_FAILURE_RETRY_MS (1h), 30s deadline — and
 * spawns the `--_cutoff-checkpoint-worker` child, which captures an
 * enrollment cutoff snapshot and appends an authenticated checkpoint row
 * to fleet/cutoff-observation-checkpoints.jsonl under the ASHLR_HOME
 * storage root (~/.ashlr/fleet/, ASHLR_HOME-aware) via
 * recordCutoffObservationCheckpoint
 * (src/core/fleet/cutoff-observation-checkpoints.ts). Attempt outcomes
 * persist in fleet/cutoff-observation-scheduler.json —
 * {schemaVersion, active, lastAttemptAt, lastSuccessAt, lastFailureAt,
 * nextEligibleAt, lastOutcome, lastReason} — the durable dedup that
 * keeps a 24h-cadence job from refiring every tick.
 *
 * Until now the only reader of either file was the machinery itself:
 * readFleetCutoffCheckpointStatus (src/core/fleet/cutoff-observation-
 * status.ts) folds them into the point-in-time `cutoffCheckpoints` block
 * `phm fleet status` prints, and nobody folds a recurrence into work.
 * Three recorded shapes never became backlog items:
 *
 *  - Damaged durable state. The scheduler reader maps unreadable,
 *    oversized, non-private or off-contract state to 'degraded' and the
 *    scheduler then refuses every reserve as 'state-degraded' — captures
 *    silently stop while the daemon keeps ticking. The checkpoint
 *    reader's 'degraded'/'incomplete' verdicts (invalid-row,
 *    invalid-root, unreleased-tail, io-error stop reasons) mean the
 *    forensics ledger itself is going dark: released checkpoints are
 *    the only cutoff evidence merges and enrollment audits can cite.
 *  - Recurring capture failures. lastOutcome 'failure' stamps
 *    lastFailureAt and lastReason ('expired-attempt', 'timeout', the
 *    worker's own reason vocabulary) while lastSuccessAt stays at the
 *    last good capture; failures retry hourly, so a failure span that
 *    crosses a full success cadence and a UTC day boundary is the
 *    machinery failing for days, not one flaky pass.
 *  - Missed capture days. The checkpoint ledger's verified rows carry
 *    recordedAt per capture; with a 24h success cadence each elapsed
 *    UTC day after the first recorded capture should hold one. Three
 *    or more elapsed days inside the window holding none is recurring
 *    evidence the captures are not landing — daemon off-ticks, worker
 *    crashes, fence or kill-switch refusals, or a scheduler that never
 *    reserves.
 *
 * cutoffCaptureBacklogItems carries the same two reads into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation like the ci-boundary-sync,
 * post-merge-watch and tool-effect journal feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both files are read once through the writers' own
 *    readers — readCutoffCaptureSchedulerState and
 *    readCutoffObservationCheckpointsSnapshot — bounded, descriptor-
 *    checked, no-follow reads; nothing is written and no network, git,
 *    gh or launchctl is touched. A missing scheduler state or checkpoint
 *    ledger is the writer's clean never-ran state and yields no items;
 *    'unsupported' (win32) is expected and yields nothing.
 *  - Rows count only under the writer's contract. Checkpoint rows come
 *    from the authenticated snapshot read — released, digest-verified
 *    rows only — and only recordedAt stamps that parse inside the skew
 *    allowance count as capture days; scheduler fields count only when
 *    they hold the writer's own ISO timestamps and closed outcome
 *    vocabulary. Malformed or absent evidence contributes nothing and
 *    is never guessed into a count.
 *  - Recurring means recorded across days. The failing cell requires a
 *    failure span longer than one success cadence AND crossing a UTC
 *    day boundary against the last recorded success (or, when the
 *    scheduler never recorded one, the earliest verified checkpoint);
 *    the gaps cell requires at least CUTOFF_GAP_MIN_MISSED_DAYS elapsed
 *    capture-free UTC days inside the evidence window. A single failed
 *    attempt or one quiet day never queues a session.
 *  - Fleet machinery, fleet repo. Every cell describes this install's
 *    daemon capture pipeline and ASHLR_HOME state, so items emit only
 *    for the fleet's own repository ('phantom'), the same gate the
 *    sibling fleet-evidence feeds apply.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, timestamps and reasons are scrubbed and
 *    capped, lists are bounded, and the brief names the scheduler,
 *    worker, ledger and readers with the usual no-change escape when
 *    the window no longer reproduces or the cause is owner-side
 *    (selfImprove deliberately off, a pinned ops revision, KILL).
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  CUTOFF_CAPTURE_SUCCESS_CADENCE_MS,
  readCutoffCaptureSchedulerState,
  type CutoffCaptureSchedulerReadResult,
} from '../daemon/cutoff-checkpoint-scheduler.js';
import {
  readCutoffObservationCheckpointsSnapshot,
  type CutoffObservationCheckpointReadResult,
} from '../fleet/cutoff-observation-checkpoints.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: capture health is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit: one state-damage cell plus the recurring-evidence cells. */
export const CUTOFF_CAPTURE_MAX_ITEMS = 6;
/**
 * Evidence window for missed capture days and the failing cell's
 * lastFailureAt freshness — two weeks of a daily-cadence job is enough
 * resolved days to call a gap recurring without reaching past month-old
 * state the scheduler may simply have stopped refreshing.
 */
export const CUTOFF_CAPTURE_EVIDENCE_WINDOW_MS = 14 * 24 * 60 * 60 * 1_000;
/**
 * Elapsed UTC days inside the window holding no released checkpoint
 * before the gaps cell fires — daily-cadence jitter can skip one
 * calendar day, three is recurring.
 */
export const CUTOFF_GAP_MIN_MISSED_DAYS = 3;
/** Same one-minute future-skew ceiling the sibling folds apply to recorded timestamps. */
const FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded detail text is untrusted file content; flatten, scrub and cap before quoting. */
const MAX_FIELD_CHARS = 120;
/** Example timestamps/reasons quoted inside one prompt. */
const MAX_EXAMPLES = 5;

export interface CutoffCaptureItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Scheduler-state reader override (default: the writer's own readCutoffCaptureSchedulerState). */
  readScheduler?: () => CutoffCaptureSchedulerReadResult;
  /** Checkpoint-ledger reader override (default: the writer's own readCutoffObservationCheckpointsSnapshot). */
  readCheckpoints?: () => CutoffObservationCheckpointReadResult;
  /** Evaluation instant for window/day math (default: Date.now()). */
  nowMs?: number;
  /** Most items one call emits (default CUTOFF_CAPTURE_MAX_ITEMS). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Mirrors the writer's canonicalTimestamp: a short string Date.parse accepts. */
function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** UTC calendar day key for a parseable instant. */
function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max: number): string {
  return scrubSecrets(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Cells — recorded health shapes only
// ---------------------------------------------------------------------------

export type CutoffCaptureKind = 'state-damaged' | 'capture-failing' | 'capture-gaps';

/** One emitted cell: a machinery-health shape recorded in the two durable files. */
export interface CutoffCaptureCell {
  kind: CutoffCaptureKind;
  /**
   * Stable cell key hashed into the item id: the damaged-side set for
   * state-damaged, the outcome for capture-failing, 'gaps' for
   * capture-gaps — never counts or timestamps, so a refresh re-derives
   * the same id while the condition persists.
   */
  key: string;
  /** Sanitized recorded detail (damaged sides, stop reasons, failure reason, missed-day count). */
  detail: string;
  /** Up to MAX_EXAMPLES sanitized recorded timestamps inside the cell. */
  examples: string[];
  /** Recorded span facts quoted in the prompt (oldest/newest evidence instants). */
  oldest: string | null;
  newest: string | null;
}

interface CheckpointTimes {
  /** Parseable recordedAt instants inside the evidence window, sorted ascending. */
  windowed: number[];
  /** UTC day keys of every parseable recordedAt — a capture anywhere on a day marks it captured. */
  days: Set<string>;
  /** Earliest parseable recordedAt overall (machinery-age baseline), or null. */
  earliest: number | null;
  /** releasedRows/physicalRows/unreleasedRows and latestCapturedAt passthrough for prompts. */
  releasedRows: number;
  unreleasedRows: number;
  latestCapturedAt: string | null;
}

/**
 * Verified checkpoint capture instants. Only released rows the
 * authenticated snapshot read returned count; recordedAt is the
 * writer's own append stamp. Future-stamped rows beyond the skew
 * allowance and unparseable stamps contribute nothing.
 */
function checkpointTimes(read: CutoffObservationCheckpointReadResult, nowMs: number): CheckpointTimes {
  const windowStart = nowMs - CUTOFF_CAPTURE_EVIDENCE_WINDOW_MS;
  const times: number[] = [];
  const days = new Set<string>();
  let earliest: number | null = null;
  for (const row of read.checkpoints) {
    if (!isRecord(row)) continue;
    const ms = parseIsoMs(row['recordedAt']);
    if (ms === null || ms > nowMs + FUTURE_SKEW_MS) continue;
    times.push(ms);
    days.add(dayKey(ms));
    if (earliest === null || ms < earliest) earliest = ms;
  }
  times.sort((a, b) => a - b);
  return {
    windowed: times.filter((ms) => ms >= windowStart),
    days,
    earliest,
    releasedRows: read.releasedRows,
    unreleasedRows: read.unreleasedRows,
    latestCapturedAt: read.latestCapturedAt,
  };
}

/**
 * Pure: emit-worthy cells from the two writers' own read results.
 * state-damaged is aggregate — it fires the moment either durable file
 * reads degraded, because that is exactly the state that silently
 * stops captures; capture-failing and capture-gaps apply the
 * across-days recurrence bars.
 */
export function cutoffCaptureCells(
  scheduler: CutoffCaptureSchedulerReadResult,
  checkpoints: CutoffObservationCheckpointReadResult,
  nowMs: number,
): CutoffCaptureCell[] {
  const cells: CutoffCaptureCell[] = [];
  const times = checkpointTimes(checkpoints, nowMs);

  // -- state-damaged: either durable file the machinery depends on is damaged --
  const damagedSides: string[] = [];
  const damagedReasons: string[] = [];
  if (scheduler.sourceState === 'degraded') {
    damagedSides.push('scheduler-state');
    damagedReasons.push(...scheduler.stopReasons.map((r) => `scheduler ${fieldText(r, MAX_FIELD_CHARS)}`));
  }
  const ledgerDamaged = checkpoints.sourceState === 'degraded' || !checkpoints.complete ||
    checkpoints.stopReasons.length > 0;
  if (ledgerDamaged) {
    damagedSides.push('checkpoint-ledger');
    damagedReasons.push(...checkpoints.stopReasons.map((r) => `ledger ${fieldText(r, MAX_FIELD_CHARS)}`));
  }
  // A recorded scheduler success with zero released checkpoints is a
  // contradiction the writers' own reads expose: captures claimed to
  // land but the forensics ledger holds none.
  const schedulerSucceeded = scheduler.sourceState === 'healthy' &&
    parseIsoMs(scheduler.state?.lastSuccessAt ?? null) !== null;
  if (schedulerSucceeded && checkpoints.releasedRows === 0 && checkpoints.sourceState !== 'degraded') {
    damagedSides.push('checkpoint-evidence-missing');
    damagedReasons.push('scheduler records a successful capture but the checkpoint ledger holds no released rows');
  }
  if (damagedSides.length > 0) {
    cells.push({
      kind: 'state-damaged',
      key: damagedSides.slice().sort().join('+'),
      detail: fieldText([...new Set(damagedReasons)].join('; ') || 'durable state unreadable', MAX_FIELD_CHARS * 2),
      examples: [],
      oldest: null,
      newest: null,
    });
  }

  // -- capture-failing: lastOutcome 'failure' spanning >1 cadence across a UTC day boundary --
  const st = scheduler.sourceState === 'healthy' ? scheduler.state : null;
  if (st !== null && st.lastOutcome === 'failure') {
    const failMs = parseIsoMs(st.lastFailureAt);
    const windowStart = nowMs - CUTOFF_CAPTURE_EVIDENCE_WINDOW_MS;
    if (failMs !== null && failMs >= windowStart && failMs <= nowMs + FUTURE_SKEW_MS) {
      // Baseline: the last recorded success; when the scheduler never
      // recorded one, the earliest verified checkpoint is the oldest
      // proof the machinery ever captured — either way the span must
      // exceed one success cadence and cross a UTC day boundary.
      let baseMs = parseIsoMs(st.lastSuccessAt);
      let baseLabel = 'last recorded success';
      if (baseMs === null && times.earliest !== null) {
        baseMs = times.earliest;
        baseLabel = 'earliest released checkpoint';
      }
      if (baseMs !== null && failMs - baseMs > CUTOFF_CAPTURE_SUCCESS_CADENCE_MS &&
          dayKey(failMs) !== dayKey(baseMs)) {
        const reason = fieldText(st.lastReason ?? 'unrecorded', MAX_FIELD_CHARS);
        cells.push({
          kind: 'capture-failing',
          key: `failure:${reason}`,
          detail: fieldText(`lastOutcome failure, reason ${reason}, span measured from ${baseLabel}`, MAX_FIELD_CHARS),
          examples: [
            st.lastFailureAt ?? '',
            st.lastSuccessAt ?? '(never recorded)',
          ].filter((s) => s !== '').slice(0, MAX_EXAMPLES),
          oldest: st.lastSuccessAt ?? (times.earliest !== null ? new Date(times.earliest).toISOString() : null),
          newest: st.lastFailureAt,
        });
      }
    }
  }

  // -- capture-gaps: elapsed UTC days inside the window with no released checkpoint --
  if (times.earliest !== null) {
    const windowStart = nowMs - CUTOFF_CAPTURE_EVIDENCE_WINDOW_MS;
    const firstDay = dayKey(times.earliest);
    const today = dayKey(nowMs);
    const capturedDays = times.days;
    const missed: string[] = [];
    // Walk UTC days from the day after the first recorded capture up to
    // yesterday — today may not be due yet, and days before the first
    // capture cannot be "missed" (the machinery had produced nothing).
    const startMs = Math.max(Date.parse(`${firstDay}T00:00:00.000Z`) + 24 * 60 * 60 * 1_000, windowStart);
    for (let ms = startMs; ms < nowMs; ms += 24 * 60 * 60 * 1_000) {
      const day = dayKey(ms);
      if (day === today || day === firstDay) continue;
      if (day < firstDay) continue;
      if (!capturedDays.has(day)) missed.push(day);
    }
    if (missed.length >= CUTOFF_GAP_MIN_MISSED_DAYS) {
      cells.push({
        kind: 'capture-gaps',
        key: 'gaps',
        detail: fieldText(`${missed.length} elapsed UTC days inside the ${Math.round(CUTOFF_CAPTURE_EVIDENCE_WINDOW_MS / 86_400_000)}-day window hold no released checkpoint`, MAX_FIELD_CHARS),
        examples: missed.slice(0, MAX_EXAMPLES),
        oldest: missed[0] ?? null,
        newest: missed[missed.length - 1] ?? null,
      });
    }
  }

  const rank = (c: CutoffCaptureCell): number =>
    c.kind === 'state-damaged' ? 0 : c.kind === 'capture-failing' ? 1 : 2;
  return cells.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is fleet/cutoff-observation-scheduler.json and fleet/cutoff-observation-checkpoints.jsonl under the ASHLR_HOME storage root (~/.ashlr/fleet/, ASHLR_HOME-aware) — the cutoff-observation capture\'s durable state and authenticated checkpoint ledger. scheduleCutoffCheckpointAfterTick (src/core/daemon/loop.ts) asks the scheduler (src/core/daemon/cutoff-checkpoint-scheduler.ts) to reserve an attempt once per resident tick; reserveCutoffCaptureAttempt spawns the `--_cutoff-checkpoint-worker` child (src/core/daemon/cutoff-checkpoint-child.ts, src/core/daemon/cutoff-checkpoint-worker.ts) which captures an enrollment cutoff snapshot and appends a digest-chained checkpoint via recordCutoffObservationCheckpoint (src/core/fleet/cutoff-observation-checkpoints.ts); completeCutoffCaptureAttempt/cancelCutoffCaptureAttempt stamp lastOutcome, lastReason, lastSuccessAt, lastFailureAt and nextEligibleAt back into the scheduler state (24h success cadence, 1h failure retry, 30s deadline). Until this feed the only reader was readFleetCutoffCheckpointStatus (src/core/fleet/cutoff-observation-status.ts) behind `phm fleet status` — a point-in-time block nobody folds into work.';

const NO_CHANGE = 'If the window has rolled forward, the scheduler state or checkpoint ledger rotated or truncated past the adverse rows, the failures trace to owner-side causes this repository cannot fix (foundry.selfImprove deliberately off, a pinned ops revision, the KILL switch, host sleep or launchd scheduling), or the captures are landing again now — report no-change and name the evidence.';

function cellTitle(cell: CutoffCaptureCell): string {
  const base = cell.kind === 'state-damaged'
    ? 'Cutoff-observation capture state damaged — forensics may be going dark'
    : cell.kind === 'capture-failing'
      ? 'Cutoff-observation captures keep failing — checkpoint ledger starving'
      : 'Cutoff-observation captures keep missing their daily cadence';
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: CutoffCaptureCell): string {
  return `fleet-cutoff-capture-${createHash('sha256').update(`cutoff-capture:${cell.kind}:${cell.key}`).digest('hex').slice(0, 16)}`;
}

function schedulerText(scheduler: CutoffCaptureSchedulerReadResult): string {
  if (scheduler.sourceState !== 'healthy' || scheduler.state === null) {
    return ` The scheduler state read '${scheduler.sourceState}'${scheduler.stopReasons.length > 0 ? ` (stop reasons: ${scheduler.stopReasons.join(', ')})` : ''} — its contents are unknown, never guessed.`;
  }
  const st = scheduler.state;
  const parts = [
    `lastOutcome ${st.lastOutcome ?? '(none)'}`,
    st.lastReason !== null ? `lastReason ${fieldText(st.lastReason, MAX_FIELD_CHARS)}` : null,
    st.lastAttemptAt !== null ? `lastAttemptAt ${st.lastAttemptAt}` : null,
    st.lastSuccessAt !== null ? `lastSuccessAt ${st.lastSuccessAt}` : 'no recorded success',
    st.lastFailureAt !== null ? `lastFailureAt ${st.lastFailureAt}` : null,
    st.nextEligibleAt !== null ? `nextEligibleAt ${st.nextEligibleAt}` : null,
  ].filter((s): s is string => s !== null);
  return ` Scheduler state (healthy): ${parts.join(', ')}.`;
}

function checkpointText(checkpoints: CutoffObservationCheckpointReadResult): string {
  if (checkpoints.sourceState === 'missing') {
    return ' The checkpoint ledger is absent — no capture has ever been recorded on this install (a clean never-ran state, not damage by itself).';
  }
  const parts = [
    `sourceState ${checkpoints.sourceState}`,
    `complete ${checkpoints.complete}`,
    `${checkpoints.releasedRows} released / ${checkpoints.physicalRows} physical / ${checkpoints.unreleasedRows} unreleased rows`,
    checkpoints.latestCapturedAt !== null ? `latestCapturedAt ${checkpoints.latestCapturedAt}` : 'no released capture',
    checkpoints.stopReasons.length > 0 ? `stopReasons ${checkpoints.stopReasons.join(', ')}` : null,
  ].filter((s): s is string => s !== null);
  return ` Checkpoint ledger: ${parts.join('; ')}.`;
}

function snapshotText(
  scheduler: CutoffCaptureSchedulerReadResult,
  checkpoints: CutoffObservationCheckpointReadResult,
): string {
  return `${schedulerText(scheduler)}${checkpointText(checkpoints)}`;
}

function cellPrompt(
  cell: CutoffCaptureCell,
  scheduler: CutoffCaptureSchedulerReadResult,
  checkpoints: CutoffObservationCheckpointReadResult,
): string {
  const scope = cell.kind === 'state-damaged'
    ? `Phantom's cutoff-observation capture depends on two durable files under the ASHLR_HOME fleet directory, and recorded state says at least one is damaged (${cell.detail}). readCutoffCaptureSchedulerState degrades every reserve to 'state-degraded' while its file is unreadable — captures silently stop; a degraded or incomplete checkpoint ledger means the forensics rows merges and enrollment audits cite are being lost or can no longer be verified.`
    : cell.kind === 'capture-failing'
      ? `Phantom's cutoff-observation capture keeps failing: the scheduler's last recorded outcome is 'failure' (${cell.detail}) and the failure span crosses a full 24h success cadence and a UTC day boundary — hourly retries are not recovering it, so released checkpoints are starving.`
      : `Phantom's cutoff-observation captures keep missing their daily cadence: ${cell.detail}. With a 24h success cadence each elapsed UTC day after the first recorded capture should hold one released checkpoint; the recorded ledger shows whole days with none.`;
  const examples = cell.examples.length === 0 ? '' : ` Recorded evidence: ${cell.examples.join(', ')}.`;
  const span = cell.oldest !== null && cell.newest !== null && cell.oldest !== cell.newest
    ? ` Recorded span ${cell.oldest} to ${cell.newest}.`
    : cell.newest !== null ? ` Latest recorded evidence ${cell.newest}.` : '';
  return [
    `Phantom's cutoff forensics may be going dark — the daily enrollment-cutoff captures that give merge and enrollment audits their observation-only evidence are this install's own machinery, and recorded state says they are damaged or not landing.`,
    '',
    `${scope}${examples}${span}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns it before changing anything: check whether the daemon is ticking at all and whether scheduleCutoffCheckpointAfterTick is reaching reserveCutoffCaptureAttempt (a deliberately disabled foundry.selfImprove or a pinned ops revision is owner-side — name it rather than working around it), whether the --_cutoff-checkpoint-worker child runs and where it exits (captureEnrollmentCutoffSnapshotV2, the mutation fence, the KILL switch and the 30s deadline in cutoff-checkpoint-scheduler.ts), whether the scheduler state file or checkpoint ledger is damaged on disk (permissions, ownership, nlink, the provenance key behind readOnlyKeyProvider), and whether metrics/jobs.jsonl or the daemon log shows the capture attempts. If captures are landing again now or the window no longer reproduces, ${NO_CHANGE}${snapshotText(scheduler, checkpoints)}`,
  ].join('\n');
}

/**
 * Backlog items for the cutoff-observation capture's recorded health.
 * Total: missing scheduler state or checkpoint ledger is a clean
 * never-ran source, reader failures yield no items rather than partial
 * evidence, and the whole pass is wrapped so nothing throws into
 * discovery.
 */
export async function cutoffCaptureBacklogItems(
  opts: CutoffCaptureItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.nowMs ?? Date.now();
    const readScheduler = opts.readScheduler ?? readCutoffCaptureSchedulerState;
    const readCheckpoints = opts.readCheckpoints ?? readCutoffObservationCheckpointsSnapshot;
    const scheduler = readScheduler();
    const checkpoints = readCheckpoints();
    const cells = cutoffCaptureCells(scheduler, checkpoints, nowMs);
    const bounded = Math.max(1, Math.min(opts.limit ?? CUTOFF_CAPTURE_MAX_ITEMS, CUTOFF_CAPTURE_MAX_ITEMS));
    return cells.slice(0, bounded).map((cell) => ({
      id: cellId(cell),
      title: cellTitle(cell),
      prompt: cellPrompt(cell, scheduler, checkpoints),
      area: 'cutoff-capture',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
