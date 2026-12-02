/**
 * Resolution-observer health → self-improvement backlog items.
 *
 * After every durable resident tick the daemon schedules the resolution
 * observer (scheduleResolutionObserverAfterTick in src/core/daemon/loop.ts
 * → scheduleResolutionObserverChild in
 * src/core/daemon/resolution-observer-scheduler.ts), which spawns the
 * resolution-observer-child entry. The child runs runResolutionObserver
 * (src/core/fleet/resolution-observer.ts): it compares the durable
 * backlog's merge-verify-contract scanner observations against the
 * checkpoint's pending 'present' set, and when a flagged objective later
 * reads 'absent' with verified digests it records a ResolutionWitness
 * through recordResolutionWitness
 * (src/core/fleet/resolution-witness-ledger.ts →
 * ~/.ashlr/fleet/resolution-witnesses.jsonl — a different file the
 * sibling resolutionWitnessBacklogItems feed already folds). Two durable
 * files carry the observer's own state under ~/.ashlr/fleet/:
 *
 *  - resolution-observer.json — the checkpoint {schemaVersion,
 *    backlogGeneratedAt, updatedAt, pending, lastRun}: the pending
 *    'present' observations awaiting an 'absent' confirmation plus the
 *    last run summary that wrote it.
 *  - resolution-observer-run.json — the latest completed run summary
 *    {observerRunId, startedAt, completedAt, outcome, backlogGeneratedAt,
 *    reposObserved, pendingObjectives, transitionsMatched, recorded,
 *    replayed, conflicted, invalid, failed}. Every finished run
 *    overwrites it (writeResolutionObserverRunSummary keeps the newest
 *    completedAt; the parent scheduler also stamps a 'deadline-exceeded'
 *    summary when it kills an overdue child).
 *
 * Until now the only reader of either file was
 * readResolutionObserverStatus (src/core/fleet/resolution-observer.ts),
 * folded into the point-in-time `cutoffCheckpoints`-style block
 * `phm fleet status` prints — a display nobody carries into work. Two
 * recorded shapes never became backlog items:
 *
 *  - Damaged durable state. readResolutionObserverCheckpoint and
 *    readResolutionObserverRunSummary map unreadable, oversized,
 *    non-private or off-contract files to 'degraded' — and a degraded
 *    checkpoint makes every subsequent run return 'write-failed'
 *    before it can persist, so scanner self-resolution evidence
 *    silently stops while the daemon keeps ticking.
 *  - Failing latest run. The run summary's outcome vocabulary splits
 *    into the writer's own success set (seeded, completed, duplicate)
 *    and the failure set readResolutionObserverStatus already counts
 *    toward its degraded verdict — stale (the backlog snapshot moved
 *    backwards vs the checkpoint cursor), source-unavailable (the
 *    backlog snapshot missing/degraded/truncated, its repo set
 *    mismatched, or an observation digest that fails verification),
 *    cancelled and deadline-exceeded (the 250ms child deadline or the
 *    parent's 500ms kill), capacity-exceeded (more 'present' repos
 *    than maxRepos, so transitions can no longer be tracked) and
 *    write-failed (degraded checkpoint, a refused checkpoint write, or
 *    a witness append that conflicted, went invalid or failed). The
 *    observer is scheduled after every durable tick, so a fresh failure
 *    outcome is the machinery's current verdict, not a historical one;
 *    only the newest run is retained, so the cell quotes the recorded
 *    outcome and lets the no-change escape cover a transient that the
 *    next tick already cleared.
 *
 * resolutionObserverBacklogItems carries both reads into discoverBacklog
 * so `phm improve discover` and the scheduler's autoDiscover queue the
 * investigation like the cutoff-capture, ci-boundary-sync and
 * resolution-witness feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Both files are read once through the writers' own
 *    readers — bounded descriptor-checked, no-follow reads under the
 *    same 20ms store lock the writer takes; nothing is written, no
 *    directory is created and no provenance key is minted (unlike
 *    readResolutionWitnesses, which this fold deliberately does not
 *    use). A missing file is the writer's clean never-ran state and
 *    yields no items.
 *  - Rows count only under the writer's contract. The readers return
 *    only sanitized records — canonical timestamps, the closed outcome
 *    vocabulary, safe-integer counters — and the fold re-parses
 *    completedAt defensively; malformed or absent evidence contributes
 *    nothing and is never guessed into a verdict.
 *  - Recurring means current, not ancient. The failing cell requires
 *    the latest run's completedAt inside the evidence window (24h —
 *    the observer runs per durable tick, so a run older than that means
 *    the observer has not completed recently and an aged failure is not
 *    current proof; a daemon that stopped ticking is other feeds'
 *    evidence). A single transient failure clears itself on the next
 *    successful run — the item simply stops re-deriving.
 *  - Fleet machinery, fleet repo. Every cell describes this install's
 *    observer pipeline and ~/.ashlr/fleet state, so items emit only
 *    for the fleet's own repository ('phantom'), the same gate the
 *    sibling fleet-evidence feeds apply.
 *  - Every emitted prompt keeps the evidence framing: the recorded
 *    outcome, timestamps and counters are quoted only as recorded,
 *    text is scrubbed and capped, and the brief names the scheduler,
 *    child, observer, readers and witness-ledger sibling with the
 *    usual no-change escape when the window no longer reproduces or
 *    the cause is owner-side (selfImprove deliberately off, a pinned
 *    ops revision, the KILL switch, host sleep).
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readResolutionObserverCheckpoint,
  readResolutionObserverRunSummary,
  type ResolutionObserverOutcome,
  type ResolutionObserverReadResult,
  type ResolutionObserverRunReadResult,
} from '../fleet/resolution-observer.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fleet's own repository label: observer health is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit: one state-damage cell plus the latest-run-outcome cell. */
export const RESOLUTION_OBSERVER_MAX_ITEMS = 4;
/**
 * Evidence window for the failing cell — the observer is scheduled
 * after every durable resident tick, so a latest-run completedAt older
 * than a day means no run has completed recently and the recorded
 * failure is not current proof.
 */
export const RESOLUTION_OBSERVER_EVIDENCE_WINDOW_MS = 24 * 60 * 60 * 1_000;
/** Same one-minute future-skew ceiling the sibling folds apply to recorded timestamps. */
const FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded detail text is untrusted file content; flatten, scrub and cap before quoting. */
const MAX_FIELD_CHARS = 120;
/** Example timestamps quoted inside one prompt. */
const MAX_EXAMPLES = 5;

/**
 * The failure half of the run-outcome vocabulary — the same set
 * readResolutionObserverStatus counts toward its degraded verdict.
 * seeded/completed/duplicate are the writer's success outcomes and
 * never emit.
 */
const FAILURE_OUTCOMES: ReadonlySet<ResolutionObserverOutcome> = new Set([
  'stale',
  'source-unavailable',
  'cancelled',
  'deadline-exceeded',
  'capacity-exceeded',
  'write-failed',
]);

export interface ResolutionObserverItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Checkpoint reader override (default: the writer's own readResolutionObserverCheckpoint). */
  readCheckpoint?: () => ResolutionObserverReadResult;
  /** Run-summary reader override (default: the writer's own readResolutionObserverRunSummary). */
  readRun?: () => ResolutionObserverRunReadResult;
  /** Evaluation instant for window math (default: Date.now()). */
  nowMs?: number;
  /** Most items one call emits (default RESOLUTION_OBSERVER_MAX_ITEMS). */
  limit?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Mirrors the writer's canonicalTimestamp: a short string Date.parse accepts. */
function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max: number): string {
  return scrubSecrets(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Cells — recorded health shapes only
// ---------------------------------------------------------------------------

export type ResolutionObserverKind = 'state-damaged' | 'run-failing';

/** One emitted cell: a machinery-health shape recorded in the two durable files. */
export interface ResolutionObserverCell {
  kind: ResolutionObserverKind;
  /**
   * Stable cell key hashed into the item id: the damaged-side set for
   * state-damaged, the recorded outcome for run-failing — never counts
   * or timestamps, so a refresh re-derives the same id while the
   * condition persists.
   */
  key: string;
  /** Sanitized recorded detail (damaged sides, failing outcome). */
  detail: string;
  /** Up to MAX_EXAMPLES sanitized recorded timestamps inside the cell. */
  examples: string[];
  /** Recorded span facts quoted in the prompt (oldest/newest evidence instants). */
  oldest: string | null;
  newest: string | null;
}

/**
 * Pure: emit-worthy cells from the two writers' own read results.
 * state-damaged fires the moment either durable file reads degraded —
 * that is exactly the state that silently stops witness recording;
 * run-failing applies the freshness bar to the latest recorded run.
 */
export function resolutionObserverCells(
  checkpoint: ResolutionObserverReadResult,
  run: ResolutionObserverRunReadResult,
  nowMs: number,
): ResolutionObserverCell[] {
  const cells: ResolutionObserverCell[] = [];

  // -- state-damaged: either durable file the machinery depends on is damaged --
  const damagedSides: string[] = [];
  if (checkpoint.sourceState === 'degraded') damagedSides.push('checkpoint');
  if (run.sourceState === 'degraded') damagedSides.push('run-summary');
  if (damagedSides.length > 0) {
    cells.push({
      kind: 'state-damaged',
      key: damagedSides.slice().sort().join('+'),
      detail: fieldText(`durable state degraded: ${damagedSides.join(', ')}`, MAX_FIELD_CHARS),
      examples: [],
      oldest: null,
      newest: null,
    });
  }

  // -- run-failing: the latest recorded run's outcome is in the failure vocabulary --
  if (run.sourceState === 'healthy' && run.run !== null) {
    const summary = run.run;
    const completedMs = parseIsoMs(summary.completedAt);
    const windowStart = nowMs - RESOLUTION_OBSERVER_EVIDENCE_WINDOW_MS;
    if (
      completedMs !== null &&
      completedMs >= windowStart &&
      completedMs <= nowMs + FUTURE_SKEW_MS &&
      FAILURE_OUTCOMES.has(summary.outcome)
    ) {
      cells.push({
        kind: 'run-failing',
        key: summary.outcome,
        detail: fieldText(`latest run outcome '${summary.outcome}'`, MAX_FIELD_CHARS),
        examples: [summary.completedAt, summary.startedAt].filter((s) => s !== '').slice(0, MAX_EXAMPLES),
        oldest: summary.startedAt,
        newest: summary.completedAt,
      });
    }
  }

  const rank = (c: ResolutionObserverCell): number =>
    c.kind === 'state-damaged' ? 0 : 1;
  return cells.sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/fleet/resolution-observer.json and ~/.ashlr/fleet/resolution-observer-run.json — the resolution observer\'s durable checkpoint and latest run summary under the install home. scheduleResolutionObserverAfterTick (src/core/daemon/loop.ts) asks the scheduler (src/core/daemon/resolution-observer-scheduler.ts) to spawn the resolution-observer-child entry after every durable resident tick; the child runs runResolutionObserver (src/core/fleet/resolution-observer.ts), which compares the durable backlog\'s merge-verify-contract scanner observations against the checkpoint\'s pending \'present\' set and records ResolutionWitness rows through recordResolutionWitness (src/core/fleet/resolution-witness-ledger.ts → ~/.ashlr/fleet/resolution-witnesses.jsonl — the sibling witness ledger resolutionWitnessBacklogItems already folds) before writing the checkpoint (writeResolutionObserverCheckpoint) and the run summary (writeResolutionObserverRunSummary, which also stamps the parent-killed \'deadline-exceeded\' record). readResolutionObserverCheckpoint and readResolutionObserverRunSummary feed readResolutionObserverStatus behind `phm fleet status` — until this feed a point-in-time block nobody folds into work.';

const NO_CHANGE = 'If the window has rolled forward, the newest recorded run succeeded (the failure was a transient — a deadline race, a shutdown cancel, a one-off stale snapshot), the damaged files were repaired, rotated or removed, the observer is deliberately idle (foundry.selfImprove off, a pinned ops revision, the KILL switch, host sleep), or this checkout is not the fleet install the files describe — report no-change and name the evidence.';

function cellTitle(cell: ResolutionObserverCell): string {
  const base = cell.kind === 'state-damaged'
    ? 'Resolution observer state damaged — self-resolution witnesses may be going dark'
    : `Resolution observer keeps failing — latest run '${cell.key}'`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: ResolutionObserverCell): string {
  return `fleet-resolution-observer-${createHash('sha256').update(`resolution-observer:${cell.kind}:${cell.key}`).digest('hex').slice(0, 16)}`;
}

function checkpointText(checkpoint: ResolutionObserverReadResult): string {
  if (checkpoint.sourceState === 'missing') {
    return ' The checkpoint file is absent — the observer has never recorded state on this install (a clean never-ran state, not damage by itself).';
  }
  if (checkpoint.sourceState === 'degraded' || checkpoint.checkpoint === null) {
    return ` The checkpoint read '${checkpoint.sourceState}' — its contents are unknown, never guessed.`;
  }
  const cp = checkpoint.checkpoint;
  const parts = [
    `backlogGeneratedAt ${cp.backlogGeneratedAt}`,
    `updatedAt ${cp.updatedAt}`,
    `${cp.pending.length} pending 'present' observation(s)`,
    `lastRun outcome ${cp.lastRun.outcome} at ${cp.lastRun.completedAt}`,
  ];
  return ` Checkpoint (healthy): ${parts.join('; ')}.`;
}

function runText(run: ResolutionObserverRunReadResult): string {
  if (run.sourceState === 'missing') {
    return ' The run-summary file is absent — no observer run has been recorded on this install (a clean never-ran state, not damage by itself).';
  }
  if (run.sourceState === 'degraded' || run.run === null) {
    return ` The run-summary read '${run.sourceState}' — its contents are unknown, never guessed.`;
  }
  const r = run.run;
  const counters = [
    `reposObserved ${r.reposObserved}`,
    `pendingObjectives ${r.pendingObjectives}`,
    `transitionsMatched ${r.transitionsMatched}`,
    `recorded ${r.recorded}`,
    `replayed ${r.replayed}`,
    `conflicted ${r.conflicted}`,
    `invalid ${r.invalid}`,
    `failed ${r.failed}`,
  ];
  return ` Latest run (healthy): outcome ${r.outcome}, startedAt ${r.startedAt}, completedAt ${r.completedAt}, observerRunId ${fieldText(r.observerRunId, MAX_FIELD_CHARS)}; ${counters.join(', ')}.`;
}

function snapshotText(
  checkpoint: ResolutionObserverReadResult,
  run: ResolutionObserverRunReadResult,
): string {
  return `${checkpointText(checkpoint)}${runText(run)}`;
}

function cellPrompt(
  cell: ResolutionObserverCell,
  checkpoint: ResolutionObserverReadResult,
  run: ResolutionObserverRunReadResult,
): string {
  const scope = cell.kind === 'state-damaged'
    ? `Phantom's resolution observer keeps two durable files under ~/.ashlr/fleet/ — the pending-observation checkpoint and the latest run summary — and recorded state says at least one is damaged (${cell.detail}). A degraded checkpoint makes every subsequent run return 'write-failed' before it can persist, and a degraded run summary leaves the fleet's own status verdict degraded; scanner 'present'→'absent' transitions stop producing resolution witnesses, so self-resolved objectives lose their evidence silently.`
    : `Phantom's resolution observer keeps failing: the latest recorded run outcome is '${cell.key}' (${cell.detail}) inside the evidence window. The observer is scheduled after every durable resident tick, so a fresh failure outcome is the machinery's current verdict — 'source-unavailable' means the backlog snapshot or an observation digest failed verification, 'deadline-exceeded'/'cancelled' mean the 250ms child deadline or the parent's 500ms kill fired, 'capacity-exceeded' means more 'present' repos than maxRepos so transitions can no longer be tracked, 'write-failed' means a degraded or refused state write or a conflicted/invalid/failed witness append, and 'stale' means the backlog snapshot moved backwards against the checkpoint cursor.`;
  const examples = cell.examples.length === 0 ? '' : ` Recorded evidence: ${cell.examples.join(', ')}.`;
  const span = cell.oldest !== null && cell.newest !== null && cell.oldest !== cell.newest
    ? ` Recorded span ${cell.oldest} to ${cell.newest}.`
    : cell.newest !== null ? ` Latest recorded evidence ${cell.newest}.` : '';
  return [
    `Phantom's resolution observer may be going dark — the per-tick machinery that turns scanner-flagged 'present' objectives into verified self-resolution witnesses is this install's own, and recorded state says its durable files are damaged or its latest run failed.`,
    '',
    `${scope}${examples}${span}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns it before changing anything: check whether the daemon is ticking at all and whether scheduleResolutionObserverAfterTick is reaching scheduleResolutionObserverChild (a deliberately disabled foundry.selfImprove or a pinned ops revision is owner-side — name it rather than working around it), whether the resolution-observer-child entry runs inside its deadline and mutation fence (KILL switch, acquireOutwardMutationFence, the 250ms observer deadline against the 500ms parent timeout in resolution-observer-scheduler.ts), whether loadBacklog still returns a durable snapshot whose merge-verify-contract observations cover every backlog repo (the source-unavailable shapes in runResolutionObserverCore), whether ~/.ashlr/fleet/resolution-observer.json or resolution-observer-run.json is damaged on disk (permissions, ownership, nlink, size bound), and whether recordResolutionWitness's store lock or the witness ledger is what the 'write-failed' counters name. ${NO_CHANGE}${snapshotText(checkpoint, run)}`,
  ].join('\n');
}

/**
 * Backlog items for the resolution observer's recorded health.
 * Total: missing state is a clean never-ran source, reader failures
 * yield no items rather than partial evidence, and the whole pass is
 * wrapped so nothing throws into discovery.
 */
export async function resolutionObserverBacklogItems(
  opts: ResolutionObserverItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.nowMs ?? Date.now();
    const checkpoint = (opts.readCheckpoint ?? readResolutionObserverCheckpoint)();
    const run = (opts.readRun ?? readResolutionObserverRunSummary)();
    const cells = resolutionObserverCells(checkpoint, run, nowMs);
    const bounded = Math.max(1, Math.min(opts.limit ?? RESOLUTION_OBSERVER_MAX_ITEMS, RESOLUTION_OBSERVER_MAX_ITEMS));
    return cells.slice(0, bounded).map((cell) => ({
      id: cellId(cell),
      title: cellTitle(cell),
      prompt: cellPrompt(cell, checkpoint, run),
      area: 'resolution-observer',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
