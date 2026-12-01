/**
 * Local fleet snapshot → self-improvement backlog items.
 *
 * While `daemon.localFleet.enabled` is on, every daemon tick projects the
 * local fleet's own observation record to
 * ~/.ashlr/local-fleet/snapshot.json — a LocalFleetSnapshotV1 carrying the
 * serving runtime's capacity verdict, slot utilisation, the agents in
 * flight, the claimable queue depth, the bounded tail of finished agent
 * turns, the monitor's health verdict and the since-start totals — through
 * LocalFleetMonitor.publish → writeLocalFleetSnapshot
 * (src/core/daemon/local-fleet.ts), called from the tick loop
 * (src/core/daemon/loop.ts) on every publish point. The file is explicitly
 * observational (`authority: 'none'`): it authorises nothing and gates no
 * dispatch.
 *
 * Its only readers today are point-in-time surfaces — the web cockpit's
 * control API (src/core/verse/control-api.ts) and the LocalRuntimePanel —
 * a current-state render, never a trend and never work. Two degraded
 * states never became backlog items:
 *
 *  - Runtime down. `health.state === 'runtime-down'` is the monitor's own
 *    verdict that the serving runtime has now failed RUNTIME_DOWN_THRESHOLD
 *    (2) consecutive observations — unreachable probes OR dispatches that
 *    reached the runtime and failed/timed out (the two streaks
 *    recordRuntimeFailure/recordRuntimeSuccess keep separate so a runtime
 *    answering /health while refusing every completion cannot report
 *    'healthy'). The loop parks dispatch into it with an exponential
 *    backoff, so local capacity is silently gone while every other lane
 *    keeps working. 'degraded' is deliberately below the bar: it means
 *    exactly one consecutive failure, the transient case the monitor is
 *    built to absorb.
 *  - Adverse turn outcomes. Even while health stays 'healthy' or flickers
 *    'degraded' — failures alternating with just enough successes to never
 *    reach two in a row — the bounded `recent` tail can show a local
 *    runtime whose dispatched turns fail or hit the hang watchdog at a
 *    rate no consecutive-streak counter will ever name. `recent` holds at
 *    most the monitor's recentLimit completions (20 by default, 200 hard
 *    cap), so the fold measures the CURRENT rate over that retained tail,
 *    never the since-start `totals` (which never decay and would quote a
 *    bad week from months ago as if it were now). A turn counts as
 *    dispatched — reached a model terminal state — on proposed,
 *    no-proposal, failed or timeout; cancelled and skipped never reached
 *    the model and are lifecycle, not quality evidence.
 *
 * localFleetBacklogItems carries both into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them like
 * the sibling fleet-evidence sources.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. One readLocalFleetSnapshot call through its public bounded
 *    reader (a single readFileSync + JSON.parse + shallow shape check, no
 *    lock, no directory creation, no network); the fold writes nothing.
 *    A verified-absent snapshot ('missing' — the fleet was never enabled
 *    here, or was disabled before it ever published) yields no items, and
 *    'stale' yields none either: a projection older than
 *    LOCAL_FLEET_SNAPSHOT_STALE_MS means the daemon stopped ticking, which
 *    is the daemon-liveness folds' evidence, not this artifact's fault —
 *    and a snapshot frozen at its last enabled state cannot distinguish
 *    "daemon died" from "operator disabled the fleet", so it is measured
 *    absence, never inferred failure.
 *  - 'unreadable' is the one freshness state that IS this artifact's own
 *    damage: the file exists (or the read failed for a reason other than
 *    ENOENT) but will not parse or fails the writer's shape contract — a
 *    torn write, an off-contract writer, or post-hoc corruption of an
 *    observation file every cockpit surface then renders blind.
 *  - Disabled stays silent. publish() only runs inside the tick's
 *    `localFleet.enabled` branch, so a disabled fleet writes nothing
 *    current; a fresh snapshot whose `enabled` is not exactly true is not
 *    evidence the fleet is live, and its health/outcome fields describe a
 *    monitor that is no longer being fed. Both outcome and runtime-down
 *    cells gate on `enabled === true` read from the SAME fresh snapshot —
 *    never from a stale copy.
 *  - Fleet machinery only. The snapshot describes this install's local
 *    dispatch runtime and carries no repository column of its own (the
 *    per-turn `repo` is the item repo, not the backlog target), and the
 *    fix — the runtime, the monitor, the publish path — lives in this
 *    repository's daemon, so items emit only when the backlog target's
 *    repository name is 'phantom', the same last-segment rule the sibling
 *    machinery feeds apply.
 *  - Dedup is downstream. The unreadable id is fixed and the other ids
 *    hash only the cell kind — never counts, rates or timestamps — so a
 *    refresh re-derives the same ids while the condition holds and
 *    appendUserBacklogItems adds only what is new; a runtime that
 *    recovers, or an outcome rate that falls back under the emit bar,
 *    simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as the snapshot recorded them, the bounded window is stated,
 *    and the brief names the store, the writer, the reader contract and
 *    the consumer surfaces with the usual no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readLocalFleetSnapshot,
  type LocalFleetSnapshotRead,
} from '../daemon/local-fleet.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is three snapshot-health signals. */
export const LOCAL_FLEET_BACKLOG_MAX_ITEMS = 3;
const LOCAL_FLEET_ITEM_HARD_MAX = 8;
/**
 * Dispatched turns the bounded `recent` tail must hold before the
 * adverse-outcome rate means anything — the same small-sample floor the
 * tuning heuristics apply. Below it the window is too thin to call a rate.
 */
export const LOCAL_FLEET_MIN_DISPATCHED_TURNS = 8;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the snapshot is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

/** The readLocalFleetSnapshot result shape, named for option and fold signatures. */
export type LocalFleetRead = LocalFleetSnapshotRead;

export interface LocalFleetItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /**
   * Snapshot read override (default: one readLocalFleetSnapshot call with
   * the production clock and staleness bound). Tests inject a recorded
   * read so no filesystem or wall clock is touched.
   */
  readSnapshot?: () => LocalFleetRead;
  /** Most items one call emits (default LOCAL_FLEET_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Fold (pure — no I/O)
// ---------------------------------------------------------------------------

export type LocalFleetCell =
  | { kind: 'unreadable'; reason: string }
  | {
      kind: 'runtime-down';
      state: string;
      consecutiveRuntimeFailures: number | null;
      backoffMs: number | null;
      lastRuntimeFailureAt: string | null;
      reasons: string[];
    }
  | {
      kind: 'adverse-outcomes';
      observed: number;
      dispatched: number;
      adverse: number;
      proposed: number;
      noProposal: number;
      failed: number;
      timedOut: number;
      cancelled: number;
      skipped: number;
    };

/** A snapshot sub-field read defensively: validSnapshot is shallow, so nested values are re-checked. */
function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function strList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string').slice(0, max);
}

/**
 * Fold one snapshot read into its adverse cells. Pure — the caller
 * supplies the read. 'missing' and 'stale' are measured absence (never
 * enabled, or the daemon stopped ticking — owned by the liveness folds),
 * 'unreadable' is this artifact's own damage, and a fresh snapshot whose
 * fleet is not enabled carries no live evidence. Counts the snapshot
 * could not verify arrive as null and are never coerced.
 */
export function foldLocalFleetCells(read: LocalFleetRead): LocalFleetCell[] {
  if (read.freshness === 'unreadable') {
    return [{ kind: 'unreadable', reason: str(read.reason) ?? 'unreadable' }];
  }
  if (read.freshness !== 'fresh') return [];
  const snap = read.snapshot;
  if (snap === null || snap.enabled !== true) return [];

  const health = snap.health;
  const state = str(health?.state);
  if (state === 'runtime-down') {
    return [{
      kind: 'runtime-down',
      state,
      consecutiveRuntimeFailures: num(health?.consecutiveRuntimeFailures),
      backoffMs: num(health?.backoffMs),
      lastRuntimeFailureAt: str(health?.lastRuntimeFailureAt),
      reasons: strList(health?.reasons, 3),
    }];
  }

  // Outcome rate over the bounded recent tail. Only turns that reached a
  // model terminal state count as dispatched; cancelled/skipped are
  // lifecycle and unknown outcomes are ignored rather than guessed.
  const recent = Array.isArray(snap.recent) ? snap.recent : [];
  let dispatched = 0;
  let adverse = 0;
  let proposed = 0;
  let noProposal = 0;
  let failed = 0;
  let timedOut = 0;
  let cancelled = 0;
  let skipped = 0;
  for (const entry of recent) {
    const outcome = str(entry?.outcome);
    if (outcome === 'proposed') { dispatched++; proposed++; }
    else if (outcome === 'no-proposal') { dispatched++; noProposal++; }
    else if (outcome === 'failed') { dispatched++; adverse++; failed++; }
    else if (outcome === 'timeout') { dispatched++; adverse++; timedOut++; }
    else if (outcome === 'cancelled') { cancelled++; }
    else if (outcome === 'skipped') { skipped++; }
  }
  if (dispatched >= LOCAL_FLEET_MIN_DISPATCHED_TURNS && adverse * 2 >= dispatched) {
    return [{
      kind: 'adverse-outcomes',
      observed: recent.length,
      dispatched,
      adverse,
      proposed,
      noProposal,
      failed,
      timedOut,
      cancelled,
      skipped,
    }];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/local-fleet/snapshot.json under the OS home: one LocalFleetSnapshotV1 document rewritten every daemon tick while daemon.localFleet.enabled is on — schemaVersion/authority \'none\', observedAt, pid/instanceId, enabled, the serving runtime\'s capacity verdict (runtime.state up/down/unknown, slots, detail), slots {total,busy,idle,utilizationPct}, inFlight agents (state queued|running — a queued agent is waiting on the sandbox/fence, not occupying a slot), the claimable queue {depth,next}, the bounded `recent` tail of finished turns (at most the monitor\'s recentLimit, 20 by default / 200 cap), health {state healthy|degraded|runtime-down, consecutiveRuntimeFailures, lastRuntimeFailureAt/SuccessAt, backoffMs, timeouts, reasons} and totals {started,completed,proposed,failed,timedOut}. LocalFleetMonitor.publish → writeLocalFleetSnapshot (src/core/daemon/local-fleet.ts) writes it atomically at mode 0600 under a 0700 directory; readLocalFleetSnapshot is the only sanctioned reader and returns freshness fresh|stale|missing|unreadable (stale past LOCAL_FLEET_SNAPSHOT_STALE_MS = 90s). The web cockpit (src/core/verse/control-api.ts → LocalRuntimePanel) renders it; nothing in the improvement loop reads it, and the local fleet writes no jobs.jsonl rows — its per-turn outcomes live only here.';

const NO_CHANGE = 'If the snapshot has rolled forward — the runtime recovered and health returned to \'healthy\', the fleet was disabled (publish() then writes nothing and the file goes missing/stale, which this fold deliberately does not fire on), the unreadable file was repaired or removed, or the adverse rate fell back under the emit bar — the newest read holds none of the firing signals, report no-change and name the evidence.';

function unreadablePrompt(cell: Extract<LocalFleetCell, { kind: 'unreadable' }>): string {
  return [
    'Phantom\'s local fleet observation snapshot fails its shape contract, so every cockpit surface reading it renders blind — the self-improvement work this backlog exists for.',
    '',
    `readLocalFleetSnapshot returned freshness 'unreadable' for ~/.ashlr/local-fleet/snapshot.json: ${cell.reason}. The file exists (or the read failed for a reason other than ENOENT) but will not parse as JSON or fails LocalFleetSnapshotV1's validSnapshot check — a torn write, an off-contract writer, or post-hoc corruption.`,
    '',
    EVIDENCE,
    '',
    'The snapshot is observational only — it gates no dispatch — so the fleet itself keeps running; what broke is the durable record the cockpit\'s LocalRuntimePanel and control API render, and the evidence this fold (and any operator asking "is the local fleet working") reads. The writer publishes atomically through writePrivateFileAtomically, so corruption points at something outside the sanctioned path: find what wrote or truncated the file (a foreign process, a disk-level fault, a restore that clobbered ~/.ashlr/local-fleet), confirm the directory is still owner-owned 0700 and the file owner-owned 0600, and let the next tick\'s publish rewrite a clean document. If the fleet was deliberately torn down and the file is meant to stay gone — report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

function runtimeDownPrompt(cell: Extract<LocalFleetCell, { kind: 'runtime-down' }>): string {
  const failures = cell.consecutiveRuntimeFailures === null ? 'an unreported count of' : String(cell.consecutiveRuntimeFailures);
  const backoff = cell.backoffMs === null ? 'an unreported backoff' : `${Math.round(cell.backoffMs / 1000)}s backoff`;
  const lastFail = cell.lastRuntimeFailureAt === null ? 'no recorded failure time' : `last failure ${cell.lastRuntimeFailureAt}`;
  const reasons = cell.reasons.length === 0
    ? 'no reason strings recorded'
    : `recorded reasons: ${cell.reasons.map((r) => scrubSecrets(r).slice(0, 160)).join(' | ')}`;
  return [
    `Phantom's local fleet monitor reports health.state 'runtime-down' — ${failures} consecutive runtime failures with ${backoff} — the self-improvement work this backlog exists for.`,
    '',
    `The monitor keeps two failure streaks: probe failures (the serving runtime unreachable or mute about its slots, cleared by a good probe) and dispatch failures (a turn reached the runtime and failed or hit the hang watchdog, cleared only by a completed turn). 'runtime-down' means their sum reached RUNTIME_DOWN_THRESHOLD (2), so the tick parks local dispatch into an exponential backoff while every other lane keeps working — local capacity is silently gone. ${lastFail}; ${reasons}.`,
    '',
    EVIDENCE,
    '',
    'Find why the serving runtime cannot serve: check the runtime\'s own health (the snapshot\'s runtime.state/runtime.detail name the endpoint and last error — a llama-server that is down, wedged on a long completion, or refusing requests), whether the model it serves is loaded and within its context/vram budget, and whether the dispatch failures are turns the runtime accepts then stalls on (the hang watchdog\'s timeouts). The monitor\'s backoff is working as designed — do not "fix" it by resetting the streak; restore the runtime or the dispatch path so a real success clears it. If the runtime was deliberately stopped and local dispatch is meant to stay parked — report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

function adverseOutcomesPrompt(cell: Extract<LocalFleetCell, { kind: 'adverse-outcomes' }>): string {
  const ratePct = Math.round((cell.adverse / cell.dispatched) * 100);
  return [
    `Phantom's local fleet recent-completion tail shows ${cell.adverse} of ${cell.dispatched} dispatched turns ending failed or timed out (${ratePct}%) — the self-improvement work this backlog exists for.`,
    '',
    `Over the snapshot's bounded \`recent\` window (${cell.observed} recorded completion(s)): ${cell.proposed} proposed, ${cell.noProposal} no-proposal, ${cell.failed} failed, ${cell.timedOut} timed out — ${cell.dispatched} turns that reached a model terminal state, of which ${cell.adverse} were adverse. ${cell.cancelled} cancelled and ${cell.skipped} skipped never reached the model and are lifecycle, not counted. health.state never reached 'runtime-down' — the failures are intermittent enough that no two landed consecutively, so the consecutive-failure streak stayed under the park threshold while roughly half of dispatched turns still went bad.`,
    '',
    EVIDENCE,
    '',
    'A runtime that fails or hangs on about half its turns while never tripping the consecutive-failure park is the expensive middle case: it keeps accepting dispatches, burns the hang-watchdog timeout on each stall, and reports healthy between failures. Find the intermittent cause — a model that degenerates on certain prompts, a context window that overflows on long items, a runtime memory/vram ceiling hit under concurrent slots, or turns that exceed taskTimeoutMs and detach — using the per-turn detail and durationMs in the same `recent` tail. If the window is dominated by one already-fixed cause (a bad model pull, a since-corrected timeout) and the newest read shows the rate back under the bar — report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function toItem(cell: LocalFleetCell, repo: string): CloudBacklogItem {
  if (cell.kind === 'unreadable') {
    return {
      id: 'localfleet-snapshot-unreadable',
      title: 'Local fleet snapshot is unreadable'.slice(0, MAX_TITLE_CHARS),
      prompt: unreadablePrompt(cell),
      area: 'local-fleet',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    };
  }
  if (cell.kind === 'runtime-down') {
    const failures = cell.consecutiveRuntimeFailures;
    const suffix = failures === null ? '' : ` (${failures} consecutive failures)`;
    return {
      id: `localfleet-runtime-down-${sha('localfleet:runtime-down')}`,
      title: `Local fleet runtime is down${suffix}`.slice(0, MAX_TITLE_CHARS),
      prompt: runtimeDownPrompt(cell),
      area: 'local-fleet',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    };
  }
  return {
    id: `localfleet-adverse-outcomes-${sha('localfleet:adverse-outcomes')}`,
    title: `Local fleet ${cell.adverse}/${cell.dispatched} recent turns failed or timed out`.slice(0, MAX_TITLE_CHARS),
    prompt: adverseOutcomesPrompt(cell),
    area: 'local-fleet',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the local fleet snapshot's degraded states. Total:
 * another repository, a failed read or any internal error yields no
 * items rather than throwing into discovery.
 */
export async function localFleetBacklogItems(opts: LocalFleetItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const read = opts.readSnapshot !== undefined
      ? opts.readSnapshot()
      : readLocalFleetSnapshot();
    const cells = foldLocalFleetCells(read);
    const limit = Math.max(1, Math.min(opts.limit ?? LOCAL_FLEET_BACKLOG_MAX_ITEMS, LOCAL_FLEET_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => toItem(cell, repo));
  } catch {
    return [];
  }
}
