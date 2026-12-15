/**
 * improve.experiment.v1 — the runtime-policy experiment state machine and
 * its digest-chained journal, plus the atomic active-policy pointer
 * (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md,
 * "Proposed interfaces").
 *
 * The improve plane already turns fleet evidence into proposals (the
 * ~300 *BacklogItems feeds in this directory) and measures merged-PR
 * candidates (measure.ts/observe.ts/promote.ts). What it cannot do today
 * is change a RUNTIME policy surface — routing weights, prompt fragments,
 * skill cards — under evidence: every proposal either dies as a draft PR
 * or waits for a human. This module is the governed middle the strategy
 * document specifies: a candidate registers with pinned digests, earns
 * exposure only through guarded transitions, and reaches live allocation
 * solely through an atomic pointer a separate activation writer publishes.
 *
 * Pipeline (one experiment per policy surface and cohort at a time):
 *
 *   proposed -> evaluating -> shadow -> canary -> expanded
 *                  |           |        |          |
 *                  +--> failed +--> contained <----+
 *                  +--> contained (any live state)
 *   shadow/canary/contained/evaluating -> closed | failed (terminal)
 *
 *   - proposed:   registered, nothing measured. candidatePermille is 0.
 *   - evaluating: the paired eval (eval/passk.ts report, never a second
 *                 scorer) is owed; begin-evaluation binds dataset,
 *                 verifier-build and report digests.
 *   - shadow:     the eval receipt passed — verdict 'improved' or
 *                 'noninferior' judged by a verifier that is NOT the
 *                 candidate's author, on the candidate's exact head and
 *                 the bound dataset. Replay-only: still 0 permille.
 *   - canary:     open-canary granted allocation.canaryPermille of
 *                 eligible work after a completed clean shadow window.
 *   - expanded:   the canary cohort completed its declared per-arm
 *                 sample floor, stayed inside the metric's declared
 *                 bound and recorded zero guardrail breaches; exposure
 *                 rises to allocation.expandedPermille.
 *   - contained:  guardrail breach, expired evidence or Stop/Pause —
 *                 expansion freezes, new candidate allocation stops and
 *                 eligible work routes to the unchanged control
 *                 (candidatePermille 0). Containment is the safety exit
 *                 and is always allowed, including while stopped.
 *   - closed/failed: terminal; no transition leaves them.
 *
 * Honesty rules, same as every other improve-plane source:
 *  - Unknown stays unknown. observedDelta null is 'inconclusive', never
 *    a pass and never a fabricated 0; an unreadable or corrupt journal
 *    yields no experiments and prevents activation — it never authorizes.
 *  - Evidence is pinned, not narrated. The eval receipt must name the
 *    registered reportId, datasetDigest, verifierDigest and the exact
 *    candidate headSha; a stale head or dataset cannot advance, and a
 *    verdict authored by the candidate's own writer is refused.
 *  - Replays are idempotent. The same transition evidence applied twice
 *    returns the recorded state without appending a second row.
 *  - The journal is append-only and digest-chained: every row carries
 *    the sha256 of the canonical previous row, so a rewritten, dropped
 *    or reordered transition breaks the chain and the whole journal
 *    reads corrupt — activation requires an intact chain.
 *  - Exposure is recorded, not implied. candidatePermille is zero in
 *    every state except canary/expanded, where it must equal the
 *    allocation stage that state granted; a record that claims exposure
 *    its state did not earn fails validation.
 *  - The active-policy pointer is atomic (tmp+rename, mode 0600) and
 *    fail-closed: missing, unreadable, malformed, unknown-schema or
 *    journal-mismatched pointers read as 'none', never as permission.
 *  - Nothing here dispatches, spends or touches the network. Callers
 *    supply every receipt; this module only validates, journals and
 *    points.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';

// ---------------------------------------------------------------------------
// Schemas and closed vocabularies
// ---------------------------------------------------------------------------

export const EXPERIMENT_SCHEMA = 'improve.experiment.v1';
export const EXPERIMENT_JOURNAL_SCHEMA = 'improve.experiment-journal.v1';
export const ACTIVE_POLICY_SCHEMA = 'improve.active-policy.v1';

/** Whole-file bound for the experiment journal; past it the read is 'too-large', never truncated. */
export const EXPERIMENT_JOURNAL_LIMIT = 8 * 1024 * 1024;
/** Bounded identifier shape for experiment ids, scopes, authors and metric names. */
export const EXPERIMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const GIT_SHA_RE = /^[a-f0-9]{40}$/;
const ZERO_DIGEST = '0'.repeat(64);

export type ExperimentKind = 'routing' | 'prompt' | 'skill' | 'loop';
export const EXPERIMENT_KINDS: readonly ExperimentKind[] = ['routing', 'prompt', 'skill', 'loop'];

/**
 * The kinds whose candidate/base policy can be applied to an individual
 * dispatched job, so the `ab=`/`arm=` job-outcome fold
 * (src/core/router/experiment-arms.ts) measures a real per-job behavioral
 * delta. 'routing' varies a job's lane/tier/model dispatch decision and
 * 'prompt' varies its prompt fragment — both are per-job surfaces a
 * dispatch consumer can key on the arm label. 'skill' and 'loop' have no
 * such surface: learned-skill injection is a fleet-wide, credit-release-
 * gated selection no per-job label reaches, and loop policy (self-
 * improvement cadence, budgets, thresholds) is daemon-wide, not a property
 * of one job. Stamping arm labels for those kinds would mark both arms
 * with identical behavior and fold pure task-mix noise into
 * completedPerArm/observedDelta — evidence expand could act on. A kind
 * joins this set only when a per-job consumer for it lands; until then its
 * live exposure is journaled but never allocated to queued work.
 */
export const EXPERIMENT_PER_JOB_KINDS: readonly ExperimentKind[] = ['routing', 'prompt'];
const PER_JOB_KIND_SET: ReadonlySet<ExperimentKind> = new Set(EXPERIMENT_PER_JOB_KINDS);

/** True when the kind's policy can vary per dispatched job (see EXPERIMENT_PER_JOB_KINDS). */
export function experimentKindIsPerJob(kind: ExperimentKind): boolean {
  return PER_JOB_KIND_SET.has(kind);
}

/**
 * The per-job kinds whose stamped arm labels reach a landed policy
 * consumer — a path that resolves the arm's pinned policyDigest through
 * the improve.policy-document.v1 store and applies the document to the
 * job's behavior before dispatch. 'prompt' and 'routing' both land in
 * src/core/improve/experiment-policy-apply.ts: a 'prompt' arm's
 * fragment is appended to the job's dispatch prompt file, and a
 * 'routing' arm's lane hint is written onto the job's preferred_lane
 * surfaces (the router-queue.md envelope attrs and the ready.tsv spec
 * cell) so the work market's choose() sees a hint that differs per
 * arm. A kind joins this set only when its consumer lands; the
 * live-exposure backlog cell reads it to scope the "no consumer" gap
 * honestly.
 */
export const EXPERIMENT_POLICY_CONSUMER_KINDS: readonly ExperimentKind[] = ['prompt', 'routing'];
const POLICY_CONSUMER_KIND_SET: ReadonlySet<ExperimentKind> = new Set(EXPERIMENT_POLICY_CONSUMER_KINDS);

/** True when a stamped arm of this kind reaches a landed policy consumer (see EXPERIMENT_POLICY_CONSUMER_KINDS). */
export function experimentKindHasPolicyConsumer(kind: ExperimentKind): boolean {
  return POLICY_CONSUMER_KIND_SET.has(kind);
}

export type ExperimentState =
  | 'proposed' | 'evaluating' | 'shadow' | 'canary' | 'expanded'
  | 'contained' | 'closed' | 'failed';
export const EXPERIMENT_STATES: readonly ExperimentState[] = [
  'proposed', 'evaluating', 'shadow', 'canary', 'expanded', 'contained', 'closed', 'failed',
];
/** States no transition may leave. */
const TERMINAL_STATES: ReadonlySet<ExperimentState> = new Set(['closed', 'failed']);
/** States that hold live candidate exposure (permille may be nonzero). */
const EXPOSURE_STATES: ReadonlySet<ExperimentState> = new Set(['canary', 'expanded']);

// ---------------------------------------------------------------------------
// Record schema (improve.experiment.v1)
// ---------------------------------------------------------------------------

export interface ExperimentDigests {
  /** Exact commit the base policy was measured at. */
  headSha: string;
  /** sha256 of the canonical active policy document. */
  policyDigest: string;
}

export interface ExperimentRecord {
  schema: typeof EXPERIMENT_SCHEMA;
  id: string;
  ownerScope: string;
  dataClass: string;
  kind: ExperimentKind;
  state: ExperimentState;
  base: ExperimentDigests;
  candidate: ExperimentDigests & { /** Identity of the candidate's writer; the evaluator must differ. */ author: string };
  /** Bound at begin-evaluation; all three null until then. */
  eval: {
    datasetDigest: string | null;
    verifierDigest: string | null;
    /** eval.passk.v1 report id the receipt must name back. */
    reportId: string | null;
  };
  metric: {
    name: string;
    direction: 'increase' | 'decrease';
    /** Declared effect the candidate must meet or beat; sign must match direction. */
    predictedDelta: number;
  };
  allocation: {
    /** Live candidate share of eligible work right now (permille); 0 outside canary/expanded. */
    candidatePermille: number;
    /** Permanent control share retained even at full expansion. */
    holdoutPermille: number;
    /** Completed assignments required per arm before expand. */
    minCompletedPerArm: number;
    /** Share open-canary grants (canary band, at most CANARY_MAX_PERMILLE). */
    canaryPermille: number;
    /** Share expand grants; must exceed canaryPermille and leave the holdout. */
    expandedPermille: number;
  };
  outcome: {
    observedDelta: number | null;
    reason: string | null;
  };
}

/** Canary exposure is bounded well under half; expansion is the only path past it. */
export const CANARY_MAX_PERMILLE = 250;
export const PERMILLE_MAX = 1000;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const boundedId = (v: unknown): v is string => typeof v === 'string' && EXPERIMENT_ID_RE.test(v);
/** Printable bounded text: 1-256 chars, no control characters. */
const boundedText = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 256 &&
  [...v].every((ch) => {
    const cp = ch.codePointAt(0)!;
    return cp >= 0x20 && cp !== 0x7f;
  });
const digestOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && DIGEST_RE.test(v));

function digestsOk(v: unknown): v is ExperimentDigests {
  return isObj(v) && typeof v.headSha === 'string' && GIT_SHA_RE.test(v.headSha) &&
    typeof v.policyDigest === 'string' && DIGEST_RE.test(v.policyDigest);
}

/**
 * Strict record validation. Returns the record or null — a malformed or
 * inconsistent experiment is unknown evidence, never a guessed one.
 * Exposure consistency is checked by the caller that knows the state
 * (parseExperimentRecord validates shape; experimentExposureConsistent
 * validates the state/allocation pairing).
 */
export function parseExperimentRecord(raw: unknown): ExperimentRecord | null {
  if (!isObj(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r['schema'] !== EXPERIMENT_SCHEMA) return null;
  if (!boundedId(r['id']) || !boundedText(r['ownerScope']) || !boundedText(r['dataClass'])) return null;
  if (typeof r['kind'] !== 'string' || !(EXPERIMENT_KINDS as readonly string[]).includes(r['kind'])) return null;
  if (typeof r['state'] !== 'string' || !(EXPERIMENT_STATES as readonly string[]).includes(r['state'])) return null;
  if (!digestsOk(r['base'])) return null;
  if (!isObj(r['candidate']) || !digestsOk({ headSha: (r['candidate'] as Record<string, unknown>)['headSha'], policyDigest: (r['candidate'] as Record<string, unknown>)['policyDigest'] })) return null;
  const cand = r['candidate'] as Record<string, unknown>;
  if (!boundedId(cand['author'])) return null;
  if (r['base'] && isObj(r['base']) && (r['base'] as Record<string, unknown>)['policyDigest'] === cand['policyDigest']) return null;
  if (!isObj(r['eval'])) return null;
  const ev = r['eval'] as Record<string, unknown>;
  if (!digestOrNull(ev['datasetDigest']) || !digestOrNull(ev['verifierDigest'])) return null;
  if (!(ev['reportId'] === null || boundedText(ev['reportId']))) return null;
  if (!isObj(r['metric'])) return null;
  const m = r['metric'] as Record<string, unknown>;
  if (!boundedText(m['name'])) return null;
  if (m['direction'] !== 'increase' && m['direction'] !== 'decrease') return null;
  if (!isFiniteNum(m['predictedDelta']) || m['predictedDelta'] === 0) return null;
  if ((m['direction'] === 'increase' && (m['predictedDelta'] as number) <= 0) ||
      (m['direction'] === 'decrease' && (m['predictedDelta'] as number) >= 0)) return null;
  const alloc = r['allocation'];
  if (!isObj(alloc)) return null;
  const a = alloc as Record<string, unknown>;
  if (!isInt(a['candidatePermille'], 0, PERMILLE_MAX) ||
      !isInt(a['holdoutPermille'], 0, PERMILLE_MAX) ||
      !isInt(a['minCompletedPerArm'], 1, 1_000_000) ||
      !isInt(a['canaryPermille'], 1, CANARY_MAX_PERMILLE) ||
      !isInt(a['expandedPermille'], 1, PERMILLE_MAX)) return null;
  const expandedPermille = a['expandedPermille'] as number;
  const canaryPermille = a['canaryPermille'] as number;
  const holdoutPermille = a['holdoutPermille'] as number;
  if (!(expandedPermille > canaryPermille)) return null;
  if (expandedPermille + holdoutPermille > PERMILLE_MAX) return null;
  if (!isObj(r['outcome'])) return null;
  const o = r['outcome'] as Record<string, unknown>;
  if (!(o['observedDelta'] === null || isFiniteNum(o['observedDelta']))) return null;
  if (!(o['reason'] === null || boundedText(o['reason']))) return null;
  // The state must agree with the exposure it claims.
  const state = r['state'] as ExperimentState;
  const permille = a['candidatePermille'] as number;
  if (state === 'canary' && permille !== a['canaryPermille']) return null;
  if (state === 'expanded' && permille !== a['expandedPermille']) return null;
  if (!EXPOSURE_STATES.has(state) && permille !== 0) return null;
  return {
    schema: EXPERIMENT_SCHEMA,
    id: r['id'] as string,
    ownerScope: r['ownerScope'] as string,
    dataClass: r['dataClass'] as string,
    kind: r['kind'] as ExperimentKind,
    state,
    base: { headSha: (r['base'] as ExperimentDigests).headSha, policyDigest: (r['base'] as ExperimentDigests).policyDigest },
    candidate: { headSha: cand['headSha'] as string, policyDigest: cand['policyDigest'] as string, author: cand['author'] as string },
    eval: {
      datasetDigest: ev['datasetDigest'] as string | null,
      verifierDigest: ev['verifierDigest'] as string | null,
      reportId: ev['reportId'] as string | null,
    },
    metric: { name: m['name'] as string, direction: m['direction'] as 'increase' | 'decrease', predictedDelta: m['predictedDelta'] as number },
    allocation: {
      candidatePermille: permille,
      holdoutPermille: a['holdoutPermille'] as number,
      minCompletedPerArm: a['minCompletedPerArm'] as number,
      canaryPermille: a['canaryPermille'] as number,
      expandedPermille: a['expandedPermille'] as number,
    },
    outcome: { observedDelta: o['observedDelta'] as number | null, reason: o['reason'] as string | null },
  };
}

/** Create a proposed record; refuses anything already exposed or self-defeating. */
export function createExperiment(raw: unknown): { ok: true; record: ExperimentRecord } | { ok: false; reason: string } {
  const record = parseExperimentRecord(raw);
  if (!record) return { ok: false, reason: 'invalid-record' };
  if (record.state !== 'proposed') return { ok: false, reason: 'must-register-proposed' };
  if (record.eval.datasetDigest !== null || record.eval.verifierDigest !== null || record.eval.reportId !== null) {
    return { ok: false, reason: 'eval-must-start-unbound' };
  }
  if (record.allocation.candidatePermille !== 0) return { ok: false, reason: 'proposed-must-not-expose' };
  if (record.outcome.observedDelta !== null || record.outcome.reason !== null) {
    return { ok: false, reason: 'outcome-must-start-empty' };
  }
  return { ok: true, record };
}

// ---------------------------------------------------------------------------
// Canonical digests
// ---------------------------------------------------------------------------

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalExperimentJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalExperimentJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalExperimentJson(obj[k])}`).join(',')}}`;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Content digest of a record — what the active-policy pointer pins. */
export function experimentRecordDigest(record: ExperimentRecord): string {
  return sha256(canonicalExperimentJson(record));
}

// ---------------------------------------------------------------------------
// Guarded transitions (pure)
// ---------------------------------------------------------------------------

export interface ExperimentGuards {
  /** Stop/Pause: freezes every exposure-increasing transition; containment still allowed. */
  stopped?: boolean;
}

/** The eval receipt a shadow transition must present (from eval/passk.ts consumption). */
export interface ExperimentEvalReceipt {
  reportId: string;
  datasetDigest: string;
  verifierDigest: string;
  headSha: string;
  /** Identity of the evaluating writer; must differ from candidate.author. */
  verifier: string;
  verdict: 'improved' | 'noninferior' | 'regressed' | 'inconclusive';
}

/** Completed shadow-window observation before canary allocation opens. */
export interface ExperimentShadowObservation {
  windowComplete: boolean;
  guardrailBreaches: number;
  observedDelta: number | null;
}

/** Completed canary cohort before expansion. */
export interface ExperimentCanaryOutcome {
  windowComplete: boolean;
  guardrailBreaches: number;
  completedPerArm: { candidate: number; control: number };
  observedDelta: number | null;
}

export type ExperimentEvent =
  | {
      type: 'begin-evaluation';
      /** Digests binding the eval the candidate must pass; reportId names the eval.passk.v1 report. */
      datasetDigest: string;
      verifierDigest: string;
      reportId: string;
    }
  | { type: 'record-eval'; receipt: ExperimentEvalReceipt }
  | { type: 'fail-eval'; reason: string }
  | { type: 'open-canary'; observation: ExperimentShadowObservation }
  | { type: 'expand'; outcome: ExperimentCanaryOutcome }
  | { type: 'contain'; reason: string }
  | { type: 'close'; reason: string }
  | { type: 'fail'; reason: string };

export type TransitionPlan =
  | { ok: true; record: ExperimentRecord }
  | { ok: false; reason: string };

const refuse = (reason: string): TransitionPlan => ({ ok: false, reason });
/** Merge a transition patch; identity fields (schema/id/kind/scopes/base/candidate) can never move. */
const next = (record: ExperimentRecord, patch: Partial<ExperimentRecord>): ExperimentRecord => ({
  schema: record.schema,
  id: record.id,
  ownerScope: record.ownerScope,
  dataClass: record.dataClass,
  kind: record.kind,
  state: patch.state ?? record.state,
  base: { ...record.base },
  candidate: { ...record.candidate },
  eval: { ...record.eval, ...(patch.eval ?? {}) },
  metric: { ...record.metric, ...(patch.metric ?? {}) },
  allocation: { ...record.allocation, ...(patch.allocation ?? {}) },
  outcome: { ...record.outcome, ...(patch.outcome ?? {}) },
});

/** Does the observed delta meet the declared bound in the metric's direction? */
export function meetsBound(record: ExperimentRecord, observed: number): boolean {
  return record.metric.direction === 'increase'
    ? observed >= record.metric.predictedDelta
    : observed <= record.metric.predictedDelta;
}

/**
 * Pure guarded transition. Returns the next record or a refusal reason.
 * The caller journals only ok plans; refusals change nothing.
 */
export function planExperimentTransition(
  record: ExperimentRecord,
  event: ExperimentEvent,
  guards: ExperimentGuards = {},
): TransitionPlan {
  if (TERMINAL_STATES.has(record.state)) return refuse('terminal-state');
  const stopped = guards.stopped === true;

  switch (event.type) {
    case 'begin-evaluation': {
      if (record.state !== 'proposed') return refuse('not-proposed');
      if (record.eval.datasetDigest !== null || record.eval.verifierDigest !== null || record.eval.reportId !== null) {
        return refuse('eval-already-bound');
      }
      if (typeof event.datasetDigest !== 'string' || !DIGEST_RE.test(event.datasetDigest)) return refuse('invalid-dataset-digest');
      if (typeof event.verifierDigest !== 'string' || !DIGEST_RE.test(event.verifierDigest)) return refuse('invalid-verifier-digest');
      if (!boundedText(event.reportId)) return refuse('invalid-report-id');
      if (record.base.policyDigest === record.candidate.policyDigest) return refuse('candidate-equals-base');
      return {
        ok: true,
        record: next(record, {
          state: 'evaluating',
          eval: { datasetDigest: event.datasetDigest, verifierDigest: event.verifierDigest, reportId: event.reportId },
        }),
      };
    }
    case 'record-eval': {
      if (record.state !== 'evaluating') return refuse('not-evaluating');
      const r = event.receipt;
      if (!isObj(r)) return refuse('invalid-receipt');
      if (r.reportId !== record.eval.reportId) return refuse('stale-report');
      if (r.datasetDigest !== record.eval.datasetDigest) return refuse('stale-dataset');
      if (r.verifierDigest !== record.eval.verifierDigest) return refuse('stale-verifier');
      if (r.headSha !== record.candidate.headSha) return refuse('stale-head');
      if (r.verifier === record.candidate.author) return refuse('candidate-authored-verdict');
      if (r.verdict !== 'improved' && r.verdict !== 'noninferior') {
        return refuse(`verdict-${r.verdict}`);
      }
      return { ok: true, record: next(record, { state: 'shadow' }) };
    }
    case 'fail-eval': {
      if (record.state !== 'evaluating') return refuse('not-evaluating');
      if (!boundedText(event.reason)) return refuse('invalid-reason');
      return { ok: true, record: next(record, { state: 'failed', outcome: { observedDelta: null, reason: event.reason.slice(0, 500) } }) };
    }
    case 'open-canary': {
      if (record.state !== 'shadow') return refuse('not-shadow');
      if (stopped) return refuse('stop-frozen');
      const o = event.observation;
      if (!isObj(o) || o.windowComplete !== true) return refuse('shadow-window-open');
      if (o.guardrailBreaches !== 0) return refuse('guardrail-breach');
      if (record.allocation.canaryPermille <= 0) return refuse('no-canary-allocation');
      return {
        ok: true,
        record: next(record, {
          state: 'canary',
          allocation: { ...record.allocation, candidatePermille: record.allocation.canaryPermille },
        }),
      };
    }
    case 'expand': {
      if (record.state !== 'canary') return refuse('not-canary');
      if (stopped) return refuse('stop-frozen');
      const o = event.outcome;
      if (!isObj(o) || o.windowComplete !== true) return refuse('canary-window-open');
      if (o.guardrailBreaches !== 0) return refuse('guardrail-breach');
      if (!isObj(o.completedPerArm)) return refuse('invalid-outcome');
      const c = o.completedPerArm.candidate, ctl = o.completedPerArm.control;
      if (!isInt(c, 0, 1_000_000_000) || !isInt(ctl, 0, 1_000_000_000)) return refuse('invalid-outcome');
      // Underpowered canary never advances exposure.
      if (c < record.allocation.minCompletedPerArm || ctl < record.allocation.minCompletedPerArm) {
        return refuse('underpowered-canary');
      }
      if (o.observedDelta === null || !isFiniteNum(o.observedDelta)) return refuse('inconclusive-outcome');
      if (!meetsBound(record, o.observedDelta)) return refuse('bound-not-met');
      return {
        ok: true,
        record: next(record, {
          state: 'expanded',
          allocation: { ...record.allocation, candidatePermille: record.allocation.expandedPermille },
          outcome: { observedDelta: o.observedDelta, reason: null },
        }),
      };
    }
    case 'contain': {
      if (!['evaluating', 'shadow', 'canary', 'expanded'].includes(record.state)) return refuse('not-containable');
      if (!boundedText(event.reason)) return refuse('invalid-reason');
      return {
        ok: true,
        record: next(record, {
          state: 'contained',
          allocation: { ...record.allocation, candidatePermille: 0 },
          outcome: { observedDelta: record.outcome.observedDelta, reason: event.reason.slice(0, 500) },
        }),
      };
    }
    case 'close': {
      if (!['evaluating', 'shadow', 'canary', 'contained', 'expanded'].includes(record.state)) {
        return refuse('not-closable');
      }
      if (!boundedText(event.reason)) return refuse('invalid-reason');
      return {
        ok: true,
        record: next(record, {
          state: 'closed',
          allocation: { ...record.allocation, candidatePermille: 0 },
          outcome: { observedDelta: record.outcome.observedDelta, reason: event.reason.slice(0, 500) },
        }),
      };
    }
    case 'fail': {
      if (!boundedText(event.reason)) return refuse('invalid-reason');
      return {
        ok: true,
        record: next(record, {
          state: 'failed',
          allocation: { ...record.allocation, candidatePermille: 0 },
          outcome: { observedDelta: record.outcome.observedDelta, reason: event.reason.slice(0, 500) },
        }),
      };
    }
    default:
      return refuse('unknown-event');
  }
}

/** sha256 of the canonical event — the idempotent-replay identity. */
export function experimentEventDigest(event: ExperimentEvent): string {
  return sha256(canonicalExperimentJson(event));
}

// ---------------------------------------------------------------------------
// Digest-chained journal (improve.experiment-journal.v1)
// ---------------------------------------------------------------------------

export interface ExperimentJournalRow {
  schema: typeof EXPERIMENT_JOURNAL_SCHEMA;
  v: 1;
  seq: number;
  at: string;
  id: string;
  /** Prior state; null only on the registration row. */
  from: ExperimentState | null;
  to: ExperimentState;
  event: string;
  evidenceDigest: string;
  record: ExperimentRecord;
  prev: string;
  digest: string;
}

function rowDigest(row: Omit<ExperimentJournalRow, 'digest'>): string {
  return sha256(canonicalExperimentJson(row));
}

export type ExperimentJournalRead =
  | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'corrupt'; path: string; rows: ExperimentJournalRow[] }
  | { state: 'read'; path: string; rows: ExperimentJournalRow[]; head: string };

function readFileBounded(path: string, limit: number): { state: 'read'; text: string } | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large' } {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'unreadable' : 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: 'not-file' };
    if (st.size > limit) return { state: 'too-large' };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return { state: 'read', text: buf.subarray(0, n).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function parseJournalRow(line: string): ExperimentJournalRow | null {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isObj(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r['schema'] !== EXPERIMENT_JOURNAL_SCHEMA || r['v'] !== 1) return null;
  if (!isInt(r['seq'], 1, Number.MAX_SAFE_INTEGER)) return null;
  if (typeof r['at'] !== 'string' || Number.isNaN(Date.parse(r['at']))) return null;
  if (!boundedId(r['id'])) return null;
  const stateOk = (v: unknown): v is ExperimentState | null =>
    v === null || (typeof v === 'string' && (EXPERIMENT_STATES as readonly string[]).includes(v));
  if (!stateOk(r['from']) || typeof r['to'] !== 'string' || !(EXPERIMENT_STATES as readonly string[]).includes(r['to'])) return null;
  if (typeof r['event'] !== 'string' || !EXPERIMENT_ID_RE.test(r['event'])) return null;
  if (typeof r['evidenceDigest'] !== 'string' || !DIGEST_RE.test(r['evidenceDigest'])) return null;
  if (typeof r['prev'] !== 'string' || !DIGEST_RE.test(r['prev'])) return null;
  if (typeof r['digest'] !== 'string' || !DIGEST_RE.test(r['digest'])) return null;
  const record = parseExperimentRecord(r['record']);
  if (!record) return null;
  if (record.id !== r['id'] || record.state !== r['to']) return null;
  // Per-id continuity (a row's `from` must equal that id's prior `to`, and
  // the first row must be a 'register' landing on 'proposed') is enforced
  // by the chain check in readExperimentJournal.
  const { digest, ...rest } = r as Record<string, unknown> & { digest: string };
  const row = rest as unknown as Omit<ExperimentJournalRow, 'digest'>;
  if (rowDigest(row) !== digest) return null;
  return { ...row, digest } as ExperimentJournalRow;
}

/**
 * Read and verify the whole journal. Any parse failure, digest mismatch,
 * broken prev-link or per-id state discontinuity marks the journal
 * 'corrupt' and yields zero experiments — corrupt evidence prevents
 * activation, it never authorizes it.
 */
export function readExperimentJournal(path: string, limitBytes = EXPERIMENT_JOURNAL_LIMIT): ExperimentJournalRead {
  const file = readFileBounded(path, limitBytes);
  if (file.state !== 'read') return { state: file.state, path, rows: [] };
  const rows: ExperimentJournalRow[] = [];
  const lines = file.text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.trim() === '') continue;
    const row = parseJournalRow(line);
    if (!row) return { state: 'corrupt', path, rows: [] };
    rows.push(row);
  }
  // Chain verification: seq monotonic from 1, prev links, per-id continuity.
  let prevDigest = ZERO_DIGEST;
  let expectedSeq = 1;
  const lastById = new Map<string, ExperimentJournalRow>();
  for (const row of rows) {
    if (row.seq !== expectedSeq) return { state: 'corrupt', path, rows: [] };
    if (row.prev !== prevDigest) return { state: 'corrupt', path, rows: [] };
    const last = lastById.get(row.id);
    if (last) {
      if (row.from !== last.to) return { state: 'corrupt', path, rows: [] };
    } else if (row.from !== null || row.event !== 'register' || row.to !== 'proposed') {
      return { state: 'corrupt', path, rows: [] };
    }
    lastById.set(row.id, row);
    prevDigest = row.digest;
    expectedSeq += 1;
  }
  const head = rows.length ? rows[rows.length - 1]!.digest : ZERO_DIGEST;
  return { state: 'read', path, rows, head };
}

/** Latest verified record per experiment id. */
export function experimentStates(read: ExperimentJournalRead): Map<string, ExperimentRecord> {
  const out = new Map<string, ExperimentRecord>();
  if (read.state !== 'read') return out;
  for (const row of read.rows) out.set(row.id, row.record);
  return out;
}

// ---------------------------------------------------------------------------
// Journal append (register + advance)
// ---------------------------------------------------------------------------

export type ExperimentWriteResult =
  | { ok: true; record: ExperimentRecord; replayed?: boolean; reason?: undefined }
  | { ok: false; reason: string; record?: undefined; replayed?: undefined };

function appendJournalRow(journalPath: string, row: Omit<ExperimentJournalRow, 'digest'>): void {
  mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
  const line = JSON.stringify({ ...row, digest: rowDigest(row) });
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(journalPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollow, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('experiment journal is not a regular file');
    writeSync(fd, `${line}\n`);
  } finally {
    closeSync(fd);
  }
}

function lastRowFor(read: ExperimentJournalRead, id: string): ExperimentJournalRow | undefined {
  if (read.state !== 'read') return undefined;
  for (let i = read.rows.length - 1; i >= 0; i--) {
    if (read.rows[i]!.id === id) return read.rows[i];
  }
  return undefined;
}

/** Register a proposed experiment as the journal's genesis row for its id. */
export function registerExperiment(
  journalPath: string,
  raw: unknown,
  opts: { now?: () => string } = {},
): ExperimentWriteResult {
  const created = createExperiment(raw);
  if (!created.ok) return { ok: false, reason: created.reason };
  const read = readExperimentJournal(journalPath);
  if (read.state === 'corrupt' || read.state === 'too-large' || read.state === 'unreadable' || read.state === 'not-file') {
    return { ok: false, reason: `journal-${read.state}` };
  }
  if (experimentStates(read).has(created.record.id)) return { ok: false, reason: 'experiment-exists' };
  const at = (opts.now ?? (() => new Date().toISOString()))();
  const row: Omit<ExperimentJournalRow, 'digest'> = {
    schema: EXPERIMENT_JOURNAL_SCHEMA,
    v: 1,
    seq: read.rows.length + 1,
    at,
    id: created.record.id,
    from: null,
    to: 'proposed',
    event: 'register',
    evidenceDigest: experimentRecordDigest(created.record),
    record: created.record,
    prev: read.state === 'read' ? read.head : ZERO_DIGEST,
  };
  appendJournalRow(journalPath, row);
  return { ok: true, record: created.record };
}

/**
 * Apply one guarded transition. Idempotent: re-applying the same event
 * evidence to the same target state returns the journaled record without
 * appending. Refusals return ok:false and write nothing.
 */
export function advanceExperiment(
  journalPath: string,
  id: string,
  event: ExperimentEvent,
  opts: { now?: () => string; guards?: ExperimentGuards } = {},
): ExperimentWriteResult {
  const read = readExperimentJournal(journalPath);
  if (read.state !== 'read' && read.state !== 'missing') {
    return { ok: false, reason: `journal-${read.state}` };
  }
  const current = experimentStates(read).get(id);
  if (!current) return { ok: false, reason: 'unknown-experiment' };
  const evidenceDigest = experimentEventDigest(event);
  // Idempotent replay is checked before planning: the same event evidence
  // already journaled for this id returns the recorded state even when the
  // state machine would now refuse it (e.g. a repeated contain).
  const last = lastRowFor(read, id);
  if (last && last.evidenceDigest === evidenceDigest) {
    return { ok: true, record: last.record, replayed: true };
  }
  const plan = planExperimentTransition(current, event, opts.guards ?? {});
  if (!plan.ok) return { ok: false, reason: plan.reason };
  const at = (opts.now ?? (() => new Date().toISOString()))();
  const row: Omit<ExperimentJournalRow, 'digest'> = {
    schema: EXPERIMENT_JOURNAL_SCHEMA,
    v: 1,
    seq: (read.state === 'read' ? read.rows.length : 0) + 1,
    at,
    id,
    from: current.state,
    to: plan.record.state,
    event: event.type,
    evidenceDigest,
    record: plan.record,
    prev: read.state === 'read' ? read.head : ZERO_DIGEST,
  };
  appendJournalRow(journalPath, row);
  return { ok: true, record: plan.record };
}

// ---------------------------------------------------------------------------
// Allocation view + active-policy pointer
// ---------------------------------------------------------------------------

/**
 * The candidate share eligible work may receive right now. Only the
 * journal-verified canary/expanded records expose anything; every other
 * state — including a hand-built record claiming permille — reads 0.
 */
export function authorizedCandidatePermille(record: ExperimentRecord): number {
  if (!EXPOSURE_STATES.has(record.state)) return 0;
  return record.allocation.candidatePermille;
}

export interface ActivePolicyPointer {
  schema: typeof ACTIVE_POLICY_SCHEMA;
  experimentId: string;
  /** experimentRecordDigest of the expanded record being activated. */
  digest: string;
  /** candidate.policyDigest the pointer authorizes. */
  policyDigest: string;
  activatedAt: string;
  activatedBy: string;
}

export type ActivePolicyRead =
  | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'corrupt'; path: string; pointer: null }
  | { state: 'read'; path: string; pointer: ActivePolicyPointer };

function parsePointer(raw: unknown): ActivePolicyPointer | null {
  if (!isObj(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r['schema'] !== ACTIVE_POLICY_SCHEMA) return null;
  if (!boundedId(r['experimentId']) || !boundedId(r['activatedBy'])) return null;
  if (typeof r['digest'] !== 'string' || !DIGEST_RE.test(r['digest'])) return null;
  if (typeof r['policyDigest'] !== 'string' || !DIGEST_RE.test(r['policyDigest'])) return null;
  if (typeof r['activatedAt'] !== 'string' || Number.isNaN(Date.parse(r['activatedAt']))) return null;
  return {
    schema: ACTIVE_POLICY_SCHEMA,
    experimentId: r['experimentId'] as string,
    digest: r['digest'] as string,
    policyDigest: r['policyDigest'] as string,
    activatedAt: r['activatedAt'] as string,
    activatedBy: r['activatedBy'] as string,
  };
}

function readJsonFile(path: string): { state: 'read'; raw: unknown } | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'corrupt' } {
  const file = readFileBounded(path, 64 * 1024);
  if (file.state !== 'read') return file;
  try {
    return { state: 'read', raw: JSON.parse(file.text) };
  } catch {
    return { state: 'corrupt' };
  }
}

/**
 * Read the active-policy pointer fail-closed. When `journalPath` is given
 * the pointer must also verify against the journal: the named experiment
 * must exist, be in 'expanded' state on an intact chain, and its record
 * digest must equal the pinned digest. Anything less reads as no policy.
 */
export function readActivePolicy(
  pointerPath: string,
  journalPath?: string,
): ActivePolicyRead {
  const file = readJsonFile(pointerPath);
  if (file.state !== 'read') return { state: file.state, path: pointerPath, pointer: null };
  const pointer = parsePointer(file.raw);
  if (!pointer) return { state: 'corrupt', path: pointerPath, pointer: null };
  if (journalPath !== undefined) {
    const journal = readExperimentJournal(journalPath);
    if (journal.state !== 'read') return { state: 'corrupt', path: pointerPath, pointer: null };
    const record = experimentStates(journal).get(pointer.experimentId);
    if (!record || record.state !== 'expanded') return { state: 'corrupt', path: pointerPath, pointer: null };
    if (experimentRecordDigest(record) !== pointer.digest) return { state: 'corrupt', path: pointerPath, pointer: null };
    if (record.candidate.policyDigest !== pointer.policyDigest) return { state: 'corrupt', path: pointerPath, pointer: null };
  }
  return { state: 'read', path: pointerPath, pointer };
}

/**
 * Publish the active-policy pointer for an expanded experiment. The
 * activation writer (`actor`) must differ from the candidate's author —
 * the candidate never activates itself. Atomic tmp+rename at mode 0600;
 * an identical existing pointer is left untouched (idempotent).
 */
export function writeActivePolicy(
  pointerPath: string,
  journalPath: string,
  id: string,
  actor: string,
  opts: { now?: () => string } = {},
): { ok: boolean; reason?: string; pointer?: ActivePolicyPointer } {
  if (!boundedId(actor)) return { ok: false, reason: 'invalid-actor' };
  const journal = readExperimentJournal(journalPath);
  if (journal.state !== 'read') return { ok: false, reason: `journal-${journal.state}` };
  const record = experimentStates(journal).get(id);
  if (!record) return { ok: false, reason: 'unknown-experiment' };
  if (record.state !== 'expanded') return { ok: false, reason: 'not-expanded' };
  if (actor === record.candidate.author) return { ok: false, reason: 'candidate-self-activation' };
  const digest = experimentRecordDigest(record);
  const existing = readActivePolicy(pointerPath);
  if (existing.state === 'read' && existing.pointer.experimentId === id && existing.pointer.digest === digest) {
    return { ok: true, pointer: existing.pointer };
  }
  const pointer: ActivePolicyPointer = {
    schema: ACTIVE_POLICY_SCHEMA,
    experimentId: id,
    digest,
    policyDigest: record.candidate.policyDigest,
    activatedAt: (opts.now ?? (() => new Date().toISOString()))(),
    activatedBy: actor,
  };
  mkdirSync(dirname(pointerPath), { recursive: true, mode: 0o700 });
  const tmp = `${pointerPath}.tmp-${process.pid}`;
  const body = `${JSON.stringify(pointer, null, 1)}\n`;
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, pointerPath);
  return { ok: true, pointer };
}

// ---------------------------------------------------------------------------
// Default locations ($ASHLR_HOME/improve or ~/.ashlr/improve)
// ---------------------------------------------------------------------------

function ashlrHome(): string {
  const configured = process.env['ASHLR_HOME'];
  return typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
    ? configured
    : join(homedir(), '.ashlr');
}

/** Directory holding experiments.jsonl and active-policy.json. */
export function experimentStateDir(): string {
  return join(ashlrHome(), 'improve');
}

export function experimentJournalPath(dir: string = experimentStateDir()): string {
  return join(dir, 'experiments.jsonl');
}

export function activePolicyPath(dir: string = experimentStateDir()): string {
  return join(dir, 'active-policy.json');
}

// ---------------------------------------------------------------------------
// Operator surface — the JSON/event inputs `phm improve experiment` (and a
// later daemon cadence) hand to the state machine.
//
// Parsing stays shape-strict — exact key sets, container objects, scalar
// types — so the file an operator writes is exactly the documented event.
// Semantic refusals (stale digests, open windows, stop-frozen, terminal
// states) still come from planExperimentTransition and are identical for
// the read-only plan and the --apply write: a malformed file can refuse,
// never bypass a guard.
// ---------------------------------------------------------------------------

const EXPERIMENT_EVENT_TYPES = [
  'begin-evaluation', 'record-eval', 'fail-eval', 'open-canary',
  'expand', 'contain', 'close', 'fail',
] as const;

const EVENT_RECEIPT_KEYS = ['reportId', 'datasetDigest', 'verifierDigest', 'headSha', 'verifier', 'verdict'] as const;
const EVENT_VERDICTS = ['improved', 'noninferior', 'regressed', 'inconclusive'] as const;
const EVENT_OBSERVATION_KEYS = ['windowComplete', 'guardrailBreaches', 'observedDelta'] as const;
const EVENT_OUTCOME_KEYS = ['windowComplete', 'guardrailBreaches', 'completedPerArm', 'observedDelta'] as const;
const EVENT_ARM_KEYS = ['candidate', 'control'] as const;

function exactKeys(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  const expected = new Set(keys);
  const actual = Object.keys(raw);
  return actual.length === expected.size && actual.every((key) => expected.has(key));
}

const allStrings = (raw: Record<string, unknown>, keys: readonly string[]): boolean =>
  keys.every((key) => typeof raw[key] === 'string');

const nonnegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

const deltaOrNull = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isFinite(v));

/** The window/guardrail fields every exposure observation shares. */
function observationFieldsOk(raw: Record<string, unknown>): boolean {
  return typeof raw['windowComplete'] === 'boolean' &&
    nonnegInt(raw['guardrailBreaches']) &&
    deltaOrNull(raw['observedDelta']);
}

export type ExperimentEventParse =
  | { ok: true; event: ExperimentEvent; reason?: undefined }
  | { ok: false; reason: string; event?: undefined };

/**
 * Validate one transition event from its JSON form. Returns the typed
 * event or a refusal reason; planExperimentTransition still owns every
 * semantic check, so this parser never has to know the current state.
 */
export function parseExperimentEvent(raw: unknown): ExperimentEventParse {
  if (!isObj(raw) || typeof raw['type'] !== 'string' ||
      !(EXPERIMENT_EVENT_TYPES as readonly string[]).includes(raw['type'])) {
    return { ok: false, reason: 'unknown-event-type' };
  }
  const type = raw['type'] as ExperimentEvent['type'];
  switch (type) {
    case 'begin-evaluation': {
      if (!exactKeys(raw, ['type', 'datasetDigest', 'verifierDigest', 'reportId']) ||
          !allStrings(raw, ['datasetDigest', 'verifierDigest', 'reportId'])) {
        return { ok: false, reason: 'invalid-begin-evaluation' };
      }
      return {
        ok: true,
        event: {
          type,
          datasetDigest: raw['datasetDigest'] as string,
          verifierDigest: raw['verifierDigest'] as string,
          reportId: raw['reportId'] as string,
        },
      };
    }
    case 'record-eval': {
      const receipt = raw['receipt'];
      if (!exactKeys(raw, ['type', 'receipt']) || !isObj(receipt) ||
          !exactKeys(receipt, EVENT_RECEIPT_KEYS) || !allStrings(receipt, EVENT_RECEIPT_KEYS) ||
          !(EVENT_VERDICTS as readonly string[]).includes(receipt['verdict'] as string)) {
        return { ok: false, reason: 'invalid-record-eval' };
      }
      return {
        ok: true,
        event: {
          type,
          receipt: {
            reportId: receipt['reportId'] as string,
            datasetDigest: receipt['datasetDigest'] as string,
            verifierDigest: receipt['verifierDigest'] as string,
            headSha: receipt['headSha'] as string,
            verifier: receipt['verifier'] as string,
            verdict: receipt['verdict'] as ExperimentEvalReceipt['verdict'],
          },
        },
      };
    }
    case 'fail-eval':
    case 'contain':
    case 'close':
    case 'fail': {
      if (!exactKeys(raw, ['type', 'reason']) || typeof raw['reason'] !== 'string') {
        return { ok: false, reason: `invalid-${type}` };
      }
      return { ok: true, event: { type, reason: raw['reason'] } };
    }
    case 'open-canary': {
      const observation = raw['observation'];
      if (!exactKeys(raw, ['type', 'observation']) || !isObj(observation) ||
          !exactKeys(observation, EVENT_OBSERVATION_KEYS) || !observationFieldsOk(observation)) {
        return { ok: false, reason: 'invalid-open-canary' };
      }
      return {
        ok: true,
        event: {
          type,
          observation: {
            windowComplete: observation['windowComplete'] as boolean,
            guardrailBreaches: observation['guardrailBreaches'] as number,
            observedDelta: observation['observedDelta'] as number | null,
          },
        },
      };
    }
    case 'expand': {
      const outcome = raw['outcome'];
      const arms = isObj(outcome) ? outcome['completedPerArm'] : undefined;
      if (!exactKeys(raw, ['type', 'outcome']) || !isObj(outcome) ||
          !exactKeys(outcome, EVENT_OUTCOME_KEYS) || !observationFieldsOk(outcome) ||
          !isObj(arms) || !exactKeys(arms, EVENT_ARM_KEYS) ||
          !nonnegInt(arms['candidate']) || !nonnegInt(arms['control'])) {
        return { ok: false, reason: 'invalid-expand' };
      }
      return {
        ok: true,
        event: {
          type,
          outcome: {
            windowComplete: outcome['windowComplete'] as boolean,
            guardrailBreaches: outcome['guardrailBreaches'] as number,
            observedDelta: outcome['observedDelta'] as number | null,
            completedPerArm: {
              candidate: arms['candidate'],
              control: arms['control'],
            },
          },
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Registration + transition planning (read-only previews)
// ---------------------------------------------------------------------------

export type ExperimentRegistrationPlan =
  | {
      ok: true;
      record: ExperimentRecord;
      /** experimentRecordDigest of the record registration would journal. */
      digest: string;
      journalState: ExperimentJournalRead['state'];
      /** True when the id is already journaled; register would refuse 'experiment-exists'. */
      alreadyRegistered: boolean;
      reason?: undefined;
    }
  | {
      ok: false;
      reason: string;
      record?: undefined;
      digest?: undefined;
      journalState?: undefined;
      alreadyRegistered?: undefined;
    };

/**
 * Read-only preview of `registerExperiment`: validate the proposed record
 * and report what registration would do — never writes.
 */
export function planExperimentRegistration(journalPath: string, raw: unknown): ExperimentRegistrationPlan {
  const created = createExperiment(raw);
  if (!created.ok) return { ok: false, reason: created.reason };
  const journal = readExperimentJournal(journalPath);
  return {
    ok: true,
    record: created.record,
    digest: experimentRecordDigest(created.record),
    journalState: journal.state,
    alreadyRegistered: experimentStates(journal).has(created.record.id),
  };
}

export type ExperimentAdvancePreview =
  | { ok: true; applied: false; from: ExperimentState; to: ExperimentState; record: ExperimentRecord; reason?: undefined }
  | {
      ok: false;
      reason: string;
      applied?: undefined;
      from?: undefined;
      to?: undefined;
      record?: undefined;
    };

/**
 * Read-only preview of one guarded transition: parse the event, load the
 * journaled record and run planExperimentTransition with the same guards
 * the apply path uses. Writes nothing.
 */
export function planExperimentAdvance(
  journalPath: string,
  id: string,
  rawEvent: unknown,
  guards: ExperimentGuards = {},
): ExperimentAdvancePreview {
  const parsed = parseExperimentEvent(rawEvent);
  if (!parsed.ok) return { ok: false, reason: `invalid-event: ${parsed.reason}` };
  const journal = readExperimentJournal(journalPath);
  if (journal.state !== 'read' && journal.state !== 'missing') {
    return { ok: false, reason: `journal-${journal.state}` };
  }
  const current = experimentStates(journal).get(id);
  if (!current) return { ok: false, reason: 'unknown-experiment' };
  const plan = planExperimentTransition(current, parsed.event, guards);
  if (!plan.ok) return { ok: false, reason: plan.reason };
  return { ok: true, applied: false, from: current.state, to: plan.record.state, record: plan.record };
}

/**
 * Parse a JSON-form event and apply it through advanceExperiment — the
 * write half of `advance --apply`. Idempotent replay and every journal
 * refusal behave exactly as advanceExperiment documents.
 */
export function advanceExperimentEvent(
  journalPath: string,
  id: string,
  rawEvent: unknown,
  opts: { now?: () => string; guards?: ExperimentGuards } = {},
): ExperimentWriteResult {
  const parsed = parseExperimentEvent(rawEvent);
  if (!parsed.ok) return { ok: false, reason: `invalid-event: ${parsed.reason}` };
  return advanceExperiment(journalPath, id, parsed.event, opts);
}

// ---------------------------------------------------------------------------
// Status projection (read-only)
// ---------------------------------------------------------------------------

export interface ExperimentStatusEntry {
  id: string;
  kind: ExperimentKind;
  state: ExperimentState;
  ownerScope: string;
  dataClass: string;
  /** experimentRecordDigest — the value the active-policy pointer pins. */
  digest: string;
  /** Live candidate share authorized right now (0 outside canary/expanded). */
  candidatePermille: number;
  evalBound: boolean;
  evalReportId: string | null;
  metric: ExperimentRecord['metric'];
  outcome: ExperimentRecord['outcome'];
  journalRows: number;
  lastTransitionAt: string | null;
  /** The policyDigests the record's base and candidate arms pin — the referents store resolution answers for. */
  policyDigests: { base: string; candidate: string };
}

export interface ExperimentStatusReport {
  schema: 'improve.experiment-status.v1';
  journal: {
    state: ExperimentJournalRead['state'];
    path: string;
    rows: number;
    /** Chain head digest; null unless the journal verified. */
    head: string | null;
  };
  pointer: {
    path: string;
    /** Pointer file parse state, before journal verification. */
    file: ActivePolicyRead['state'];
    /** True only when the pointer verifies against an intact journal's expanded record. */
    verified: boolean;
    experimentId: string | null;
    policyDigest: string | null;
    activatedAt: string | null;
    activatedBy: string | null;
  };
  experiments: ExperimentStatusEntry[];
}

export interface ExperimentStatusOptions {
  journalPath?: string;
  pointerPath?: string;
}

/**
 * The read-only operator view: journal health, the verified active-policy
 * pointer, and the latest journaled record per experiment. A missing
 * journal reports 'missing' with zero experiments; a corrupt one reports
 * 'corrupt' and still lists nothing — never an empty success.
 */
export function readExperimentStatus(opts: ExperimentStatusOptions = {}): ExperimentStatusReport {
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const pointerPath = opts.pointerPath ?? activePolicyPath();
  const journal = readExperimentJournal(journalPath);
  const states = experimentStates(journal);
  const activity = new Map<string, { rows: number; lastAt: string | null }>();
  if (journal.state === 'read') {
    for (const row of journal.rows) {
      const seen = activity.get(row.id) ?? { rows: 0, lastAt: null };
      seen.rows += 1;
      seen.lastAt = row.at;
      activity.set(row.id, seen);
    }
  }
  const experiments = [...states.entries()]
    .map(([id, record]): ExperimentStatusEntry => {
      const seen = activity.get(id) ?? { rows: 0, lastAt: null };
      return {
        id,
        kind: record.kind,
        state: record.state,
        ownerScope: record.ownerScope,
        dataClass: record.dataClass,
        digest: experimentRecordDigest(record),
        candidatePermille: authorizedCandidatePermille(record),
        evalBound: record.eval.datasetDigest !== null &&
          record.eval.verifierDigest !== null && record.eval.reportId !== null,
        evalReportId: record.eval.reportId,
        metric: { ...record.metric },
        outcome: { ...record.outcome },
        journalRows: seen.rows,
        lastTransitionAt: seen.lastAt,
        policyDigests: { base: record.base.policyDigest, candidate: record.candidate.policyDigest },
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const pointerFile = readActivePolicy(pointerPath);
  const pointerVerified = readActivePolicy(pointerPath, journalPath).state === 'read';
  return {
    schema: 'improve.experiment-status.v1',
    journal: {
      state: journal.state,
      path: journalPath,
      rows: journal.rows.length,
      head: journal.state === 'read' ? journal.head : null,
    },
    pointer: {
      path: pointerPath,
      file: pointerFile.state,
      verified: pointerVerified,
      experimentId: pointerFile.pointer?.experimentId ?? null,
      policyDigest: pointerFile.pointer?.policyDigest ?? null,
      activatedAt: pointerFile.pointer?.activatedAt ?? null,
      activatedBy: pointerFile.pointer?.activatedBy ?? null,
    },
    experiments,
  };
}
