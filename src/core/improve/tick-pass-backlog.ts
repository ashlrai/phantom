/**
 * Daemon tick pass outcomes → self-improvement backlog items.
 *
 * Every resident daemon tick ends in recordTick
 * (src/core/daemon/loop.ts), which appends one DaemonTick to the
 * `ticks` history daemon.json keeps (capped at 100). Two feeds already
 * fold parts of that history: tick-health-backlog.ts consumes
 * ticks[].ts/reason/phases (the phase ledger and whole-tick failure
 * reasons) and producer-maintenance-backlog.ts consumes
 * ticks[].producerMaintenance.* (the repair-queue and learning-sweep
 * tallies). A third slice of each record — the pass summaries the tick
 * itself computes — had no reader at all:
 *
 *   - `autoMerge`: autoMergeTickSummary's bounded tally of the
 *     auto-merge maintenance pass (runAutoMergeMaintenancePass →
 *     runAutoMergePass in src/core/fleet/automerge-pass.ts). The pass
 *     runs on every tick that reaches maintenance — including ticks
 *     whose direction held dispatch — and records attempted, judged,
 *     judgeCapped, verifyBeforeJudgePerPass/Ran/Capped,
 *     judgeEstimatedSpendUsd, merged, handoffs, autoArchived,
 *     ttlRejected and invalidRejected, plus `skippedChecks`: a bounded
 *     per-check tally of AutoMergePassResult.skipped — WHICH gate,
 *     readiness or verification check held each proposal. The scalar
 *     counters alone cannot see those skips: every one of them
 *     `continue`s before attempted++ or any judge counter, so a pass
 *     whose whole pending queue was held used to record an all-zero
 *     summary the writer then omitted entirely — a fail-closed check
 *     firing every pass looked identical to an empty queue. The
 *     summary is omitted entirely when every counter AND every skip
 *     tally is zero, so an absent field is a clean or unrun pass,
 *     never evidence.
 *   - `remoteHandoff`: remoteHandoffTickSummary's tally of
 *     reconcileRemoteHandoffs (src/core/inbox/remote-handoff.ts) —
 *     checked/merged/closed/open/unknown per tick plus `recovered`
 *     (proven no-PR recoveries) and `sourceQuality`, the proposal
 *     store read's own verdict. `unknown` counts handoffs whose
 *     remote state could not be determined: a failed gh read, missing
 *     branch/head evidence, or lapsed outward authority.
 *     `sourceQuality` is recorded only when the reconcile refused or
 *     short-circuited on an incomplete/degraded inbox read — every
 *     counter stays 0 on those ticks, so without it a degraded read
 *     was indistinguishable from an empty queue. Omitted when nothing
 *     was checked and no degraded read was recorded.
 *   - `directionMode`/`directionReason`: the M308 resource strategy's
 *     verdict for the tick (buildDaemonStrategyPlan →
 *     resourceStrategyToDaemonPlan in
 *     src/core/autonomy/resource-strategy.ts). 'pause', 'verify-only'
 *     and 'local-only' are the dispatch-restricted modes — allowDispatch
 *     false for the first two, local-backend-only for the third —
 *     while 'backlog-build' is ordinary production and
 *     'auto-merge-ready' is the designed merge-evidence advisory, so
 *     neither is adverse on its own.
 *
 * Until now the only readers were point-in-time surfaces: `phm daemon
 * status` prints the LAST tick's summaries and src/core/web/control.ts
 * renders the recent-tick list — current-state renders, never a trend
 * and never work. Six degraded states never became backlog items:
 *
 *  - Judge-cap saturation. judgeCapped > 0 means proposals were skipped
 *    because the pass's inline judge budget (judgePerPass) ran out —
 *    the merge lane is producing verdicts slower than the queue feeds
 *    it. verifyBeforeJudgeCapped > 0 is the same shape one stage
 *    earlier: the verification-before-judge budget
 *    (verifyBeforeJudgePerPass) kept proposals from reaching the
 *    judge at all.
 *  - Recurring gate rejections. ttlRejected > 0 means proposals were
 *    rejected for outliving proposalTtlDays; invalidRejected > 0 means
 *    ephemeral temp-worktree regression-goal proposals were rejected.
 *    Either recurring means the proposal pipeline is minting work the
 *    merge gates keep discarding — or discarding work faster than it
 *    is produced.
 *  - Blind handoff reconciliation. remoteHandoff.unknown > 0 means the
 *    tick could not determine remote state for handoffs it checked —
 *    recurring unknown means gh reads or the handoff records are
 *    systematically failing and merged/closed outcomes are being
 *    missed.
 *  - Degraded inbox reads on the handoff path.
 *    remoteHandoff.sourceQuality recorded means reconcileRemoteHandoffs
 *    refused to reconcile because listProposalsDetailed could not
 *    authoritatively read the proposal store — and because the read
 *    failed before any handoff was enumerated, every counter stayed 0.
 *    Recurring degraded reads mean remote PR handoffs are accumulating
 *    unreconciled while the inbox read keeps failing (oversized or
 *    corrupt proposal files, an io-error, a read that hit its file or
 *    byte limits).
 *  - Recurring per-check merge-gate holds. autoMerge.skippedChecks
 *    tallies WHICH check each skipped proposal hit — the additive
 *    M193 checks (red-team, blast-radius, claim-integrity,
 *    spec-contract, merge-gate-contract), the outcome-standing /
 *    outcome-current holds, readiness-preflight, decision-source and
 *    the verify-before-judge/-merge variants. A check that keeps
 *    skipping means proposals are being held before they ever reach
 *    attempted/judged/merged: either the gate is correctly rejecting
 *    work the producer keeps minting, or the check itself is
 *    fail-closing on an infrastructure fault. Checks already owned by
 *    a scalar cell — the '*-cap' verify-budget skips and
 *    'ephemeral-regression-goal' invalid rejects — do not emit a
 *    second cell for the same evidence.
 *  - Persistent dispatch restriction. directionMode recurring in
 *    'pause' (hard stops: kill switch, guard blocks, budget exhausted,
 *    depleted resources, degraded sources — or the strategy planner
 *    itself timing out/failing, which degrades to pause), 'verify-only'
 *    (pending proposals needing verification, verification failures,
 *    ecosystem fail) or 'local-only' (cloud constrained while local
 *    capacity exists) means the fleet spent most of the window not
 *    producing at full capacity. The recorded directionReason names
 *    the strategy's own reasons; owner-intended holds (kill switch,
 *    budget cap) stay honest through the no-change escape.
 *
 * tickPassBacklogItems carries all of them into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue them
 * like the sibling daemon-state feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. daemon.json is read through readSource's bounded
 *    no-follow whole-file read (4 MiB — many times the realistic size
 *    of 100 metadata-only ticks); nothing is written and no network is
 *    touched. Only ticks[].ts, ticks[].autoMerge, ticks[].remoteHandoff
 *    and ticks[].directionMode/directionReason are consumed — spend,
 *    dispatch, backlog and phase fields never reach a prompt. A
 *    missing file (no daemon has run here) yields no items; an
 *    unreadable, oversized or unparseable file, or a `ticks` value that
 *    is not an array, yields no items — unknown stays unknown, never a
 *    guessed tally.
 *  - Recency-windowed and recurring. Only ticks whose `ts` parses
 *    inside TICK_PASS_WINDOW_MS of the clock count, and a cell emits
 *    only after TICK_PASS_RECURRING distinct in-window ticks recorded
 *    it — the fleet's RECURRING_FAILURES convention the sibling feeds
 *    apply, so one bad pass never queues a session. Ticks stamped
 *    dryRun:true — `phm daemon start --dry-run` simulations that
 *    persist with simulated pass summaries — are excluded before any
 *    tally: a manual plan check is not fleet cadence evidence.
 *  - Recorded evidence only. A counter emits a cell only when the
 *    writer actually recorded a positive value; absent summary objects
 *    and absent fields are unknown-or-clean, never zero-evidence. The
 *    autoMerge/remoteHandoff summaries are omitted by their writers
 *    when every counter (and, for autoMerge, every skip tally) is
 *    zero, so presence already means the pass did something — and a
 *    remoteHandoff summary carrying sourceQuality means the reconcile
 *    measured a degraded read, which is itself the evidence.
 *  - Fleet machinery only. The daemon, its passes and this state file
 *    are this install's own code, so items emit only when the backlog
 *    target's repository name is 'phantom', the same last-segment rule
 *    the sibling daemon-state feeds apply.
 *  - Dedup is downstream. The item id embeds a stable hash of the cell
 *    kind (never the counts or timestamps), so a refresh re-derives the
 *    same id and appendUserBacklogItems adds only what is new; a
 *    recovered pass simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counters are
 *    quoted only as recorded, direction reasons are scrubbed, flattened
 *    to one line and capped, and the brief names the writers, the
 *    consumers and the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/**
 * Items one call may emit; the cell space is the scalar kinds plus one
 * gate-skip cell per distinct check name plus three direction modes.
 */
export const TICK_PASS_MAX_ITEMS = 12;
const TICK_PASS_ITEM_HARD_MAX = 25;
/**
 * Ticks inside the retained window a cell needs before it counts as
 * recurring — the same absolute-evidence bar TICK_HEALTH_RECURRING and
 * the fleet's RECURRING_FAILURES convention apply.
 */
export const TICK_PASS_RECURRING = 3;
/** Evidence window: the daemon ticks far more often than this, so it covers the whole retained history of a live install. */
export const TICK_PASS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** daemon.json is metadata-only state; 4 MiB is many times the realistic size (100 ticks × bounded ledgers). */
const TICK_PASS_MAX_STATE_BYTES = 4 * 1024 * 1024;
/** The writer caps ticks at 100; the fold re-caps defensively. */
const TICK_PASS_MAX_TICKS = 200;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded reason strings quoted inside prompts, after a defensive re-scrub. */
const MAX_REASON_CHARS = 160;
const MAX_REASON_SAMPLES = 3;
/** Future-skew allowance on tick timestamps, same convention the sibling feeds apply. */
const TICK_PASS_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: daemon evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** State-file path named inside item prompts, relative to the ASHLR root. */
const DAEMON_STATE_RELATIVE = 'daemon.json';

/**
 * Direction modes that restrict or degrade dispatch — the resource
 * strategy's own verdicts. 'backlog-build' is ordinary production and
 * 'auto-merge-ready' is the designed merge-evidence advisory (dispatch
 * pauses deliberately while ready evidence awaits the merge gates), so
 * neither is adverse evidence.
 */
const RESTRICTED_DIRECTIONS: ReadonlySet<string> = new Set(['pause', 'verify-only', 'local-only']);

const DIRECTION_NOTES: Readonly<Record<string, string>> = {
  pause: 'the resource strategy returned \'pause\' — a hard stop (kill switch, guard-health blocks, exhausted daily budget, depleted resources, a degraded source, or the strategy planner itself timing out or failing, which degrades to pause)',
  'verify-only': 'the resource strategy returned \'verify-only\' — pending proposals needing verification, recorded verification failures, or a failing ecosystem check kept new dispatch off',
  'local-only': 'the resource strategy returned \'local-only\' — cloud/frontier capacity constrained or the daily budget near its cap while local capacity stayed open, so dispatch ran local-backend-only',
};

/**
 * Skip checks whose evidence a scalar cell already owns: the '*-cap'
 * variants are exactly the verifyBeforeJudgeCapped events (the writer
 * bumps the counter and records the skip together) and
 * 'ephemeral-regression-goal' is exactly the invalidRejected event.
 * Emitting a gate-skip cell for them would queue a second backlog item
 * describing the same recorded skip.
 */
function gateSkipOwnedElsewhere(check: string): boolean {
  return check.endsWith('-cap') || check === 'ephemeral-regression-goal';
}

/** Recorded check names are code-controlled; still bounded at the fold like every other recorded string. */
const MAX_SKIP_CHECK_CHARS = 64;

/**
 * What each recorded skip check means, keyed by the exact check string
 * runAutoMergePass writes into AutoMergePassResult.skipped. Unknown
 * names (a newer pass check this feed has not learned) fall back to the
 * generic note — the cell still emits, honestly unnamed.
 */
const GATE_SKIP_NOTES: Readonly<Record<string, string>> = {
  'outcome-standing': 'outcome proposals are held — the legacy automatic merge path is held for outcome work items pending current standing host progression',
  'outcome-current': 'the outcome a proposal belongs to is paused, retired or unavailable, so the proposal stays pending unmerged',
  'readiness-preflight': 'the static readiness preflight keeps failing — immutable, pure, no-I/O merge prerequisites the proposal does not satisfy',
  'verify-before-judge': 'verification-mode verification keeps failing or a known-failed verification result is being re-read — proposals never reach the judge',
  'verify-before-merge': 'evidence-mode verification keeps failing or a known-failed verification result is being re-read — proposals never reach the merge gates',
  'verify-before-judge-persistence': 'the verification-before-judge result could not be persisted, so the pass aborts the proposal — a store or authority fault, not a verdict on the work',
  'verify-before-judge-authority': 'verification authority was revoked mid-pass — the proposal cannot be verified authoritatively this pass',
  'verify-before-judge-contract': 'the verification transaction breached its contract — the pass treats the result as untrustworthy and stops',
  'verify-before-merge-persistence': 'the verification-before-merge result could not be persisted, so the pass aborts the proposal — a store or authority fault, not a verdict on the work',
  'verify-before-merge-authority': 'verification authority was revoked mid-pass — the proposal cannot be verified authoritatively this pass',
  'verify-before-merge-contract': 'the verification transaction breached its contract — the pass treats the result as untrustworthy and stops',
  'decision-source': 'the decisions ledger source is degraded or incomplete — the pass refuses judge-cache reads and merge progression rather than trust partial evidence',
  'red-team': 'the additive red-team check keeps rejecting or fail-closing on these proposals',
  'blast-radius': 'the additive blast-radius check keeps rejecting or fail-closing on these proposals',
  'claim-integrity': 'the additive claim-integrity check keeps rejecting or fail-closing on these proposals',
  'spec-contract': 'the additive spec-contract check keeps rejecting, fail-closing, or cannot load the named spec',
  'merge-gate-contract': 'the merge-gate contract keeps being breached — the pass refuses to merge on untrustworthy gate evidence',
  other: 'several less-frequent check names were folded into this overflow bucket by the tick writer — each is still a per-check merge-path hold',
};

function gateSkipNote(check: string): string {
  return GATE_SKIP_NOTES[check]
    ?? 'a merge-path gate or readiness check this feed has not classified yet — read runAutoMergePass in src/core/fleet/automerge-pass.ts for what the check name means';
}

export interface TickPassItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** ASHLR root override for the state file (default: ~/.ashlr, daemonStatePath()'s own resolution — ASHLR_HOME does not relocate daemon.json). */
  rootDir?: string;
  /** Most items one call emits (default TICK_PASS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the evidence window (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** ASHLR root the daemon state file lives under: explicit override, else ~/.ashlr — daemonStatePath()'s own resolution (ASHLR_HOME is NOT consulted for daemon.json). */
function ashlrRoot(rootDir: string | undefined): string {
  if (rootDir !== undefined && rootDir.trim() !== '') return rootDir;
  return join(homedir(), '.ashlr');
}

/** Ledger-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A recorded counter: a finite non-negative number; anything else is absent evidence. */
function counter(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// ---------------------------------------------------------------------------
// Tolerant fold of daemon.json's ticks[] pass summaries
// ---------------------------------------------------------------------------

export interface TickPassCell {
  kind: 'judge-capped' | 'verify-capped' | 'ttl-rejected' | 'invalid-rejected' | 'handoff-unknown' | 'handoff-degraded' | 'gate-skip' | 'direction';
  /** Cell discriminator inside a kind (the restricted direction mode, or the recorded skip check name for gate-skip). */
  mode?: string;
  /** In-window ticks that recorded this cell's evidence. */
  ticks: number;
  /** Summed recorded counter across those ticks (cell-specific meaning; 1 per degraded read or direction tick). */
  total: number;
  /** Last recorded per-pass cap (judge/verify cells); null when never recorded. */
  context: number | null;
  /** Summed recorded context across hit ticks (handoff checked count); null when never recorded. */
  contextTotal: number | null;
  /** Up to MAX_REASON_SAMPLES scrubbed samples — direction reasons, skip reasons or degraded-read stop reasons, first-seen order. */
  reasons: string[];
  /** ISO timestamps bounding the cell's in-window observations. */
  firstSeen: string;
  lastSeen: string;
}

export interface TickPassFold {
  /** In-window ticks the fold consumed. */
  ticks: number;
  /** Ticks dropped for a missing/unparseable/out-of-window timestamp. */
  skippedTicks: number;
  /** In-window ticks excluded as dry-run simulations (the writer stamps dryRun on them). */
  dryRunTicks: number;
  /** Ticks carrying a parseable autoMerge summary (the writer omits it when every counter is zero). */
  autoMergeObserved: number;
  /** Ticks carrying a parseable remoteHandoff summary. */
  handoffObserved: number;
  /** Ticks carrying a restricted directionMode. */
  directionObserved: number;
  cells: TickPassCell[];
}

interface CellKey { kind: TickPassCell['kind']; mode?: string }

function cellKeyOf(cell: TickPassCell): string {
  return `${cell.kind}${cell.mode ?? ''}`;
}

/**
 * Fold persisted daemon ticks into pass-outcome cells. Pure: `rows` is
 * the already-parsed `ticks` array (or any equivalent row list); rows
 * that cannot be placed inside [now-window, now+skew] are counted under
 * skippedTicks, never guessed into the window.
 */
export function foldTickPass(rows: readonly unknown[], now: Date = new Date(), windowMs: number = TICK_PASS_WINDOW_MS): TickPassFold {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + TICK_PASS_FUTURE_SKEW_MS;
  const fold: TickPassFold = {
    ticks: 0, skippedTicks: 0, dryRunTicks: 0, autoMergeObserved: 0, handoffObserved: 0, directionObserved: 0, cells: [],
  };
  const byKey = new Map<string, TickPassCell>();

  const bump = (key: CellKey, ts: string, total: number, context: number | null, contextIsSum: boolean, reason: string | null): void => {
    const mapKey = `${key.kind}${key.mode ?? ''}`;
    let cell = byKey.get(mapKey);
    if (cell === undefined) {
      cell = {
        kind: key.kind, ...(key.mode !== undefined ? { mode: key.mode } : {}),
        ticks: 0, total: 0, context: null, contextTotal: null, reasons: [], firstSeen: ts, lastSeen: ts,
      };
      byKey.set(mapKey, cell);
    }
    cell.ticks += 1;
    cell.total += total;
    cell.lastSeen = ts;
    if (context !== null) {
      if (contextIsSum) cell.contextTotal = (cell.contextTotal ?? 0) + context;
      else cell.context = context;
    }
    if (reason !== null && cell.reasons.length < MAX_REASON_SAMPLES && !cell.reasons.includes(reason)) {
      cell.reasons.push(reason);
    }
  };

  for (const raw of rows.slice(-TICK_PASS_MAX_TICKS)) {
    if (!isRecord(raw) || typeof raw['ts'] !== 'string') { fold.skippedTicks += 1; continue; }
    const tsMs = Date.parse(raw['ts']);
    if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > windowEndMs) { fold.skippedTicks += 1; continue; }
    // A --dry-run tick persists with dryRun:true and simulated pass
    // summaries; a manual plan check is not fleet cadence evidence.
    if (raw['dryRun'] === true) { fold.dryRunTicks += 1; continue; }
    const ts = raw['ts'];
    fold.ticks += 1;

    const autoMerge = raw['autoMerge'];
    if (isRecord(autoMerge)) {
      fold.autoMergeObserved += 1;
      const judgeCapped = counter(autoMerge['judgeCapped']);
      const verifyCapped = counter(autoMerge['verifyBeforeJudgeCapped']);
      const ttlRejected = counter(autoMerge['ttlRejected']);
      const invalidRejected = counter(autoMerge['invalidRejected']);
      if (judgeCapped !== null && judgeCapped > 0) {
        bump({ kind: 'judge-capped' }, ts, judgeCapped, counter(autoMerge['judgePerPass']), false, null);
      }
      if (verifyCapped !== null && verifyCapped > 0) {
        bump({ kind: 'verify-capped' }, ts, verifyCapped, counter(autoMerge['verifyBeforeJudgePerPass']), false, null);
      }
      if (ttlRejected !== null && ttlRejected > 0) {
        bump({ kind: 'ttl-rejected' }, ts, ttlRejected, null, false, null);
      }
      if (invalidRejected !== null && invalidRejected > 0) {
        bump({ kind: 'invalid-rejected' }, ts, invalidRejected, null, false, null);
      }
      // Per-check skip tally: WHICH gate/readiness/verification check
      // held each proposal. The scalar counters above cannot see these
      // skips — they all `continue` before attempted++ — so a check
      // fail-closing every pass was invisible until the writer started
      // recording skippedChecks. Checks a scalar cell already owns
      // ('*-cap' verify-budget skips, 'ephemeral-regression-goal') are
      // skipped here so one recorded skip never queues two items.
      const skippedChecks = autoMerge['skippedChecks'];
      if (Array.isArray(skippedChecks)) {
        for (const entry of skippedChecks) {
          if (!isRecord(entry)) continue;
          const checkRaw = entry['check'];
          const count = counter(entry['count']);
          if (typeof checkRaw !== 'string' || checkRaw.trim() === '' || count === null || count <= 0) continue;
          const check = fieldText(checkRaw.trim(), MAX_SKIP_CHECK_CHARS);
          if (check === '' || gateSkipOwnedElsewhere(check)) continue;
          const reasonRaw = entry['reason'];
          const reason = typeof reasonRaw === 'string' && reasonRaw !== ''
            ? fieldText(reasonRaw, MAX_REASON_CHARS)
            : null;
          bump({ kind: 'gate-skip', mode: check }, ts, count, null, false, reason === null || reason === '' ? null : reason);
        }
      }
    }

    const remoteHandoff = raw['remoteHandoff'];
    if (isRecord(remoteHandoff)) {
      fold.handoffObserved += 1;
      const unknown = counter(remoteHandoff['unknown']);
      if (unknown !== null && unknown > 0) {
        bump({ kind: 'handoff-unknown' }, ts, unknown, counter(remoteHandoff['checked']), true, null);
      }
      // A degraded/incomplete inbox read is itself the evidence: the
      // reconcile refused before enumerating any handoff, so every
      // counter above stayed 0 — this field is the only record the
      // pass ran at all. Fire only on degraded/incomplete verdicts;
      // a healthy or missing source is a clean read, not a cell.
      const sourceQuality = remoteHandoff['sourceQuality'];
      if (isRecord(sourceQuality)) {
        const sourceState = sourceQuality['sourceState'];
        const complete = sourceQuality['complete'];
        const degraded = sourceState === 'degraded' || complete === false;
        if (degraded) {
          const stopReasons = Array.isArray(sourceQuality['stopReasons'])
            ? (sourceQuality['stopReasons'] as unknown[])
                .filter((r): r is string => typeof r === 'string' && r !== '')
                .map((r) => fieldText(r, MAX_REASON_CHARS))
                .filter((r) => r !== '')
            : [];
          const joined = stopReasons.length > 0 ? fieldText(stopReasons.join(', '), MAX_REASON_CHARS) : '';
          bump({ kind: 'handoff-degraded' }, ts, 1, null, false, joined === '' ? null : joined);
        }
      }
    }

    const directionMode = raw['directionMode'];
    if (typeof directionMode === 'string' && RESTRICTED_DIRECTIONS.has(directionMode)) {
      fold.directionObserved += 1;
      const reason = typeof raw['directionReason'] === 'string' && raw['directionReason'] !== ''
        ? fieldText(raw['directionReason'], MAX_REASON_CHARS)
        : null;
      bump({ kind: 'direction', mode: directionMode }, ts, 1, null, false, reason === '' ? null : reason);
    }
  }

  fold.cells = [...byKey.values()]
    .sort((a, b) => b.ticks - a.ticks || cellKeyOf(a).localeCompare(cellKeyOf(b)));
  return fold;
}

// ---------------------------------------------------------------------------
// Backlog items
// ---------------------------------------------------------------------------

interface BacklogCandidate {
  item: CloudBacklogItem;
  /** Recorded tick count — the sort key, never part of the item. */
  ticks: number;
}

const REPRO = 'Reproduce the fold by reading daemon.json under ~/.ashlr directly, keeping ticks[] entries whose ts parses inside the window, then tallying the recorded fields: autoMerge.judgeCapped / verifyBeforeJudgeCapped / ttlRejected / invalidRejected positive counters, autoMerge.skippedChecks per-check {check, count} entries (skipping the *-cap and ephemeral-regression-goal names a scalar cell already owns), remoteHandoff.unknown positive counters with remoteHandoff.checked context, remoteHandoff.sourceQuality degraded/incomplete verdicts, and directionMode inside the restricted set {pause, verify-only, local-only} with directionReason samples. The writers are autoMergeTickSummary and remoteHandoffTickSummary in src/core/daemon/loop.ts (which drop all-zero summaries), runAutoMergePass in src/core/fleet/automerge-pass.ts (the budgets, gates and skipped[].check vocabulary the counters measure), reconcileRemoteHandoffs in src/core/inbox/remote-handoff.ts plus listProposalsDetailed in src/core/inbox/store.ts (what unknown and the degraded sourceQuality verdict mean), and recommendMode/resourceStrategyToDaemonPlan in src/core/autonomy/resource-strategy.ts (the direction modes and their reasons).';

const NO_CHANGE = 'If the window has rolled forward, the counters were a transient burst the fleet recovered from, the recorded reasons name an owner-intended hold (kill switch engaged, daily budget cap, a deliberate pause), the cause is owner-side or pinned ops machinery (credentials, billing, host resources, the installed schedules, the Security-reviewed files under contrib/mac and ~/.ashlr-runs/bin), or this checkout is not the fleet repository the state file describes — report no-change and name the evidence.';

function cellTitle(cell: TickPassCell): string {
  switch (cell.kind) {
    case 'judge-capped':
      return `Daemon auto-merge pass keeps hitting the judge-per-pass cap`.slice(0, MAX_TITLE_CHARS);
    case 'verify-capped':
      return `Daemon auto-merge pass keeps hitting the verify-before-judge cap`.slice(0, MAX_TITLE_CHARS);
    case 'ttl-rejected':
      return `Daemon auto-merge pass keeps TTL-rejecting proposals`.slice(0, MAX_TITLE_CHARS);
    case 'invalid-rejected':
      return `Daemon auto-merge pass keeps rejecting invalid proposals`.slice(0, MAX_TITLE_CHARS);
    case 'handoff-unknown':
      return `Daemon remote-handoff reconciliation keeps reading unknown`.slice(0, MAX_TITLE_CHARS);
    case 'handoff-degraded':
      return `Daemon remote-handoff reconciliation keeps reading a degraded inbox`.slice(0, MAX_TITLE_CHARS);
    case 'gate-skip':
      return `Daemon auto-merge pass keeps skipping proposals at '${cell.mode}'`.slice(0, MAX_TITLE_CHARS);
    case 'direction':
      return `Daemon resource strategy keeps directing '${cell.mode}'`.slice(0, MAX_TITLE_CHARS);
  }
}

function cellPrompt(cell: TickPassCell, fold: TickPassFold): string {
  const window = `${cell.firstSeen} → ${cell.lastSeen}`;
  const observed = fold.ticks;
  let body: string;
  switch (cell.kind) {
    case 'judge-capped':
      body = [
        `Phantom's daemon state recorded the auto-merge maintenance pass skipping proposals on the judge-per-pass cap in ${cell.ticks} of ${observed} in-window tick(s) — ${cell.total} proposal(s) capped out in total${cell.context !== null ? ` against a recorded per-pass budget of ${cell.context}` : ''}. Recurring judge-cap saturation means the merge lane judges slower than the proposal queue feeds it: pending proposals wait longer each pass and the backlog the fleet produces piles up ahead of the gates.`,
        '',
        `Window: ${window}. The autoMerge summary was recorded on ${fold.autoMergeObserved} in-window tick(s); an absent summary means a clean or unrun pass, never a zero tally.`,
      ].join('\n');
      break;
    case 'verify-capped':
      body = [
        `Phantom's daemon state recorded the auto-merge maintenance pass skipping proposals on the verify-before-judge-per-pass cap in ${cell.ticks} of ${observed} in-window tick(s) — ${cell.total} proposal(s) capped out in total${cell.context !== null ? ` against a recorded per-pass budget of ${cell.context}` : ''}. Recurring verify-cap saturation means proposals are not reaching the judge at all: verification-before-judge is the gate that spends a run proving a proposal before a judge call, and its per-pass budget keeps running out first.`,
        '',
        `Window: ${window}. The autoMerge summary was recorded on ${fold.autoMergeObserved} in-window tick(s); an absent summary means a clean or unrun pass, never a zero tally.`,
      ].join('\n');
      break;
    case 'ttl-rejected':
      body = [
        `Phantom's daemon state recorded the auto-merge maintenance pass TTL-rejecting ${cell.total} proposal(s) across ${cell.ticks} of ${observed} in-window tick(s) — proposals older than proposalTtlDays are rejected and never re-judged. Recurring TTL rejections mean the merge lane is slower than proposal production: work is minted, ages past its TTL waiting for a judge slot or gate turn, and is discarded unmerged — the fleet pays for proposals it never lands.`,
        '',
        `Window: ${window}. The autoMerge summary was recorded on ${fold.autoMergeObserved} in-window tick(s); an absent summary means a clean or unrun pass, never a zero tally.`,
      ].join('\n');
      break;
    case 'invalid-rejected':
      body = [
        `Phantom's daemon state recorded the auto-merge maintenance pass invalid-rejecting ${cell.total} proposal(s) across ${cell.ticks} of ${observed} in-window tick(s) — ephemeral Ashlr temp-worktree regression-goal proposals are reject-only and never merge. Recurring invalid rejections mean a producer keeps minting proposals the merge path is designed to discard: either the producing lane is emitting regression-goal work into the real proposal inbox, or the invalidRejected classification is catching proposals it should not.`,
        '',
        `Window: ${window}. The autoMerge summary was recorded on ${fold.autoMergeObserved} in-window tick(s); an absent summary means a clean or unrun pass, never a zero tally.`,
      ].join('\n');
      break;
    case 'handoff-unknown':
      body = [
        `Phantom's daemon state recorded remote-handoff reconciliation leaving ${cell.total} handoff(s) 'unknown' across ${cell.ticks} of ${observed} in-window tick(s)${cell.contextTotal !== null ? ` out of ${cell.contextTotal} checked across those ticks` : ''}. 'unknown' is the reconciliation's failure class: the remote state could not be determined — a failed gh read, missing branch or head evidence, or lapsed outward authority — so merged and closed handoffs are being missed and their inbox rows never reconcile.`,
        '',
        `Window: ${window}. The remoteHandoff summary was recorded on ${fold.handoffObserved} in-window tick(s); an absent summary means nothing was checked, never a zero tally.`,
      ].join('\n');
      break;
    case 'handoff-degraded': {
      const reasons = cell.reasons.length === 0
        ? 'none recorded'
        : cell.reasons.map((r) => `- ${r}`).join('\n');
      body = [
        `Phantom's daemon state recorded remote-handoff reconciliation refusing to run on a degraded or incomplete inbox read in ${cell.ticks} of ${observed} in-window tick(s). On each of those ticks every remoteHandoff counter stayed 0 — no handoff was checked, merged, closed or recovered — because reconcileRemoteHandoffs declines to reconcile when listProposalsDetailed cannot authoritatively read the proposal store. Remote PR handoffs are accumulating unreconciled while the inbox read keeps failing.`,
        '',
        `Window: ${window}. The remoteHandoff summary was recorded on ${fold.handoffObserved} in-window tick(s); a summary carrying sourceQuality is itself the degraded-read evidence.`,
        '',
        'Recorded read stop reasons (scrubbed, first-seen order):',
        reasons,
      ].join('\n');
      break;
    }
    case 'gate-skip': {
      const reasons = cell.reasons.length === 0
        ? 'none recorded'
        : cell.reasons.map((r) => `- ${r}`).join('\n');
      body = [
        `Phantom's daemon state recorded the auto-merge maintenance pass skipping ${cell.total} proposal(s) at the '${cell.mode}' check across ${cell.ticks} of ${observed} in-window tick(s). Every skip of this kind continues before attempted++ or any judge counter — the proposals never reached a verdict — so the scalar pass counters cannot see it; the per-check tally is the only record. ${gateSkipNote(cell.mode ?? '')}. Recurring holds at one check mean either the gate is correctly rejecting work the producer keeps minting, or the check itself is fail-closing on an infrastructure fault (a degraded ledger, an unverifiable spec, a check that throws).`,
        '',
        `Window: ${window}. The autoMerge summary was recorded on ${fold.autoMergeObserved} in-window tick(s); an absent summary means a clean or unrun pass, never a zero tally.`,
        '',
        'Recorded skip reasons (scrubbed, first-seen order):',
        reasons,
      ].join('\n');
      break;
    }
    case 'direction': {
      const reasons = cell.reasons.length === 0
        ? 'none recorded'
        : cell.reasons.map((r) => `- ${r}`).join('\n');
      body = [
        `Phantom's daemon state recorded the resource strategy directing '${cell.mode}' on ${cell.ticks} of ${observed} in-window tick(s) — ${DIRECTION_NOTES[cell.mode ?? ''] ?? 'a dispatch-restricted direction'}. ${cell.mode === 'pause' ? 'A pause tick runs no dispatch and no auto-merge maintenance; verify-only and local-only still run maintenance but produce degraded or no new cloud work.' : cell.mode === 'verify-only' ? 'A verify-only tick produces no new dispatch and runs auto-merge maintenance only when proposal authority is ready.' : 'A local-only tick dispatches but constrains routing to local backends — cloud/frontier capacity sits unused.'} The fleet spent most of the window not producing at full capacity.`,
        '',
        `Window: ${window}. Direction summaries were recorded on ${fold.directionObserved} in-window tick(s).`,
        '',
        'Recorded direction reasons (scrubbed, first-seen order):',
        reasons,
      ].join('\n');
      break;
    }
  }
  return [
    body,
    '',
    `The ledger is ${DAEMON_STATE_RELATIVE} under ~/.ashlr; ticks[] is capped at 100 entries. \`phm daemon status --json\` shows only the LAST tick's autoMerge/remoteHandoff/direction fields, so recurrence is invisible there. Ticks carrying dryRun:true are --dry-run simulations and are excluded before any tally${fold.dryRunTicks > 0 ? ` — ${fold.dryRunTicks} in-window simulation tick(s) were dropped` : ''}. ${REPRO} Find why the recorded pass keeps producing this verdict and fix the cause in this repository — a saturated judge or verify budget, a proposal producer minting work the gates discard, a merge-path check fail-closing on every pass, failing gh reads or a degraded inbox read on the handoff path, or a resource strategy that keeps restricting dispatch. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: TickPassCell, fold: TickPassFold, repo: string): BacklogCandidate {
  const idKey = cell.kind === 'direction'
    ? `direction:${cell.mode}`
    : cell.kind === 'gate-skip'
      ? `gate-skip:${cell.mode}`
      : cell.kind;
  const id = `tick-pass-${createHash('sha256').update(idKey).digest('hex').slice(0, 16)}`;
  return {
    item: {
      id,
      title: cellTitle(cell),
      prompt: cellPrompt(cell, fold),
      area: 'daemon-tick',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    },
    ticks: cell.ticks,
  };
}

/**
 * Backlog items for the daemon tick ledger's recurring pass outcomes —
 * auto-merge cap saturation, gate rejections and per-check merge-path
 * holds, blind or degraded handoff reconciliation and persistent
 * dispatch restriction — worst-recorded first. Total: any read or
 * fold failure yields no items rather than throwing into discovery.
 */
export async function tickPassBacklogItems(opts: TickPassItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const statePath = join(ashlrRoot(opts.rootDir), DAEMON_STATE_RELATIVE);
    const read = await readSource(statePath, TICK_PASS_MAX_STATE_BYTES, false);
    if (read.state !== 'healthy') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    const ticks = parsed['ticks'];
    if (!Array.isArray(ticks)) return [];
    const fold = foldTickPass(ticks, opts.now ?? new Date());

    const candidates: BacklogCandidate[] = [];
    for (const cell of fold.cells) {
      if (cell.ticks < TICK_PASS_RECURRING) continue;
      candidates.push(cellItem(cell, fold, repo));
    }
    candidates.sort((a, b) => b.ticks - a.ticks || a.item.id.localeCompare(b.item.id));
    const limit = Math.max(1, Math.min(opts.limit ?? TICK_PASS_MAX_ITEMS, TICK_PASS_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((c) => c.item);
  } catch {
    return [];
  }
}
