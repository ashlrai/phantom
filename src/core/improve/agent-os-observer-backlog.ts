/**
 * Agent OS observer attempt receipts → self-improvement backlog items.
 *
 * After every durable resident tick the daemon schedules the Agent OS
 * observer (scheduleAgentOsObserverAfterTick in src/core/daemon/loop.ts
 * → scheduleAgentOsObserverV1 in
 * src/core/daemon/agent-os-observer-scheduler.ts), which — only while
 * config.daemon.agentOsObserver.enabled is true with a usable
 * trustPolicy — spawns the agent-os-observer-child entry. The child
 * runs observeAgentOsSourceBundleV1 (src/core/vision/
 * agent-os-observer.ts): it reads the current source bundle, observes
 * it and appends the resulting snapshot envelope, then records the
 * attempt's start and terminal receipts through
 * beginAgentOsObserverAttemptV1 / completeAgentOsObserverAttemptV1
 * (src/core/vision/agent-os-observer-attempt-store.ts). Each receipt
 * is an HMAC-attested immutable record filed under
 * ~/.ashlr/agent-os-observer-attempts-v1/ (anchor ~/.ashlr, root
 * agent-os-observer-attempts-v1, bounded at
 * AGENT_OS_OBSERVER_ATTEMPT_MAX_RECORDS files / 64 MiB) with the
 * closed terminal-outcome vocabulary: completed, replayed,
 * source-incomplete, source-invalid, cancelled-before-commit,
 * deadline-before-commit, append-failed, ambiguous-after-commit.
 *
 * Until now the receipts' only readers were the machinery's own
 * gates — the scheduler's already-observed / retry-backoff /
 * retry-exhausted / capacity decisions and the child's recovery
 * path — a point-in-time view nobody folds into work, so an observer
 * that kept missing its deadline, kept receiving source bundles it
 * could not verify, kept failing snapshot appends, or whose attempt
 * store drifted into transition forks or filled its record bound
 * never became backlog items. This feed is the missing join, the
 * same shape the resolution-observer sibling applies to its durable
 * checkpoint and run summary.
 *
 * agentOsObserverBacklogItems carries the receipt read into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue the investigation like the sibling fleet-
 * evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The store is read once through the writer's own
 *    readAgentOsObserverAttemptReceiptsV1 — bounded no-follow record
 *    reads under the store lock, HMAC-verified against the existing
 *    provenance key (~/.ashlr/foundry/provenance.key, read-only; this
 *    fold never mints a key and never writes). Every failure mode the
 *    reader names — missing store, absent key, unsafe storage, codec
 *    or IO failure, file/byte limits, transition forks and gaps —
 *    arrives as a named sourceState/stopReasons, never a guess.
 *  - Missing is a clean never-ran state. sourceState 'missing' (no
 *    attempt store on this install — the feature never ran or was
 *    never enabled) yields no items, and 'degraded' with
 *    sourcePresent false — the read degraded before the store could
 *    be examined, e.g. the provenance key is absent so no receipt
 *    can be verified — is treated the same way: unverifiable is
 *    unknown, not damage. Only a degraded read over a PRESENT store
 *    (sourcePresent true) emits the store-damaged cell.
 *  - Rows count only under the writer's contract. Receipts are
 *    already schema- and attestation-verified by the reader; the
 *    fold re-checks the fields it consumes (parseable timestamps,
 *    the closed outcome vocabulary, phase/ordinal consistency) and
 *    contributes nothing it cannot place in time.
 *  - Recurring means sampled, spanning days — for outcomes. The
 *    observer is event-driven (the scheduler's already-observed gate
 *    skips ticks whose source bundle digest was already recorded, so
 *    attempts arrive with source changes, not on a fixed cadence),
 *    so an outcome cell emits at AGENT_OS_OBSERVER_RECURRING_ATTEMPTS
 *    in-window terminal receipts of the same outcome AND
 *    AGENT_OS_OBSERVER_MIN_DAYS distinct UTC days — the sibling
 *    feeds' two-day bar, adapted: three recorded failures of one
 *    kind spread across days is the claim, a same-afternoon burst
 *    is not. The newest terminal receipt gets the sibling's
 *    current-verdict treatment instead: when the LATEST recorded
 *    attempt inside the window ended in an adverse outcome within
 *    AGENT_OS_OBSERVER_FRESH_MS, that outcome emits on freshness
 *    alone — a rare-but-current failure is still the machinery's
 *    verdict, and the cell stops re-deriving the moment a later
 *    attempt completes or the window rolls past it.
 *  - Unresolved starts are evidence too. A 'started' receipt whose
 *    attemptId never gained a 'terminal' receipt and whose
 *    deadlineAt passed more than AGENT_OS_OBSERVER_ORPHAN_GRACE_MS
 *    ago is an attempt that died without recording an outcome —
 *    unknown stays unknown, and a cluster of them is the child or
 *    host dying mid-attempt. In-flight attempts (deadline still
 *    ahead) never count.
 *  - Fleet machinery, fleet repo. Every cell describes this
 *    install's observer pipeline and ~/.ashlr state, so items emit
 *    only for the fleet's own repository ('phantom'), the same gate
 *    the sibling fleet-evidence feeds apply.
 *  - Truncated reads stay honest. When the reader reports
 *    limitExceeded, !complete or nonzero invalidFiles, every count
 *    in the prompts is a recorded lower bound, never a total.
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (kind + outcome/stop-reason key — never counts or timestamps),
 *    so a refresh re-derives the same id and appendUserBacklogItems
 *    adds only what is new; a quiet window stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: outcomes,
 *    counts and timestamps are quoted only as recorded, detail text
 *    is scrubbed and capped, and the brief names the scheduler,
 *    child, observer, stores and readers with the usual no-change
 *    escape when the window no longer reproduces or the cause is
 *    owner-side (agentOsObserver disabled or misconfigured, a pinned
 *    ops revision, the KILL switch, host sleep).
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  readAgentOsObserverAttemptReceiptsV1,
  type AgentOsObserverAttemptReadResultV1,
  type AgentOsObserverTerminalOutcomeV1,
} from '../vision/agent-os-observer-attempt-store.js';

/** The fleet's own repository label: observer health is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Items one call may emit: store + capacity + unresolved + up to six adverse outcomes. */
export const AGENT_OS_OBSERVER_MAX_ITEMS = 12;
/**
 * Evidence window for outcome and orphan cells — the store retains up
 * to AGENT_OS_OBSERVER_ATTEMPT_MAX_RECORDS receipts, so a week gives
 * recurring patterns room without letting stale evidence linger (the
 * sibling feeds' 7-day convention).
 */
export const AGENT_OS_OBSERVER_WINDOW_HOURS = 168;
/**
 * In-window terminal receipts of one adverse outcome before it counts
 * as recurring — attempts are event-driven, so the bar is persistence
 * of the same failure kind, not volume.
 */
export const AGENT_OS_OBSERVER_RECURRING_ATTEMPTS = 3;
/**
 * Distinct UTC days those attempts must span: a bad source bundle or
 * a slow host can fail several attempts in one afternoon, so
 * recurrence across days is the claim — the sibling feeds' two-day
 * convention.
 */
export const AGENT_OS_OBSERVER_MIN_DAYS = 2;
/**
 * Freshness bound for the current-verdict cell: when the newest
 * in-window terminal receipt ended in an adverse outcome this recently,
 * that outcome emits without the recurrence bar — the sibling
 * run-failing feed's 24-hour convention (far past any plausible gap
 * between source-driven attempts, close enough to catch a dead
 * observer within a day).
 */
export const AGENT_OS_OBSERVER_FRESH_MS = 24 * 60 * 60 * 1_000;
/**
 * Grace past deadlineAt before a terminal-less start counts as
 * unresolved — the child's own deadline plus the parent's kill
 * confirm is seconds, so a start still open a minute later is an
 * attempt that died without recording, not one in flight.
 */
export const AGENT_OS_OBSERVER_ORPHAN_GRACE_MS = 60_000;
/** Unresolved past-deadline starts inside the window before the orphan cell emits. */
export const AGENT_OS_OBSERVER_RECURRING_ORPHANS = 3;
/** Same one-minute future-skew ceiling the sibling folds apply to recorded timestamps. */
const FUTURE_SKEW_MS = 60_000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded detail text is untrusted file content; flatten, scrub and cap before quoting. */
const MAX_FIELD_CHARS = 120;
/** Example timestamps quoted inside one prompt. */
const MAX_EXAMPLES = 5;

/**
 * The success half of the terminal-outcome vocabulary — a completed
 * observation or an idempotent replay of one. Everything else is an
 * attempt that ended without producing (or with ambiguous)
 * observation evidence.
 */
const SUCCESS_OUTCOMES: ReadonlySet<AgentOsObserverTerminalOutcomeV1> = new Set([
  'completed',
  'replayed',
]);

/** Per-outcome meaning quoted inside prompts — the writer's own vocabulary, never invented. */
const OUTCOME_MEANING: Readonly<Record<AgentOsObserverTerminalOutcomeV1, string>> = {
  completed: 'the observation committed and its snapshot envelope appended',
  replayed: 'an idempotent replay of an already-committed attempt',
  'source-incomplete': 'the source bundle read came back incomplete',
  'source-invalid': 'the source bundle failed verification',
  'cancelled-before-commit': 'the attempt was cancelled (KILL switch, shutdown or parent stop) before it could commit',
  'deadline-before-commit': 'the attempt hit its deadline before it could commit',
  'append-failed': 'the snapshot append failed without an ambiguous commit',
  'ambiguous-after-commit': 'the append outcome could not be confirmed after the commit point — the snapshot may or may not exist',
};

export interface AgentOsObserverItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Receipt-store reader override (default: the writer's own readAgentOsObserverAttemptReceiptsV1). */
  readAttempts?: () => AgentOsObserverAttemptReadResultV1;
  /** Evaluation instant for window math (default: Date.now()). */
  nowMs?: number;
  /** Evidence window in hours (default AGENT_OS_OBSERVER_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default AGENT_OS_OBSERVER_MAX_ITEMS). */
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

const inWindow = (atMs: number, cutoffMs: number, nowMs: number): boolean =>
  atMs >= cutoffMs && atMs <= nowMs + FUTURE_SKEW_MS;

// ---------------------------------------------------------------------------
// Cells — recorded health shapes only
// ---------------------------------------------------------------------------

export type AgentOsObserverKind =
  | 'store-degraded'
  | 'capacity-exhausted'
  | 'unresolved-starts'
  | 'outcome';

/** One emitted cell: a machinery-health shape recorded in the attempt store. */
export interface AgentOsObserverCell {
  kind: AgentOsObserverKind;
  /**
   * Stable cell key hashed into the item id: the sorted stop reasons
   * for store-degraded, the literal kind for capacity/unresolved, the
   * recorded outcome for outcome cells — never counts or timestamps,
   * so a refresh re-derives the same id while the condition persists.
   */
  key: string;
  /** Sanitized recorded detail (stop reasons, outcome meaning). */
  detail: string;
  /** Recorded attempt count inside the cell (1 for state cells). */
  count: number;
  /** Distinct UTC days the evidence falls on (1 for state cells). */
  days: number;
  /** Up to MAX_EXAMPLES sanitized recorded timestamps inside the cell. */
  examples: string[];
  /** Recorded span facts quoted in the prompt (oldest/newest evidence instants). */
  oldest: string | null;
  newest: string | null;
  /** True when the read was bounded — counts are a lower bound, never a total. */
  lowerBound: boolean;
}

interface OutcomeAcc {
  outcome: AgentOsObserverTerminalOutcomeV1;
  count: number;
  days: Set<string>;
  examples: string[];
  firstMs: number;
  lastMs: number;
}

/**
 * Pure: emit-worthy cells from one receipt-store read. State cells
 * fire on the read's own verdicts (a degraded read over a present
 * store, an exhausted record bound); outcome cells fold the in-window
 * terminal receipts by their recorded outcome; the orphan cell folds
 * in-window starts that never gained a terminal past their deadline.
 */
export function agentOsObserverCells(
  read: AgentOsObserverAttemptReadResultV1,
  nowMs: number,
  windowHours: number = AGENT_OS_OBSERVER_WINDOW_HOURS,
): AgentOsObserverCell[] {
  const cells: AgentOsObserverCell[] = [];
  const windowMs = Math.max(1, windowHours) * 60 * 60 * 1_000;
  const cutoffMs = nowMs - windowMs;
  const lowerBound = read.limitExceeded || !read.complete || read.invalidFiles > 0;

  // -- store-degraded: the store exists but its read came back degraded --
  // sourcePresent false means the read degraded before the store could
  // be examined (absent provenance key, unsafe anchor) — unverifiable
  // is unknown, not damage, and stays quiet like the missing state.
  if (read.sourceState === 'degraded' && read.sourcePresent) {
    const reasons = read.stopReasons.length > 0 ? read.stopReasons : ['degraded'];
    cells.push({
      kind: 'store-degraded',
      key: reasons.slice().sort().join('+'),
      detail: fieldText(`attempt store read degraded: ${reasons.join(', ')}`, MAX_FIELD_CHARS),
      count: 1,
      days: 1,
      examples: [],
      oldest: null,
      newest: null,
      lowerBound,
    });
  }

  // -- capacity-exhausted: the record bound is full, new attempts cannot record --
  if (read.capacityExhausted) {
    cells.push({
      kind: 'capacity-exhausted',
      key: 'capacity-exhausted',
      detail: fieldText(
        `attempt store reported capacityExhausted — beginAgentOsObserverAttemptV1 refuses new attempts until records rotate out of the ${read.records.length}-receipt read`,
        MAX_FIELD_CHARS,
      ),
      count: 1,
      days: 1,
      examples: [],
      oldest: null,
      newest: null,
      lowerBound,
    });
  }

  // -- terminal outcomes: fold in-window 'terminal' receipts by outcome --
  const byOutcome = new Map<AgentOsObserverTerminalOutcomeV1, OutcomeAcc>();
  let newestOverallMs: number | null = null;
  let newestOverallOutcome: AgentOsObserverTerminalOutcomeV1 | null = null;
  for (const receipt of read.records) {
    if (receipt.phase !== 'terminal' || receipt.transitionOrdinal !== 2) continue;
    const outcome = receipt.terminalOutcome;
    if (outcome === null) continue;
    const atMs = parseIsoMs(receipt.completedAt);
    if (atMs === null || !inWindow(atMs, cutoffMs, nowMs)) continue;
    // The freshness bar compares against the newest terminal overall —
    // a later success means the machinery's current verdict is healthy
    // and stale failures stay quiet unless they recur on their own.
    if (newestOverallMs === null || atMs > newestOverallMs) {
      newestOverallMs = atMs;
      newestOverallOutcome = outcome;
    }
    if (SUCCESS_OUTCOMES.has(outcome)) continue;
    let acc = byOutcome.get(outcome);
    if (acc === undefined) {
      acc = { outcome, count: 0, days: new Set(), examples: [], firstMs: atMs, lastMs: atMs };
      byOutcome.set(outcome, acc);
    }
    acc.count += 1;
    acc.days.add(new Date(atMs).toISOString().slice(0, 10));
    if (receipt.completedAt !== null && acc.examples.length < MAX_EXAMPLES) {
      acc.examples.push(receipt.completedAt);
    }
    acc.firstMs = Math.min(acc.firstMs, atMs);
    acc.lastMs = Math.max(acc.lastMs, atMs);
  }
  for (const acc of byOutcome.values()) {
    const recurring = acc.count >= AGENT_OS_OBSERVER_RECURRING_ATTEMPTS && acc.days.size >= AGENT_OS_OBSERVER_MIN_DAYS;
    const fresh = newestOverallOutcome === acc.outcome &&
      newestOverallMs !== null && nowMs - newestOverallMs <= AGENT_OS_OBSERVER_FRESH_MS;
    if (!recurring && !fresh) continue;
    cells.push({
      kind: 'outcome',
      key: acc.outcome,
      detail: fieldText(`${acc.count} recorded '${acc.outcome}' attempt(s) — ${OUTCOME_MEANING[acc.outcome]}`, MAX_FIELD_CHARS),
      count: acc.count,
      days: acc.days.size,
      examples: acc.examples.slice(0, MAX_EXAMPLES),
      oldest: new Date(acc.firstMs).toISOString(),
      newest: new Date(acc.lastMs).toISOString(),
      lowerBound,
    });
  }

  // -- unresolved-starts: 'started' receipts whose deadline passed with no terminal --
  const terminated = new Set<string>();
  for (const receipt of read.records) {
    if (receipt.phase === 'terminal' && receipt.transitionOrdinal === 2) terminated.add(receipt.attemptId);
  }
  const orphanAts: number[] = [];
  for (const receipt of read.records) {
    if (receipt.phase !== 'started' || receipt.transitionOrdinal !== 1) continue;
    if (terminated.has(receipt.attemptId)) continue;
    const deadlineMs = parseIsoMs(receipt.deadlineAt);
    if (deadlineMs === null || deadlineMs > nowMs - AGENT_OS_OBSERVER_ORPHAN_GRACE_MS) continue;
    const startedMs = parseIsoMs(receipt.startedAt);
    if (startedMs === null || !inWindow(startedMs, cutoffMs, nowMs)) continue;
    orphanAts.push(startedMs);
  }
  if (orphanAts.length >= AGENT_OS_OBSERVER_RECURRING_ORPHANS) {
    orphanAts.sort((a, b) => a - b);
    cells.push({
      kind: 'unresolved-starts',
      key: 'unresolved-starts',
      detail: fieldText(
        `${orphanAts.length} attempt(s) started inside the window never recorded a terminal outcome past their deadline — the child or host died mid-attempt`,
        MAX_FIELD_CHARS,
      ),
      count: orphanAts.length,
      days: new Set(orphanAts.map((ms) => new Date(ms).toISOString().slice(0, 10))).size,
      examples: orphanAts.slice(-MAX_EXAMPLES).map((ms) => new Date(ms).toISOString()),
      oldest: new Date(orphanAts[0]!).toISOString(),
      newest: new Date(orphanAts[orphanAts.length - 1]!).toISOString(),
      lowerBound,
    });
  }

  const rank = (c: AgentOsObserverCell): number =>
    c.kind === 'store-degraded' ? 0
      : c.kind === 'capacity-exhausted' ? 1
        : c.kind === 'unresolved-starts' ? 2
          : 3;
  return cells.sort((a, b) => rank(a) - rank(b) || b.count - a.count || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/agent-os-observer-attempts-v1/ — the Agent OS observer\'s HMAC-attested attempt receipts under the install home, written by beginAgentOsObserverAttemptV1 and completeAgentOsObserverAttemptV1 (src/core/vision/agent-os-observer-attempt-store.ts) and read back by readAgentOsObserverAttemptReceiptsV1. scheduleAgentOsObserverAfterTick (src/core/daemon/loop.ts) asks the scheduler (src/core/daemon/agent-os-observer-scheduler.ts) to spawn the agent-os-observer-child entry after every durable resident tick while config.daemon.agentOsObserver is enabled with a usable trustPolicy; the child runs observeAgentOsSourceBundleV1 (src/core/vision/agent-os-observer.ts), which reads the current source bundle, appends the observation\'s snapshot envelope and completes the attempt — or records one of the failure outcomes. Until this feed the receipts fed only the machinery\'s own gates: the scheduler\'s already-observed, source-retry-backoff, source-retry-exhausted and attempt-capacity decisions and the child\'s recovery path — a point-in-time view nobody folds into work.';

const NO_CHANGE = 'If the window has rolled forward, the newest recorded attempt succeeded (the failure was a transient — a deadline race, a shutdown cancel, a one-off bad source bundle), the store was repaired, rotated or removed, the observer is deliberately idle (daemon.agentOsObserver disabled or misconfigured, a pinned ops revision, the KILL switch, host sleep), or this checkout is not the fleet install the receipts describe — report no-change and name the evidence.';

function cellTitle(cell: AgentOsObserverCell): string {
  const base = cell.kind === 'store-degraded'
    ? 'Agent OS observer attempt store degraded — observation receipts may be going dark'
    : cell.kind === 'capacity-exhausted'
      ? 'Agent OS observer attempt store full — new observations cannot record'
      : cell.kind === 'unresolved-starts'
        ? `Agent OS observer attempts dying mid-flight — ${cell.count} never resolved`
        : `Agent OS observer keeps failing — '${cell.key}'`;
  return base.slice(0, MAX_TITLE_CHARS);
}

function cellId(cell: AgentOsObserverCell): string {
  return `fleet-agent-os-observer-${createHash('sha256').update(`agent-os-observer:${cell.kind}:${cell.key}`).digest('hex').slice(0, 16)}`;
}

function readSummary(read: AgentOsObserverAttemptReadResultV1): string {
  if (read.sourceState === 'missing') {
    return ' The attempt store is absent — the observer has never recorded a receipt on this install (a clean never-ran state, not damage by itself).';
  }
  const parts = [
    `sourceState ${read.sourceState}`,
    `sourcePresent ${read.sourcePresent}`,
    `complete ${read.complete}`,
    `${read.records.length} receipt(s) read`,
    read.stopReasons.length > 0 ? `stopReasons ${read.stopReasons.join(', ')}` : null,
    read.capacityExhausted ? 'capacityExhausted true' : null,
    read.limitExceeded ? 'limitExceeded true' : null,
    read.invalidFiles > 0 ? `invalidFiles ${read.invalidFiles}` : null,
  ].filter((p): p is string => p !== null);
  return ` Store read: ${parts.join('; ')}.`;
}

function cellPrompt(cell: AgentOsObserverCell, read: AgentOsObserverAttemptReadResultV1): string {
  const scope = cell.kind === 'store-degraded'
    ? `Phantom's Agent OS observer keeps its attempt receipts as HMAC-attested immutable records under ~/.ashlr/agent-os-observer-attempts-v1/, and the store's own bounded read came back degraded over a present store (${cell.detail}). A degraded read means receipts may be unverifiable or the transition chain forked — the scheduler's already-observed, retry-backoff and capacity decisions all read through this same store, so observation attempts can stop being scheduled or recorded while the daemon keeps ticking.`
    : cell.kind === 'capacity-exhausted'
      ? `Phantom's Agent OS observer attempt store reached its record bound (${cell.detail}). beginAgentOsObserverAttemptV1 refuses every new attempt as 'capacity-exhausted' until old receipts rotate out, so the observer silently stops recording observations — the scheduler's own capacity gate is the only thing that ever saw this.`
      : cell.kind === 'unresolved-starts'
        ? `Phantom's Agent OS observer started ${cell.count} attempt(s) inside the evidence window that never recorded a terminal outcome after their deadline passed (${cell.detail}). Every completed attempt writes a 'terminal' receipt through completeAgentOsObserverAttemptV1 — a start with no terminal means the child died before it could record (host crash, SIGKILL, store write failure), so those observations' outcomes are genuinely unknown.`
        : `Phantom's Agent OS observer keeps recording '${cell.key}' attempt outcomes inside the evidence window (${cell.detail}). The observer is event-driven — the scheduler skips ticks whose source bundle was already observed — so a recurring adverse outcome is the machinery's verdict on the source-bundle → observe → snapshot-append pipeline, not a fixed-cadence flake.`;
  const countText = cell.kind === 'outcome' || cell.kind === 'unresolved-starts'
    ? ` Recorded ${cell.count} attempt(s) across ${cell.days} UTC day(s).`
    : '';
  const bound = cell.lowerBound ? ' The read hit its bounds, so every count here is a recorded lower bound, never a total.' : '';
  const examples = cell.examples.length === 0 ? '' : ` Recorded evidence: ${cell.examples.join(', ')}.`;
  const span = cell.oldest !== null && cell.newest !== null && cell.oldest !== cell.newest
    ? ` Recorded span ${cell.oldest} to ${cell.newest}.`
    : cell.newest !== null ? ` Latest recorded evidence ${cell.newest}.` : '';
  return [
    `Phantom's Agent OS observer may be going dark — the per-tick machinery that turns source-bundle changes into attested observation snapshots is this install's own, and its attempt receipts record that it is damaged, saturated, dying mid-attempt or failing the same way repeatedly.`,
    '',
    `${scope}${countText}${bound}${examples}${span}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns it before changing anything: check whether the daemon is ticking and whether scheduleAgentOsObserverAfterTick is reaching scheduleAgentOsObserverV1 (a disabled or trustPolicy-less daemon.agentOsObserver config, a pinned ops revision, the KILL switch or host sleep is owner-side — name it rather than working around it), whether the agent-os-observer-child entry runs inside its deadline and mutation fence, whether the source bundle store and snapshot store under ~/.ashlr read healthy (the scheduler's own source-missing, source-degraded, snapshot-store-degraded and source-retry dispositions name the same faults one level up), whether ~/.ashlr/agent-os-observer-attempts-v1/ has unsafe permissions, foreign files or a forked transition chain, and whether the provenance key at ~/.ashlr/foundry/provenance.key still verifies the receipts. ${NO_CHANGE}${readSummary(read)}`,
  ].join('\n');
}

/**
 * Backlog items for the Agent OS observer's recorded attempt health.
 * Total: missing or unverifiable state is a clean never-ran source,
 * reader failures yield no items rather than partial evidence, and
 * the whole pass is wrapped so nothing throws into discovery.
 */
export async function agentOsObserverBacklogItems(
  opts: AgentOsObserverItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.nowMs ?? Date.now();
    const read = (opts.readAttempts ?? readAgentOsObserverAttemptReceiptsV1)();
    const cells = agentOsObserverCells(read, nowMs, opts.windowHours ?? AGENT_OS_OBSERVER_WINDOW_HOURS);
    const bounded = Math.max(1, Math.min(opts.limit ?? AGENT_OS_OBSERVER_MAX_ITEMS, AGENT_OS_OBSERVER_MAX_ITEMS));
    return cells.slice(0, bounded).map((cell) => ({
      id: cellId(cell),
      title: cellTitle(cell),
      prompt: cellPrompt(cell, read),
      area: 'agent-os-observer',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
