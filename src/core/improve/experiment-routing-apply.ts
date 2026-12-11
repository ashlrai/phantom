/**
 * improve.experiment-routing-apply — the 'routing'-kind per-arm policy
 * consumer for improve.experiment.v1 policy digests.
 *
 * experiments.ts journals the state machine, activation.ts assigns the
 * deterministic arm, experiment-stamp.ts writes the `ab=<id> arm=<arm>`
 * labels onto router-queue.md, and policy-documents.ts binds each arm's
 * policyDigest to canonical document content. experiment-policy-apply.ts
 * is the dispatch consumer for kind:'prompt'; this module is the
 * consumer for kind:'routing' — the remaining kind with a real per-job
 * dispatch surface. skill and loop kinds still have none.
 *
 * THE APPLICATION SURFACE. A routing-kind policy document's `content`
 * is an object carrying an optional `preferredLane` string; the lane
 * grammar is the work market's own (`work_market.requirements` accepts
 * `[a-z][a-z0-9-]*`). The consumer reconciles that preference into the
 * job's router-queue.md attribute envelope as `preferred_lane=<lane>`:
 *
 *   - work_market.from_envelope resolves a spec-less ready row's
 *     preferred_lane as `preferred_lane=` OR `lane=` OR `pool=` — the
 *     first present wins. Producers stamp `pool=<lane>`; injecting
 *     `preferred_lane=` therefore shadows the enqueue hint without
 *     touching it, and on the next routed pass dispatchd materializes
 *     the envelope into the row's spec cell, so the preference persists
 *     exactly like an operator lane steer.
 *   - preferred_lane is a HINT, not an override. The market still
 *     enforces needs/min_tier/max_tier/max_cost_class/data_class/
 *     exclusive, budgets, hysteresis and resource posture ahead of it —
 *     an ineligible or unhealthy preferred lane falls back through the
 *     market's own reason codes (unknown_preference,
 *     preferred_lane_fallback, healthy_capacity). The strategy's rule
 *     that weights cannot override eligibility is preserved by only ever
 *     writing the hint the market already ranks below policy.
 *   - Rows whose ready.tsv spec cell already pins preferred_lane
 *     resolve from that cell, not the envelope — the market's own
 *     precedence decides, so the envelope hint is simply the open-hint
 *     path and spec-pinned rows keep their spec. This consumer does not
 *     reach into ready.tsv spec cells; that is the documented boundary.
 *
 * Reconciliation, not one-shot stamping: every pass recomputes the
 * desired preferred_lane for every READY/CLAIMED line carrying a
 * complete ab=/arm= pair that names a LIVE (canary/expanded)
 * routing-kind experiment, then makes the attrs match — set
 * `preferred_lane=<lane>`, or remove it when the arm's digest resolves
 * to no applicable lane. Idempotent by construction: desired attrs are
 * a pure function of (current attrs, arm resolution), an unchanged
 * attrs state is never rewritten, and a queue rewritten by restock or
 * the dispatcher is repaired on the next pass.
 *
 * Per-arm independence: each arm resolves its own policyDigest. An arm
 * whose digest is missing from the store, resolves to a non-routing
 * document, or carries malformed content runs the job's queue hint
 * unmodified — for a routing experiment the unmodified hint IS the
 * incumbent/base behavior (the store's documents are overrides;
 * absence of an override is the incumbent). `phm improve experiment
 * policy resolve` reports the same per-arm resolution state this
 * consumer acts on.
 *
 * Sticky allocation, same rule as the labels and the prompt consumer:
 * only live-exposure experiments are reconciled. A job stamped while
 * its experiment was live keeps the arm policy it was allocated — the
 * preferred_lane hint is part of the allocation, exactly like the
 * ab=/arm= label that is never rewritten when the experiment leaves
 * canary/expanded. Containment stops NEW arm allocation; the already
 * allocated cohort drains under its assigned arm, which is also what
 * the outcome fold counts.
 *
 * Honesty rules, same as the rest of the improve plane:
 *  - Fail-closed reads. The experiment journal must verify and the
 *    policy store must be 'read' or the honest-empty 'missing'; an
 *    unreadable/corrupt/oversized journal or store produces no intents
 *    and touches no line — unverifiable policy never mutates dispatch.
 *    A missing store reads as zero documents, so every arm resolves
 *    'missing' and stale hints are stripped: policy that cannot be
 *    resolved to a stored document does not stay applied.
 *  - Bounded everywhere. The queue read is capped
 *    (EXPERIMENT_ROUTING_QUEUE_BYTES), edits per pass at
 *    EXPERIMENT_ROUTING_EDIT_MAX and whole-file rewrite attempts at
 *    EXPERIMENT_ROUTING_MAX_ATTEMPTS — past them the pass reports
 *    truncation and the next pass continues in queue order.
 *  - Atomic per file. Writes go through replaceQueueText — the
 *    dispatcher's ready.lock plus a whole-file before-snapshot check
 *    and atomic rename — so dispatchd never reads a torn queue and a
 *    concurrent restock rewrite is caught and retried.
 *  - No fabrication, no foreign reinterpretation. Only
 *    `preferred_lane=` is managed; `pool=`, `lane=`, `needs=`, tiers,
 *    `repo=`, `ab=`/`arm=` and every other attr are preserved verbatim.
 *    A `preferred_lane=` already on a stamped line is treated as
 *    experiment-managed (producers never emit it on router-queue.md —
 *    they stamp `pool=` — and order.ts lane steers write ready.tsv
 *    spec cells, not this envelope); the cohort's routing is the
 *    experiment's to set. Lines whose labels are partial, name a
 *    dead/unknown experiment, name a non-routing kind, or carry an arm
 *    outside candidate|control are left byte-identical.
 *  - Read-mostly. The only writes are queue lines whose attrs differ
 *    from the desired state; the store and journal are never written.
 */
import { join } from 'node:path';

import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { replaceQueueText } from '../queue/dedupe.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import { readLedgerFile } from '../router/outcomes.js';
import { liveExperimentRecords } from './experiment-stamp.js';
import {
  experimentJournalPath,
  experimentStateDir,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentRecord,
} from './experiments.js';
import {
  readPolicyDocumentStore,
  type PolicyDocumentStoreRead,
} from './policy-documents.js';

export const EXPERIMENT_ROUTING_APPLY_SCHEMA = 'improve.experiment-routing-apply.v1';
export const EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA = 'improve.experiment-routing-apply-plan.v1';
/** router-queue.md read bound — the same healthy-queue bound experiment-stamp applies. */
export const EXPERIMENT_ROUTING_QUEUE_BYTES = 32 * 1024 * 1024;
/** One apply pass rewrites at most this many lines; the next pass continues. */
export const EXPERIMENT_ROUTING_EDIT_MAX = 1000;
/** Whole-file rewrite attempts per sync call when the queue moves under the lock. */
export const EXPERIMENT_ROUTING_MAX_ATTEMPTS = 4;
/** The work market's preferred_lane grammar (work_market.requirements). */
export const ROUTING_POLICY_LANE_RE = /^[a-z][a-z0-9-]*$/;

/** dispatchd's own loose label read, applied to attrs + ')' exactly as metric() does. */
const AB_ATTR = /\bab=(\S+?)[),\s]/;
const ARM_ATTR = /\barm=(\S+?)[),\s]/;
/** work_market.from_envelope's preferred_lane field read — first match wins. */
const PREF_LANE_VALUE_RE = /(?:^|[,;\s])preferred_lane=([^,;\s]+)/;
/** Every preferred_lane= token in the attrs at a separator boundary, for duplicate detection. */
const PREF_LANE_TOKEN_RE = /(?:^|[,;\s])preferred_lane=[^,;\s)]*/g;

// ---------------------------------------------------------------------------
// Lane extraction (pure)
// ---------------------------------------------------------------------------

export type RoutingPolicyLane =
  | { ok: true; lane: string | null }
  | { ok: false; reason: 'wrong-kind' | 'invalid-content' };

/**
 * The routing-kind content contract: `content` must be an object whose
 * optional `preferredLane` is a work-market lane string. Absent or null
 * is a valid explicit no-preference (lane null — the incumbent hint
 * stands); any other non-string or off-grammar value is invalid-content.
 * Every other content shape is invalid-content — the consumer never
 * guesses at payload structure it was not told.
 */
export function routingPolicyLane(
  document: { kind: string; content: unknown },
): RoutingPolicyLane {
  if (document.kind !== 'routing') return { ok: false, reason: 'wrong-kind' };
  const content = document.content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    return { ok: false, reason: 'invalid-content' };
  }
  const lane = (content as Record<string, unknown>)['preferredLane'];
  if (lane === undefined || lane === null) return { ok: true, lane: null };
  if (typeof lane !== 'string' || !ROUTING_POLICY_LANE_RE.test(lane)) {
    return { ok: false, reason: 'invalid-content' };
  }
  return { ok: true, lane };
}

// ---------------------------------------------------------------------------
// Arm resolution (pure over a verified store read)
// ---------------------------------------------------------------------------

export type ArmRoutingResolution = 'stored' | 'missing' | 'wrong-kind' | 'invalid-content';

export interface ResolvedArmRouting {
  policyDigest: string;
  resolution: ArmRoutingResolution;
  /** The validated preferred lane; non-null only when resolution is 'stored' and the doc names one. */
  lane: string | null;
  surface: string | null;
  revision: string | null;
}

function resolveDigest(
  byDigest: ReadonlyMap<string, { kind: string; surface: string; revision: string; content: unknown }>,
  policyDigest: string,
): ResolvedArmRouting {
  const base = { policyDigest, lane: null, surface: null, revision: null };
  const doc = byDigest.get(policyDigest);
  if (!doc) return { ...base, resolution: 'missing' };
  const lane = routingPolicyLane(doc);
  if (!lane.ok) {
    return { ...base, resolution: lane.reason, surface: doc.surface, revision: doc.revision };
  }
  return { ...base, resolution: 'stored', lane: lane.lane, surface: doc.surface, revision: doc.revision };
}

export interface ExperimentArmRoutings {
  base: ResolvedArmRouting;
  candidate: ResolvedArmRouting;
}

export type ArmRoutingMap = ReadonlyMap<string, ExperimentArmRoutings>;

/**
 * Resolve every routing-kind record's base and candidate digests against
 * the verified store read, once per pass. A store that did not read
 * ('unreadable', 'not-file', 'too-large') yields an EMPTY map — no
 * experiment gets an arm policy, so no intent is produced and no line
 * is touched: unverifiable policy never mutates dispatch. 'missing' is
 * the honest-empty store (zero documents) and resolves every digest
 * 'missing', which strips stale hints — applied policy that no longer
 * resolves to a stored document does not stay applied.
 */
export function armRoutingPoliciesForRecords(
  records: readonly ExperimentRecord[],
  store: PolicyDocumentStoreRead,
): ArmRoutingMap {
  const out = new Map<string, ExperimentArmRoutings>();
  if (store.state !== 'read' && store.state !== 'missing') return out;
  const byDigest = new Map(store.entries.map((e) => [e.digest, e.document]));
  for (const record of records) {
    if (record.kind !== 'routing') continue;
    out.set(record.id, {
      base: resolveDigest(byDigest, record.base.policyDigest),
      candidate: resolveDigest(byDigest, record.candidate.policyDigest),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Attr rewrite (pure)
// ---------------------------------------------------------------------------

/** The first preferred_lane= value in an attrs envelope, or null when absent. */
export function preferredLaneAttr(attrs: string): string | null {
  const m = PREF_LANE_VALUE_RE.exec(attrs);
  return m ? m[1]! : null;
}

/** Count of preferred_lane= tokens — more than one is drift this consumer repairs. */
export function preferredLaneTokenCount(attrs: string): number {
  PREF_LANE_TOKEN_RE.lastIndex = 0;
  let n = 0;
  while (PREF_LANE_TOKEN_RE.exec(attrs) !== null) n += 1;
  return n;
}

/**
 * The attrs envelope with its preferred_lane= state made exactly `lane`:
 * every existing preferred_lane= token removed — field-initial or embedded
 * after whitespace inside a comma-field, the token's value running to the
 * next attr separator (the same boundary from_envelope's field() read
 * applies) — then `preferred_lane=<lane>` appended when lane is non-null.
 * Every other field and space-separated attr is preserved; separators
 * normalize to ', ' on rewritten lines.
 */
export function setPreferredLaneAttr(attrs: string, lane: string | null): string {
  const kept: string[] = [];
  for (const raw of attrs.split(',')) {
    const field = raw
      .replace(/^\s*preferred_lane=[^,;\s)]*/, '')
      .replace(/\s+preferred_lane=[^,;\s)]*/g, '')
      .trim();
    if (field !== '') kept.push(field);
  }
  if (lane !== null) kept.push(`preferred_lane=${lane}`);
  return kept.join(', ');
}

/**
 * Whether the attrs already express exactly the desired preferred_lane
 * state — one token carrying the value, or none when lane is null. When
 * true the line is left byte-identical (no formatting churn for a state
 * that is already correct).
 */
export function preferredLaneMatches(attrs: string, lane: string | null): boolean {
  if (preferredLaneTokenCount(attrs) !== (lane === null ? 0 : 1)) return false;
  return preferredLaneAttr(attrs) === lane;
}

/**
 * Replace the attrs envelope inside one router-queue line. `match` is
 * the ROUTER_LINE result for `line`; the new attrs text is spliced
 * between the envelope's own parens, preserving everything before and
 * after byte-for-byte.
 */
export function rewriteQueueLineAttrs(line: string, match: RegExpExecArray, attrs: string): string {
  const attrsText = match[5]!;
  // match[0] ends at the envelope's ')'; the attrs+parens tail is the last
  // `(<attrs>)` before that point. lastIndexOf bounded to match[0]'s span
  // ignores any identical text in the trailing `: description`.
  const spanEnd = match[0].length - 1;
  const tail = `(${attrsText})`;
  const tailStart = line.lastIndexOf(tail, spanEnd);
  if (tailStart === -1) return line;
  return `${line.slice(0, tailStart)}(${attrs})${line.slice(tailStart + tail.length)}`;
}

// ---------------------------------------------------------------------------
// Intent planning (pure over queue text + resolved arm routings)
// ---------------------------------------------------------------------------

export interface ExperimentRoutingEdit {
  /** 0-based line index in router-queue.md. */
  line: number;
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  /** The desired preferred_lane value, or null to ensure no preferred_lane= attr. */
  lane: string | null;
  resolution: ArmRoutingResolution;
  policyDigest: string;
  /** The complete original line. */
  before: string;
  /** The complete rewritten line. */
  after: string;
}

export interface RoutingApplyCounts {
  /** Queue lines scanned. */
  lines: number;
  /** READY/CLAIMED lines carrying any ab=/arm= token. */
  labeled: number;
  /** Of those, complete pairs naming a live routing-kind experiment — edit candidates. */
  eligible: number;
  /** Labeled lines whose ab= names no live experiment (dead, foreign or unknown) — untouched. */
  notLive: number;
  /** Live-experiment labels whose kind has no routing consumer — untouched. */
  otherKind: number;
  /** Partial label pairs (ab without arm or arm without ab) — foreign evidence, untouched. */
  partial: number;
  /** arm= values outside candidate|control — untouched. */
  badArm: number;
  /** Eligible lines whose attrs already match the desired state. */
  unchanged: number;
  /** Eligible lines this pass rewrites (bounded by EXPERIMENT_ROUTING_EDIT_MAX). */
  edited: number;
}

export interface RoutingApplyPlan {
  schema: typeof EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA;
  /** Live routing-kind experiments the pass could reconcile across. */
  experiments: Array<{ id: string; state: ExperimentRecord['state']; candidatePermille: number }>;
  counts: RoutingApplyCounts;
  edits: ExperimentRoutingEdit[];
  /** True when eligible lines remained past EXPERIMENT_ROUTING_EDIT_MAX. */
  editsTruncated: boolean;
}

/**
 * Plan the desired preferred_lane attrs for every dispatchable line
 * whose labels name a live routing-kind experiment. Pure: same queue
 * text, records and arm routings always produce the same edits. Lines
 * for dead experiments are deliberately absent — their allocated hints
 * are sticky like their labels.
 */
export function planExperimentRoutingApply(opts: {
  queueText: string;
  experiments: readonly ExperimentRecord[];
  armRoutings: ArmRoutingMap;
  editMax?: number;
}): RoutingApplyPlan {
  const byId = new Map(opts.experiments.map((r) => [r.id, r]));
  const editMax = Math.max(0, Math.floor(opts.editMax ?? EXPERIMENT_ROUTING_EDIT_MAX));
  const counts: RoutingApplyCounts = {
    lines: 0, labeled: 0, eligible: 0, notLive: 0, otherKind: 0,
    partial: 0, badArm: 0, unchanged: 0, edited: 0,
  };
  const edits: ExperimentRoutingEdit[] = [];
  let editsTruncated = false;
  const lines = opts.queueText.split('\n');
  counts.lines = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    const hay = `${match[5]!})`;
    const ab = AB_ATTR.exec(hay)?.[1];
    const arm = ARM_ATTR.exec(hay)?.[1];
    if (ab === undefined && arm === undefined) continue;
    counts.labeled += 1;
    if (ab === undefined || arm === undefined) { counts.partial += 1; continue; }
    const record = byId.get(ab);
    if (!record) { counts.notLive += 1; continue; }
    if (record.kind !== 'routing' || !opts.armRoutings.has(ab)) { counts.otherKind += 1; continue; }
    if (arm !== 'candidate' && arm !== 'control') { counts.badArm += 1; continue; }
    counts.eligible += 1;
    const routings = opts.armRoutings.get(ab)!;
    const resolved = arm === 'candidate' ? routings.candidate : routings.base;
    // A stored doc naming a lane applies it; every other resolution —
    // missing, wrong-kind, invalid-content, or a stored doc with no
    // preferredLane — is the incumbent hint, so preferred_lane= comes off.
    const lane = resolved.resolution === 'stored' ? resolved.lane : null;
    const attrs = match[5]!;
    if (preferredLaneMatches(attrs, lane)) { counts.unchanged += 1; continue; }
    if (edits.length >= editMax) { editsTruncated = true; continue; }
    const nextAttrs = setPreferredLaneAttr(attrs, lane);
    const after = rewriteQueueLineAttrs(line, match, nextAttrs);
    if (after === line) { counts.unchanged += 1; continue; }
    edits.push({
      line: i, jobId: match[4]!, experimentId: ab, arm, lane,
      resolution: resolved.resolution, policyDigest: resolved.policyDigest,
      before: line, after,
    });
    counts.edited += 1;
  }
  return {
    schema: EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA,
    experiments: opts.experiments.map((r) => ({
      id: r.id, state: r.state, candidatePermille: r.allocation.candidatePermille,
    })),
    counts,
    edits,
    editsTruncated,
  };
}

// ---------------------------------------------------------------------------
// Sync pass (journal + store + queue reads, locked queue rewrite)
// ---------------------------------------------------------------------------

export interface ExperimentRoutingApplyOptions {
  /** Fleet runs dir (defaultRunsDir()); queue path derives from it. */
  runsDir?: string;
  /** Test/diagnostic overrides; production resolves them from runsDir/stateDir. */
  queuePath?: string;
  journalPath?: string;
  /** Policy-document store dir (default experimentStateDir()); tests inject a fixture. */
  stateDir?: string;
  /** Write the reconciled queue; default is a read-only plan. */
  apply?: boolean;
  maxAttempts?: number;
  signal?: AbortSignal;
}

export interface ExperimentRoutingApplyResult {
  schema: typeof EXPERIMENT_ROUTING_APPLY_SCHEMA;
  applied: boolean;
  attempts: number;
  journalState: ExperimentJournalRead['state'];
  journalPath: string;
  /** Health of the policy-document store the arm digests resolved against. */
  storeState: PolicyDocumentStoreRead['state'];
  /** Corrupt store lines tolerated at read (verified rows still resolve). */
  storeCorrupt: number;
  queueState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  queuePath: string;
  /** Live routing-kind experiments the pass could reconcile across. */
  liveExperiments: number;
  plan: RoutingApplyPlan | null;
  /** Set when the pass could not run to a plan (unreadable inputs, apply failure). */
  error?: string;
}

function applyBase(
  journal: ExperimentJournalRead,
  journalPath: string,
  queuePath: string,
  store: PolicyDocumentStoreRead,
  liveExperiments: number,
): Omit<ExperimentRoutingApplyResult, 'applied' | 'attempts' | 'plan'> {
  return {
    schema: EXPERIMENT_ROUTING_APPLY_SCHEMA,
    journalState: journal.state,
    journalPath,
    storeState: store.state,
    storeCorrupt: store.corrupt,
    queueState: 'not-read',
    queuePath,
    liveExperiments,
  };
}

/**
 * One routing-apply pass: verify the journal, fold live exposure,
 * resolve the live routing records' arm policy digests against the
 * document store, then — per attempt — read the queue, plan the
 * preferred_lane reconciliation and (with apply) rewrite the queue
 * under ready.lock. Never throws for input problems; they come back as
 * states. A moved queue retries up to maxAttempts.
 */
export async function syncExperimentRoutingApply(
  opts: ExperimentRoutingApplyOptions = {},
): Promise<ExperimentRoutingApplyResult> {
  const runsDir = opts.runsDir ?? defaultRunsDir();
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const stateDir = opts.stateDir ?? experimentStateDir();
  const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
  const journal = readExperimentJournal(journalPath);
  // The planner sees every live experiment so a label naming a live
  // prompt/skill/loop experiment counts 'otherKind', not 'notLive'; the
  // arm routings and the early-out gate cover routing kind only.
  const liveAll = liveExperimentRecords(journal);
  const routingRecords = liveAll.filter((r) => r.kind === 'routing');
  const store = readPolicyDocumentStore({ dir: stateDir });
  const base = applyBase(journal, journalPath, queuePath, store, routingRecords.length);
  if (routingRecords.length === 0) {
    return { ...base, applied: false, attempts: 0, plan: null };
  }
  // An unverifiable store resolves no arm policy — zero intents, zero
  // writes, same fail-closed rule the store's own readers apply.
  const armRoutings = armRoutingPoliciesForRecords(liveAll, store);
  if (armRoutings.size === 0) {
    return { ...base, applied: false, attempts: 0, plan: null };
  }

  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? EXPERIMENT_ROUTING_MAX_ATTEMPTS));
  let lastPlan: RoutingApplyPlan | null = null;
  let queueState: ExperimentRoutingApplyResult['queueState'] = 'error';
  let attempts = 0;
  let applied = false;
  let failure: string | undefined;

  for (let attempt = 0; attempt < maxAttempts && !opts.signal?.aborted; attempt++) {
    attempts = attempt + 1;
    const queue = await readLedgerFile(queuePath, EXPERIMENT_ROUTING_QUEUE_BYTES);
    queueState = queue.state;
    if (queue.state !== 'read') break;

    const plan = planExperimentRoutingApply({
      queueText: queue.text,
      experiments: liveAll,
      armRoutings,
    });
    lastPlan = plan;
    if (!opts.apply || plan.counts.edited === 0) break;

    // Apply the plan's edits onto the same snapshot, then swap under the
    // dispatcher's lock. replaceQueueText throws when the file moved —
    // the next attempt re-reads and re-plans against fresh evidence.
    const qlines = queue.text.split('\n');
    for (const edit of plan.edits) qlines[edit.line] = edit.after;
    const after = qlines.join('\n');
    if (after === queue.text) break;
    try {
      replaceQueueText(queuePath, queue.text, after);
      applied = true;
      break;
    } catch {
      if (attempt + 1 >= maxAttempts) failure = 'queue-changed';
      continue;
    }
  }

  return {
    ...base,
    applied,
    attempts,
    queueState,
    plan: lastPlan,
    ...(failure !== undefined ? { error: failure } : {}),
  };
}
