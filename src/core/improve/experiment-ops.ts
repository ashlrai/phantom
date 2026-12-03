/**
 * experiment-ops.ts — the operator surface for improve.experiment.v1.
 *
 * experiments.ts owns the state machine, the digest-chained journal and
 * the atomic active-policy pointer, but until this module nothing outside
 * its own test could reach them: no CLI verb, no daemon phase, no producer
 * — the governed middle the recursive-self-improvement strategy names
 * ("Proposed CLI only (not installed today)") stayed inert. This module is
 * the thin layer `phm improve experiment register|status|plan|advance|
 * activate` drives:
 *
 *   - status/plan are READ-ONLY projections over the same verified reads
 *     the writers use: an intact journal yields per-experiment state,
 *     exposure and outcome; a missing journal is an honest empty source,
 *     and a corrupt/oversized/unreadable one yields zero experiments —
 *     corrupt evidence prevents activation, it never authorizes it.
 *   - plan adds, per non-terminal experiment, the transition events the
 *     state machine still accepts and the evidence each still needs — a
 *     projection of planExperimentTransition's table, never a second
 *     scorer and never a guessed verdict.
 *   - register/advance/activate are the guarded writes. Every one is a
 *     dry run unless `apply` is set; applied writes go through
 *     registerExperiment / advanceExperiment / writeActivePolicy
 *     unchanged, so idempotent replay, digest-chain integrity and the
 *     candidate-author activation ban keep their experiments.ts semantics.
 *   - Stop/Pause is read, never asserted: `advance` forwards the shared
 *     unattended-hold gate as guards.stopped — freezing open-canary/expand
 *     like the machine intends — and `activate` refuses outright while
 *     held, because publishing the pointer is exposure-increasing like a
 *     canary grant. Containment, close, fail and every evidence-recording
 *     transition stay allowed under the hold, matching the machine.
 *
 * Paths default to experimentStateDir() ($ASHLR_HOME/improve or
 * ~/.ashlr/improve); callers may pin journalPath/pointerPath for tests or
 * alternate homes. `hold` is injectable for the same reason. Nothing here
 * dispatches, spends, or touches the network.
 */
import {
  ACTIVE_POLICY_SCHEMA,
  EXPERIMENT_ID_RE,
  activePolicyPath,
  advanceExperiment,
  authorizedCandidatePermille,
  createExperiment,
  experimentJournalPath,
  experimentRecordDigest,
  experimentStates,
  planExperimentTransition,
  readActivePolicy,
  readExperimentJournal,
  registerExperiment,
  writeActivePolicy,
  type ActivePolicyPointer,
  type ActivePolicyRead,
  type ExperimentCanaryOutcome,
  type ExperimentEvalReceipt,
  type ExperimentEvent,
  type ExperimentJournalRead,
  type ExperimentRecord,
  type ExperimentShadowObservation,
  type ExperimentState,
} from './experiments.js';
import { unattendedHoldGate } from './discovery-cadence-backlog.js';

// ---------------------------------------------------------------------------
// Shared read
// ---------------------------------------------------------------------------

export interface ExperimentOpsDeps {
  /** Journal override (default: experimentJournalPath()). */
  journalPath?: string;
  /** Pointer override (default: activePolicyPath()). */
  pointerPath?: string;
  /** Clock override forwarded to the writers' `now`. */
  now?: () => string;
  /** Unattended-hold reader; default is the shared kill-switch/pause gate. */
  hold?: () => Promise<boolean>;
}

interface OpsRead {
  journalPath: string;
  pointerPath: string;
  journal: ExperimentJournalRead;
  pointer: ActivePolicyRead;
  states: Map<string, ExperimentRecord>;
  hold: boolean;
}

async function readOps(deps: ExperimentOpsDeps = {}): Promise<OpsRead> {
  const journalPath = deps.journalPath ?? experimentJournalPath();
  const pointerPath = deps.pointerPath ?? activePolicyPath();
  const hold = deps.hold ? await deps.hold() : await unattendedHoldGate();
  const journal = readExperimentJournal(journalPath);
  // The pointer is always read WITH journal verification: a pointer that
  // cannot prove its experiment is expanded on an intact chain reads as
  // no policy, never as permission.
  const pointer = readActivePolicy(pointerPath, journalPath);
  return { journalPath, pointerPath, journal, pointer, states: experimentStates(journal), hold };
}

// ---------------------------------------------------------------------------
// Status + plan projections
// ---------------------------------------------------------------------------

export const EXPERIMENT_STATUS_SCHEMA = 'improve.experiment-status.v1';
export const EXPERIMENT_PLAN_SCHEMA = 'improve.experiment-plan.v1';

export interface ExperimentStatusEntry {
  id: string;
  kind: ExperimentRecord['kind'];
  state: ExperimentState;
  ownerScope: string;
  dataClass: string;
  /** Live candidate share the journal verifies right now (0 outside canary/expanded). */
  candidatePermille: number;
  evalBound: boolean;
  evalReportId: string | null;
  metric: ExperimentRecord['metric'];
  outcome: ExperimentRecord['outcome'];
  candidate: { headSha: string; policyDigest: string; author: string };
  base: { headSha: string; policyDigest: string };
  allocation: ExperimentRecord['allocation'];
}

export interface ExperimentStatusView {
  schema: typeof EXPERIMENT_STATUS_SCHEMA;
  journal: {
    state: ExperimentJournalRead['state'];
    path: string;
    /** Verified experiment count; 0 whenever the journal is not 'read'. */
    experiments: number;
    rows: number;
  };
  activePolicy: {
    state: ActivePolicyRead['state'];
    path: string;
    experimentId: string | null;
    activatedBy: string | null;
    activatedAt: string | null;
    /** True only when the pointer parsed AND verified against the journal. */
    verified: boolean;
  };
  /** Unattended hold (kill switch or comms pause) at read time. */
  hold: boolean;
  experiments: ExperimentStatusEntry[];
}

function statusEntry(record: ExperimentRecord): ExperimentStatusEntry {
  return {
    id: record.id,
    kind: record.kind,
    state: record.state,
    ownerScope: record.ownerScope,
    dataClass: record.dataClass,
    candidatePermille: authorizedCandidatePermille(record),
    evalBound: record.eval.reportId !== null,
    evalReportId: record.eval.reportId,
    metric: { ...record.metric },
    outcome: { ...record.outcome },
    candidate: { ...record.candidate },
    base: { ...record.base },
    allocation: { ...record.allocation },
  };
}

function journalSummary(read: OpsRead): ExperimentStatusView['journal'] {
  return {
    state: read.journal.state,
    path: read.journal.path,
    experiments: read.journal.state === 'read' ? read.states.size : 0,
    rows: read.journal.state === 'read' ? read.journal.rows.length : 0,
  };
}

function policySummary(read: OpsRead): ExperimentStatusView['activePolicy'] {
  const p = read.pointer.pointer;
  return {
    state: read.pointer.state,
    path: read.pointer.path,
    experimentId: p?.experimentId ?? null,
    activatedBy: p?.activatedBy ?? null,
    activatedAt: p?.activatedAt ?? null,
    verified: read.pointer.state === 'read',
  };
}

/** Read-only status projection: journal health, verified pointer, hold, per-experiment state. */
export async function experimentStatusView(deps: ExperimentOpsDeps = {}): Promise<ExperimentStatusView> {
  const read = await readOps(deps);
  return {
    schema: EXPERIMENT_STATUS_SCHEMA,
    journal: journalSummary(read),
    activePolicy: policySummary(read),
    hold: read.hold,
    experiments: [...read.states.values()].map(statusEntry),
  };
}

// ---------------------------------------------------------------------------
// Plan: the transitions each experiment can still take, and their evidence
// ---------------------------------------------------------------------------

export interface ExperimentNextStep {
  event: ExperimentEvent['type'];
  /** The evidence the caller must still supply for this event to plan. */
  needs: string;
}

/**
 * The state machine's outgoing events per state, with the evidence each
 * still needs — a static mirror of planExperimentTransition's guards,
 * kept honest by naming the requirement rather than predicting a verdict
 * (whether supplied evidence actually satisfies it is the transition's
 * call, never this table's).
 */
const reasonStep = (event: ExperimentEvent['type']): ExperimentNextStep => ({ event, needs: 'a bounded reason' });
const CONTAIN_CLOSE_FAIL = [reasonStep('contain'), reasonStep('close'), reasonStep('fail')] as const;

const NEXT_STEPS: Readonly<Record<ExperimentState, readonly ExperimentNextStep[]>> = {
  proposed: [
    { event: 'begin-evaluation', needs: 'datasetDigest, verifierDigest and reportId binding the eval.passk.v1 report' },
    reasonStep('fail'),
  ],
  evaluating: [
    { event: 'record-eval', needs: 'a receipt naming the bound reportId/digests and candidate headSha, a verifier other than the candidate author, verdict improved or noninferior' },
    reasonStep('fail-eval'),
    ...CONTAIN_CLOSE_FAIL,
  ],
  shadow: [
    { event: 'open-canary', needs: 'a completed shadow-window observation with zero guardrail breaches (frozen under Stop/Pause)' },
    ...CONTAIN_CLOSE_FAIL,
  ],
  canary: [
    { event: 'expand', needs: 'a completed canary outcome: windowComplete, zero breaches, completedPerArm at/above minCompletedPerArm on both arms, observedDelta meeting the declared bound (frozen under Stop/Pause)' },
    ...CONTAIN_CLOSE_FAIL,
  ],
  expanded: [...CONTAIN_CLOSE_FAIL],
  contained: [reasonStep('close'), reasonStep('fail')],
  closed: [],
  failed: [],
};

export interface ExperimentPlanEntry extends ExperimentStatusEntry {
  /** Events the state machine still accepts, with the evidence each needs. */
  next: ExperimentNextStep[];
  terminal: boolean;
}

export interface ExperimentPlanView {
  schema: typeof EXPERIMENT_PLAN_SCHEMA;
  journal: ExperimentStatusView['journal'];
  activePolicy: ExperimentStatusView['activePolicy'];
  hold: boolean;
  experiments: ExperimentPlanEntry[];
}

/** Read-only plan projection: status plus each experiment's remaining transition surface. */
export async function experimentPlanView(deps: ExperimentOpsDeps = {}): Promise<ExperimentPlanView> {
  const read = await readOps(deps);
  const terminal = new Set<ExperimentState>(['closed', 'failed']);
  return {
    schema: EXPERIMENT_PLAN_SCHEMA,
    journal: journalSummary(read),
    activePolicy: policySummary(read),
    hold: read.hold,
    experiments: [...read.states.values()].map((record) => ({
      ...statusEntry(record),
      next: [...(NEXT_STEPS[record.state] ?? [])],
      terminal: terminal.has(record.state),
    })),
  };
}

// ---------------------------------------------------------------------------
// Guarded writes (dry run unless apply)
// ---------------------------------------------------------------------------

export type ExperimentWriteOutcome =
  | { ok: true; applied: boolean; record?: ExperimentRecord; replayed?: boolean; pointer?: ActivePolicyPointer }
  | { ok: false; applied: false; reason: string };

/**
 * Register a proposed experiment record. Dry run validates through
 * createExperiment and reports the record that would be journaled; apply
 * appends the genesis row through registerExperiment unchanged.
 */
export function experimentRegister(raw: unknown, deps: ExperimentOpsDeps & { apply?: boolean } = {}): ExperimentWriteOutcome {
  const journalPath = deps.journalPath ?? experimentJournalPath();
  if (deps.apply !== true) {
    const created = createExperiment(raw);
    if (!created.ok) return { ok: false, applied: false, reason: created.reason };
    return { ok: true, applied: false, record: created.record };
  }
  const res = registerExperiment(journalPath, raw, deps.now ? { now: deps.now } : {});
  if (!res.ok) return { ok: false, applied: false, reason: res.reason };
  return { ok: true, applied: true, record: res.record };
}

/**
 * Apply one guarded transition (or plan it, when apply is unset). The
 * unattended hold is read once and forwarded as guards.stopped, so
 * open-canary/expand refuse 'stop-frozen' under Stop/Pause in both modes.
 */
export async function experimentAdvance(
  id: string,
  event: ExperimentEvent,
  deps: ExperimentOpsDeps & { apply?: boolean } = {},
): Promise<ExperimentWriteOutcome> {
  const read = await readOps(deps);
  const stopped = read.hold;
  if (deps.apply !== true) {
    if (read.journal.state !== 'read' && read.journal.state !== 'missing') {
      return { ok: false, applied: false, reason: `journal-${read.journal.state}` };
    }
    const record = read.states.get(id);
    if (!record) return { ok: false, applied: false, reason: 'unknown-experiment' };
    const plan = planExperimentTransition(record, event, { stopped });
    if (!plan.ok) return { ok: false, applied: false, reason: plan.reason };
    return { ok: true, applied: false, record: plan.record };
  }
  const res = advanceExperiment(read.journalPath, id, event, {
    ...(deps.now ? { now: deps.now } : {}),
    guards: { stopped },
  });
  if (!res.ok) return { ok: false, applied: false, reason: res.reason };
  return { ok: true, applied: true, record: res.record, replayed: res.replayed === true };
}

/**
 * Publish the active-policy pointer for an expanded experiment. Dry run
 * reports the pointer that would be written; apply refuses while the
 * unattended hold is active (activation is exposure-increasing) and then
 * delegates to writeActivePolicy, which re-verifies the expanded state,
 * the digest chain and the candidate-author ban.
 */
export async function experimentActivate(
  id: string,
  actor: string,
  deps: ExperimentOpsDeps & { apply?: boolean } = {},
): Promise<ExperimentWriteOutcome> {
  const read = await readOps(deps);
  if (read.hold) return { ok: false, applied: false, reason: 'unattended-hold' };
  if (!EXPERIMENT_ID_RE.test(actor)) return { ok: false, applied: false, reason: 'invalid-actor' };
  const record = read.states.get(id);
  if (!record) return { ok: false, applied: false, reason: 'unknown-experiment' };
  if (record.state !== 'expanded') return { ok: false, applied: false, reason: 'not-expanded' };
  if (actor === record.candidate.author) return { ok: false, applied: false, reason: 'candidate-self-activation' };
  if (deps.apply !== true) {
    return {
      ok: true,
      applied: false,
      pointer: {
        schema: ACTIVE_POLICY_SCHEMA,
        experimentId: id,
        digest: experimentRecordDigest(record),
        policyDigest: record.candidate.policyDigest,
        activatedAt: (deps.now ?? (() => new Date().toISOString()))(),
        activatedBy: actor,
      },
    };
  }
  const res = writeActivePolicy(read.pointerPath, read.journalPath, id, actor, deps.now ? { now: deps.now } : {});
  if (!res.ok) return { ok: false, applied: false, reason: res.reason ?? 'activation-failed' };
  return { ok: true, applied: true, pointer: res.pointer };
}

// ---------------------------------------------------------------------------
// Event construction from operator input
// ---------------------------------------------------------------------------

export interface ExperimentEventInput {
  datasetDigest?: string;
  verifierDigest?: string;
  reportId?: string;
  receipt?: unknown;
  reason?: string;
  observation?: unknown;
  outcome?: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Build a typed ExperimentEvent from operator-supplied fields. Presence
 * and object-shape are checked here; every value claim is re-validated by
 * planExperimentTransition/advanceExperiment — this function never
 * decides whether evidence suffices.
 */
export function buildExperimentEvent(
  type: string,
  input: ExperimentEventInput,
): { ok: true; event: ExperimentEvent } | { ok: false; reason: string } {
  switch (type) {
    case 'begin-evaluation': {
      if (typeof input.datasetDigest !== 'string' || input.datasetDigest === '') return { ok: false, reason: 'missing-dataset-digest' };
      if (typeof input.verifierDigest !== 'string' || input.verifierDigest === '') return { ok: false, reason: 'missing-verifier-digest' };
      if (typeof input.reportId !== 'string' || input.reportId === '') return { ok: false, reason: 'missing-report-id' };
      return { ok: true, event: { type, datasetDigest: input.datasetDigest, verifierDigest: input.verifierDigest, reportId: input.reportId } };
    }
    case 'record-eval': {
      if (!isRecord(input.receipt)) return { ok: false, reason: 'missing-receipt' };
      return { ok: true, event: { type, receipt: input.receipt as unknown as ExperimentEvalReceipt } };
    }
    case 'fail-eval':
    case 'contain':
    case 'close':
    case 'fail': {
      if (typeof input.reason !== 'string' || input.reason === '') return { ok: false, reason: 'missing-reason' };
      return { ok: true, event: { type, reason: input.reason } };
    }
    case 'open-canary': {
      if (!isRecord(input.observation)) return { ok: false, reason: 'missing-observation' };
      return { ok: true, event: { type, observation: input.observation as unknown as ExperimentShadowObservation } };
    }
    case 'expand': {
      if (!isRecord(input.outcome)) return { ok: false, reason: 'missing-outcome' };
      return { ok: true, event: { type, outcome: input.outcome as unknown as ExperimentCanaryOutcome } };
    }
    default:
      return { ok: false, reason: `unknown-event:${type}` };
  }
}
