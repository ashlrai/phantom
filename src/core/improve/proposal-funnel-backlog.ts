/**
 * Proposal-funnel verdict → self-improvement backlog items.
 *
 * `phm fleet status` folds the dispatch-production ledger's bounded
 * 24-hour tail through buildProposalFunnelObservability
 * (src/core/fleet/proposal-funnel-observability.ts) into its
 * `proposalFunnel` partition: canonical attempt accounting over
 * readDispatchProductionEventsDetailed — lifecycle bookkeeping rows
 * excluded, cancelled attempts dropped, duplicate signatures collapsed,
 * invalid and conflicting attempt identities counted — reduced to
 * per-class rates (proposal-created, capture errors, policy
 * suppressions, gate blocks, empty diffs, other failures) plus a
 * single recorded verdict: `state` ('observational' or 'withheld'),
 * `withheldReason`, `primaryBlocker` and `diagnosticHint`. The funnel
 * exists to answer "why do dispatched attempts not produce proposals" —
 * and its own diagnostic vocabulary names the repair surface
 * ('repair-proposal-capture', 'inspect-verification-gates',
 * 'reslice-empty-attempts', 'review-proposal-policy',
 * 'inspect-other-failures', 'repair-telemetry-source',
 * 'increase-or-narrow-sample-window', 'repair-attempt-identity',
 * 'inspect-attempt-identity-conflicts').
 *
 * Until now that verdict reached exactly one surface: the
 * `phm fleet status` report, a point-in-time diagnostic nobody folds
 * into backlog work. Two recorded states of the funnel were invisible
 * to `phm improve discover`:
 *
 *  - A WITHHELD funnel. The builder fails closed: a degraded or
 *    missing source read, more events than the display bound, any
 *    invalid attempt identity, any conflicting attempt identity, or
 *    too few canonical attempts withholds every metric — so the
 *    fleet's "what is blocking proposals" question has no recorded
 *    answer while dispatch-production-backlog keeps folding the same
 *    ledger's raw adverse rows (it marks truncated tails as lower
 *    bounds but never reports that the canonical funnel itself went
 *    blind), and learned-routing-backlog watches a different store.
 *    A funnel blind on identity conflicts means writers are minting
 *    disagreeing signatures for one attempt id or dropping the
 *    envelope fields the canonical fold requires; a funnel blind on
 *    sample-limit means dispatch volume outgrew the 1,200-event
 *    bound; a degraded source means the bounded read could not cover
 *    the window at all — invalid rows dropped silently (degraded with
 *    empty stopReasons is exactly that case) or an I/O fault.
 *
 *  - An OBSERVATIONAL funnel whose dominant blocker class recurs.
 *    When canonical attempts do form, primaryBlocker names the single
 *    largest non-success class across the whole install — every
 *    dispatched repository, deduplicated to one attempt per identity,
 *    lifecycle and cancelled rows excluded — a cut the sibling
 *    per-(repo, outcome, backend) cells in dispatch-production-backlog
 *    and the repair-handoff journal do not frame: they count raw
 *    adverse rows per repository, this verdict is the fleet-wide
 *    aggregate dominance signature over canonical attempts.
 *
 * proposalFunnelBacklogItems runs the same pure fold on a separate
 * discovery read, using the default status window and sample cap but a
 * larger reader cap. This makes sample-limit overflow observable without
 * implying the status snapshot returned that count. The `phm improve discover`
 * command and scheduler's autoDiscover queue it like the sibling trajectory and
 * dispatch-production feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readDispatchProductionEventsDetailed performs the
 *    same bounded no-follow tail read every sibling applies
 *    (inspectionOnly — no receipt lock, no storage mutation), and
 *    buildProposalFunnelObservability is the pure fold `phm fleet
 *    status` runs. Nothing is written and no network is touched; a
 *    missing ledger is the writer's normal fresh-install state and
 *    yields the funnel's 'source-missing' withheld verdict — quiet,
 *    never an item.
 *  - Recorded verdicts only. Cells key on the funnel's own
 *    withheldReason and primaryBlocker — never on re-derived guesses.
 *    'source-missing' and 'insufficient-sample' are the clean quiet
 *    states (fresh install, idle window) and never emit; every other
 *    withheld reason emits once with its recorded counters, and the
 *    observational cell emits only at the recurring bars below.
 *  - Recurring means recorded. The observational cell requires at
 *    least PROPOSAL_FUNNEL_DOMINANT_MIN_ATTEMPTS canonical attempts in
 *    the window, a dominant-class count of at least
 *    PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT and a dominant-class rate of at
 *    least PROPOSAL_FUNNEL_DOMINANT_MIN_RATE — plurality alone is not
 *    dominance, and a scattered failure mix stays with the sibling
 *    per-outcome feeds that own it.
 *  - Fleet machinery only. The funnel describes this install's
 *    dispatch ledger — every repository it dispatched — so items emit
 *    only for the fleet's own repository (ashlrai/phantom or its bare
 *    phantom shorthand).
 *  - Aggregate evidence only. The funnel publishes closed vocabularies
 *    and counts; no itemId, attemptId, repo path, title, prompt or
 *    reason text ever reaches a prompt — the read result's counters
 *    are quoted only as recorded numbers.
 *  - Dedup is downstream. The item id hashes only the cell identity
 *    (the withheld reason or the dominant blocker class — never the
 *    counts or timestamps), so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted tallies do
 *    not spawn twin items, and a funnel that recovers simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, the window and sample bounds are named,
 *    the brief names the projection, the ledger, the builder and the
 *    report command, and the sibling feeds that own per-outcome
 *    recurrence — with the usual no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readDispatchProductionEventsDetailed,
  type DispatchProductionEventsReadResult,
} from '../fleet/dispatch-production-ledger.js';
import {
  buildProposalFunnelObservability,
  type ProposalFunnelBlocker,
  type ProposalFunnelMetrics,
  type ProposalFunnelObservability,
  type ProposalFunnelRate,
} from '../fleet/proposal-funnel-observability.js';

type FunnelRateField = {
  [K in keyof ProposalFunnelMetrics]: ProposalFunnelMetrics[K] extends ProposalFunnelRate ? K : never;
}[keyof ProposalFunnelMetrics];

/** Evidence window: the same 24 hours `phm fleet status` folds for its proposalFunnel partition. */
export const PROPOSAL_FUNNEL_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Display bound `phm fleet status` passes as eventLimit. */
export const PROPOSAL_FUNNEL_EVENT_LIMIT = 1_200;
/**
 * Ledger read bound. The reader's own hard maximum is 2,000 events —
 * deliberately above eventLimit so the funnel's sample-limit-exceeded
 * verdict stays reachable: with equal bounds the check can never fire
 * and a fleet that outgrows the display window reads as an ordinary
 * observation of its newest slice.
 */
export const PROPOSAL_FUNNEL_READ_LIMIT = 2_000;
/** Items one call may emit; the funnel produces at most one verdict per read. */
export const PROPOSAL_FUNNEL_MAX_ITEMS = 4;
const PROPOSAL_FUNNEL_ITEM_HARD_MAX = 25;
/** Canonical attempts needed before a dominant blocker class can emit — recurring volume, not one bad hour. */
export const PROPOSAL_FUNNEL_DOMINANT_MIN_ATTEMPTS = 12;
/** Dominant-class count and rate bars: absolute recurrence plus a majority signature. */
export const PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT = 8;
export const PROPOSAL_FUNNEL_DOMINANT_MIN_RATE = 0.5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ProposalFunnelItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Evidence window in ms (default PROPOSAL_FUNNEL_WINDOW_MS — the fleet-status window). */
  windowMs?: number;
  /** Funnel display bound (default PROPOSAL_FUNNEL_EVENT_LIMIT — the bound `phm fleet status` passes). */
  eventLimit?: number;
  /** Ledger read bound (default PROPOSAL_FUNNEL_READ_LIMIT). */
  readLimit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Most items one call emits (default PROPOSAL_FUNNEL_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Injected bounded read (tests); defaults to the real
   * dispatch-production tail read. The funnel fold always runs on the
   * returned result, so tests exercise the same composition `phm fleet
   * status` performs.
   */
  read?: () => DispatchProductionEventsReadResult;
}

interface Cell {
  key: string;
  title: string;
  prompt: string;
}

const NO_CHANGE = 'If the window has rolled forward or the verdict no longer reproduces — the funnel observes again, the identities canonicalize, or the dominant class scatters — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is a separate bounded discovery read, not the `proposalFunnel` snapshot from `phm fleet status --json`. Both surfaces use buildProposalFunnelObservability (src/core/fleet/proposal-funnel-observability.ts) to fold a bounded tail of <ashlr home>/dispatch-production/YYYY-MM-DD.jsonl — readDispatchProductionEventsDetailed in src/core/fleet/dispatch-production-ledger/, the same stream recordDispatchProduction/recordRepairHandoffs append in src/core/daemon/loop.ts — into canonical attempt accounting (canonicalDispatchProductionAttempts) and per-class proposal-blocker rates with a single withheld/observational verdict, primaryBlocker and diagnosticHint.';

function readCounters(read: DispatchProductionEventsReadResult): string {
  return [
    `sourceState ${read.sourceState}`,
    `complete ${read.complete}`,
    `stopReasons [${read.stopReasons.join(', ') || 'none'}]`,
    `filesRead ${read.filesRead} (dated ${read.datedFilesRead}, loose ${read.looseFilesRead})`,
    `rowsScanned ${read.rowsScanned}`,
    `invalidRows ${read.invalidRows}`,
    `unreadableFiles ${read.unreadableFiles}`,
    `bytesRead ${read.bytesRead}`,
  ].join(', ');
}

function sampleCounters(obs: ProposalFunnelObservability): string {
  const s = obs.sample;
  return [
    `observedEvents ${s.observedEvents}`,
    `includedAttempts ${s.includedAttempts}`,
    `excludedLifecycleEvents ${s.excludedLifecycleEvents}`,
    `cancelledEvents ${s.cancelledEvents}`,
    `preEnvelopeEvents ${s.preEnvelopeEvents}`,
    `duplicateEvents ${s.duplicateEvents}`,
    `invalidAttemptIdentities ${s.invalidAttemptIdentities}`,
    `conflictingAttemptIdentities ${s.conflictingAttemptIdentities}`,
  ].join(', ');
}

function degradedCell(obs: ProposalFunnelObservability, read: DispatchProductionEventsReadResult, windowHours: number): Cell {
  const reasons = obs.source.stopReasons.length > 0 ? obs.source.stopReasons.join(', ') : 'none recorded';
  return {
    key: 'withheld:source-degraded',
    title: `Proposal funnel withheld: dispatch-production read degraded (${reasons})`,
    prompt: [
      `Phantom's proposal funnel is withheld because the bounded dispatch-production read could not completely cover the ${windowHours}-hour window — sourceState ${obs.source.sourceState}, complete ${obs.source.complete}, stopReasons [${reasons}] — so canonical attempt accounting, every per-class blocker rate and the fleet's "what is blocking proposals" diagnosis have no recorded answer even though dispatches keep running.`,
      '',
      `${EVIDENCE} The read tallies: ${readCounters(read)}. The funnel's sample block records ${sampleCounters(obs)}.`,
      '',
      'Find out why the read degraded: empty stopReasons with complete false means rows were dropped as invalid (json-invalid, schema-invalid, envelope-mismatch, timestamp-invalid, normalization-failed or row-too-large in the read\'s invalidReasonCounts) — check whether a writer started emitting rows the event contract rejects; io-error or unreadableFiles means a partition or the receipt directory failed to read — check the dispatch-production directory and its repair-treatment-outcomes subtrees under the Ashlr home for permission, corruption or a mutating writer; byte-limit, row-limit, file-limit or event-limit stopReasons mean fleet volume outgrew the read bounds — the funnel is structurally blind at current dispatch rates and the bounds in the status/funnel call sites (or the ledger retention) need attention. Note the sibling dispatch-production-backlog feed folds the same ledger\'s raw adverse rows and marks truncated tails as lower bounds — it never reports that the canonical funnel itself went blind, which is this item. Fix the capture or the bounds in this repository\'s src/. ' + NO_CHANGE,
    ].join('\n'),
  };
}

function sampleLimitCell(obs: ProposalFunnelObservability, read: DispatchProductionEventsReadResult, windowHours: number): Cell {
  const s = obs.sample;
  // The builder compares input.events.length against eventLimit, but its
  // sample block records observedEvents as the SAMPLED length — capped at
  // the bound — the read count is a lower bound when coverage was incomplete.
  const observed = read.events.length;
  const observedCount = `${read.complete && read.sourceState === 'healthy' ? '' : 'at least '}${observed}`;
  return {
    key: 'withheld:sample-limit-exceeded',
    title: `Proposal funnel withheld: ${observed} dispatch events exceed the ${s.eventLimit}-event bound`,
    prompt: [
      `Phantom's proposal funnel is withheld in discovery because its bounded dispatch-production read returned ${observedCount} events from the requested ${windowHours}-hour window — more than the funnel's ${s.eventLimit}-event sample bound — so the builder refuses to report metrics over a slice it cannot fully account for and the fleet's "what is blocking proposals" diagnosis goes dark exactly when dispatch volume is highest.`,
      '',
      `${EVIDENCE} The separate discovery read returned ${observedCount} events; status reads under its own 1,200-event cap and may instead report source degradation. The discovery funnel's sample block records ${sampleCounters(obs)} (its observedEvents is the sampled slice, capped at the bound); requestedWindowHours ${s.requestedWindowHours}, eventLimit ${s.eventLimit}.`,
      '',
      'Find out whether the volume is legitimate fleet throughput or a writer looping: compare the window\'s event count against the fleet\'s dispatch cadence (jobs ledger, daemon ticks) — sustained overflow means the funnel\'s eventLimit in the fleet-status call site (src/core/fleet/status.ts) and this feed\'s PROPOSAL_FUNNEL_EVENT_LIMIT are too small for current dispatch rates, or the ledger needs tighter retention; a spike means one runaway producer and the fix is upstream of the funnel. The sibling dispatch-production-backlog feed keeps folding raw adverse rows regardless — this item is specifically that the canonical funnel verdict itself is unreachable. Fix the bound or the producer in this repository\'s src/. ' + NO_CHANGE,
    ].join('\n'),
  };
}

function identityCell(obs: ProposalFunnelObservability, kind: 'unavailable' | 'conflict', windowHours: number): Cell {
  const count = kind === 'unavailable'
    ? obs.sample.invalidAttemptIdentities
    : obs.sample.conflictingAttemptIdentities;
  const what = kind === 'unavailable'
    ? `${count} dispatch event(s) failed canonical attempt identity`
    : `${count} attempt identit${count === 1 ? 'y carries' : 'ies carry'} conflicting semantic signatures`;
  return {
    key: `withheld:attempt-identity-${kind}`,
    title: `Proposal funnel withheld: ${what} in ${windowHours}h`,
    prompt: [
      kind === 'unavailable'
        ? `Phantom's proposal funnel is withheld because ${count} of the ${obs.sample.observedEvents} dispatch-production events in the ${windowHours}-hour window could not form a canonical attempt identity — the envelope semantics disagree after sanitization, sanitization rejected the row, or the attempt/run/trajectory/proposal identity chain failed validation — so the funnel fails closed rather than guess which attempts are real, and canonical attempt accounting, every per-class blocker rate and the fleet's "what is blocking proposals" diagnosis have no recorded answer.`
        : `Phantom's proposal funnel is withheld because ${count} attempt identit${count === 1 ? 'y was seen' : 'ies were seen'} carrying conflicting semantic signatures in the ${windowHours}-hour window — the same attempt id recorded with disagreeing event content, the torn-write or id-reuse signature canonicalDispatchProductionAttempts refuses to pick a winner for — so the funnel fails closed rather than double-count or silently drop an attempt, and canonical attempt accounting, every per-class blocker rate and the fleet's "what is blocking proposals" diagnosis have no recorded answer.`,
      '',
      `${EVIDENCE} The funnel's sample block records ${sampleCounters(obs)}; requestedWindowHours ${obs.sample.requestedWindowHours}.`,
      '',
      kind === 'unavailable'
        ? 'Find out why events stopped forming canonical identities: check the writers (recordDispatchProduction and the run-outcome path in src/core/daemon/loop.ts, src/core/fleet/dispatch-production-ledger/events.ts) for a schema or envelope change that drops attemptId/runId/trajectoryId agreement, a new outcome or basis the sanitizer rejects, or rows written by an older build the current contract no longer accepts; pre-envelope legacy rows are counted separately and never withhold the funnel, so this is current-write drift, not history. Fix the writer or the reader contract in this repository\'s src/. ' + NO_CHANGE
        : 'Find out why one attempt id carries disagreeing signatures: check for double writers appending the same attempt (daemon loop plus a repair or recut path), an id allocator that reused an attemptId, or a sanitizer that now derives different fields on re-read; the funnel needs one canonical signature per identity to count attempts honestly. Fix the writer or the dedup contract in this repository\'s src/. ' + NO_CHANGE,
    ].join('\n'),
  };
}

function withheldFallbackCell(obs: ProposalFunnelObservability, windowHours: number): Cell {
  const reason = typeof obs.withheldReason === 'string' ? obs.withheldReason : 'unrecorded';
  return {
    key: `withheld:${reason}`,
    title: `Proposal funnel withheld: ${reason} in ${windowHours}h`,
    prompt: [
      `Phantom's proposal funnel is withheld with recorded reason '${reason}' (primaryBlocker ${obs.primaryBlocker}, diagnosticHint ${obs.diagnosticHint}) over the ${windowHours}-hour window — the builder fails closed whenever it cannot account for the canonical attempt population, so the fleet's "what is blocking proposals" diagnosis has no recorded answer.`,
      '',
      `${EVIDENCE} The funnel's sample block records ${sampleCounters(obs)}; requestedWindowHours ${obs.sample.requestedWindowHours}.`,
      '',
      'Find out which recorded condition produced this withheld verdict — check the builder\'s withheld-reason ladder in src/core/fleet/proposal-funnel-observability.ts against the sample counters — and whether it is a real capture failure or a bound the fleet outgrew. Fix the cause in this repository\'s src/. ' + NO_CHANGE,
    ].join('\n'),
  };
}

const BLOCKER_CLASS: Partial<Record<ProposalFunnelBlocker, {
  metric: FunnelRateField;
  outcome: string;
  hint: string;
  framing: string;
}>> = {
  'capture-errors': {
    metric: 'captureErrors',
    outcome: 'proposal-capture-error',
    hint: 'repair-proposal-capture',
    framing: 'the proposal-capture path keeps erroring after runs finish — proposals that should have been captured never reach the proposal store',
  },
  'gate-blocking': {
    metric: 'gateBlocked',
    outcome: 'gate-blocked',
    hint: 'inspect-verification-gates',
    framing: 'verification gates keep blocking proposals — runs finish but their diffs never become proposals',
  },
  'empty-attempts': {
    metric: 'emptyAttempts',
    outcome: 'empty-diff',
    hint: 'reslice-empty-attempts',
    framing: 'attempts keep finishing with empty diffs — dispatched work produces no change to propose',
  },
  'policy-suppression': {
    metric: 'policySuppressions',
    outcome: 'proposal-disabled',
    hint: 'review-proposal-policy',
    framing: 'policy keeps disabling proposal creation — deliberate suppression that may be broader than intended',
  },
  'other-failures': {
    metric: 'otherAttempts',
    outcome: 'other recorded outcomes (engine-failed, sandbox-failed, unknown)',
    hint: 'inspect-other-failures',
    framing: 'attempts keep ending in outcomes outside the named blocker classes — engine or sandbox failures the funnel cannot attribute further',
  },
};

const BLOCKER_LABEL: Record<string, string> = {
  'capture-errors': 'proposal-capture errors',
  'gate-blocking': 'gate blocks',
  'empty-attempts': 'empty diffs',
  'policy-suppression': 'policy suppressions',
  'other-failures': 'other failures',
};

function blockerCell(obs: ProposalFunnelObservability, windowHours: number): Cell | null {
  if (obs.state !== 'observational' || !obs.metrics) return null;
  const spec = BLOCKER_CLASS[obs.primaryBlocker];
  if (!spec) return null;
  const metrics = obs.metrics;
  const cellRate = metrics[spec.metric];
  if (
    metrics.attempts < PROPOSAL_FUNNEL_DOMINANT_MIN_ATTEMPTS ||
    cellRate.count < PROPOSAL_FUNNEL_DOMINANT_MIN_COUNT ||
    cellRate.rate < PROPOSAL_FUNNEL_DOMINANT_MIN_RATE
  ) return null;
  const label = BLOCKER_LABEL[obs.primaryBlocker] ?? obs.primaryBlocker;
  return {
    key: `blocker:${obs.primaryBlocker}`,
    title: `Proposal funnel dominant blocker: ${label} on ${cellRate.count} of ${metrics.attempts} attempts`,
    prompt: [
      `Phantom's proposal funnel found ${spec.framing} as the dominant blocker across the whole install — ${cellRate.count} of ${metrics.attempts} canonical dispatch attempts in the ${windowHours}-hour window ended '${spec.outcome}' (${Math.round(cellRate.rate * 100)}% of attempts, diagnosticHint ${obs.diagnosticHint}) — so dispatched work keeps failing to become proposals at a rate no single repository's slice explains.`,
      '',
      `${EVIDENCE} The funnel's sample block records ${sampleCounters(obs)}; the metrics block tallies reportedProposalCreatedOutcomes ${metrics.reportedProposalCreatedOutcomes.count}/${metrics.attempts}, observedProposalReferences ${metrics.observedProposalReferences.count}, captureErrors ${metrics.captureErrors.count}, policySuppressions ${metrics.policySuppressions.count}, gateBlocked ${metrics.gateBlocked.count}, emptyAttempts ${metrics.emptyAttempts.count}, otherAttempts ${metrics.otherAttempts.count}.`,
      '',
      `Find out why '${spec.outcome}' dominates canonical attempts fleet-wide: this is the aggregate dominance signature over deduplicated attempts — the sibling dispatch-production-backlog feed owns per-(repo, outcome, backend) raw-row recurrence and repair-handoff-backlog owns repair-child minting, so first check whether those feeds already name the same failure class before treating this as new evidence; then trace the class itself — ${spec.hint} is the funnel's own recorded diagnostic hint — through the dispatch, gate, capture or policy paths in this repository's src/. ` + NO_CHANGE,
    ].join('\n'),
  };
}

function cellItem(cell: Cell, repo: string): CloudBacklogItem {
  const id = `proposal-funnel-${createHash('sha256').update(`proposal-funnel:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: cell.prompt,
    area: 'proposal-funnel',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function defaultRead(windowMs: number, nowMs: number, readLimit: number): DispatchProductionEventsReadResult {
  return readDispatchProductionEventsDetailed({
    sinceMs: nowMs - windowMs,
    asOfMs: nowMs,
    limit: readLimit,
    maxFiles: Math.max(1, Math.ceil(windowMs / DAY_MS) + 1),
    inspectionOnly: true,
  });
}

/**
 * Backlog items for the proposal funnel's recorded verdict: withheld
 * states (degraded source read, sample-limit overflow, invalid or
 * conflicting attempt identities, and any other recorded withheld
 * reason) and an observational dominant blocker class at the
 * recurring bars. Total: another repository, a missing ledger (the
 * funnel's clean 'source-missing' verdict) or an idle window
 * ('insufficient-sample') yields no items rather than throwing into
 * discovery.
 */
export async function proposalFunnelBacklogItems(opts: ProposalFunnelItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? PROPOSAL_FUNNEL_WINDOW_MS;
    const windowHours = windowMs / (60 * 60 * 1000);
    const read = (opts.read ?? (() => defaultRead(windowMs, nowMs, opts.readLimit ?? PROPOSAL_FUNNEL_READ_LIMIT)))();
    const obs = buildProposalFunnelObservability({
      events: read.events,
      sourceQuality: read,
      windowMs,
      eventLimit: opts.eventLimit ?? PROPOSAL_FUNNEL_EVENT_LIMIT,
    });

    const cells: Cell[] = [];
    if (obs.state === 'withheld') {
      switch (obs.withheldReason) {
        case 'source-missing':
        case 'insufficient-sample':
          break;
        case 'source-degraded':
          cells.push(degradedCell(obs, read, windowHours));
          break;
        case 'sample-limit-exceeded':
          cells.push(sampleLimitCell(obs, read, windowHours));
          break;
        case 'attempt-identity-unavailable':
        case 'attempt-identity-conflict':
          cells.push(identityCell(obs, obs.withheldReason === 'attempt-identity-unavailable' ? 'unavailable' : 'conflict', windowHours));
          break;
        default:
          cells.push(withheldFallbackCell(obs, windowHours));
          break;
      }
    } else {
      const blocker = blockerCell(obs, windowHours);
      if (blocker) cells.push(blocker);
    }

    const limit = Math.max(1, Math.min(opts.limit ?? PROPOSAL_FUNNEL_MAX_ITEMS, PROPOSAL_FUNNEL_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
