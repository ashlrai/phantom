/**
 * improve.experiment-routing-apply — the routing kind's per-job dispatch
 * consumer, the sibling of the prompt kind's fragment appender and the
 * second half of the "per-kind dispatch consumers that turn a resolved
 * document into job behavior" work the recursive-self-improvement
 * strategy names as open (docs/strategy/
 * RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md, "Proposed
 * interfaces"). experiment-stamp.ts allocates queued work into
 * experiment arms by stamping `ab=<id> arm=<candidate|control>` onto
 * router-queue.md lines; for a `kind:'routing'` experiment the labels
 * alone only measured identical routing — this pass is what makes the
 * arms actually differ.
 *
 * THE CONTENT CONTRACT is deliberately tiny and opt-in — a document
 * applies only when its content is exactly the two keys:
 *
 *   {"apply":"queue-attrs","attrs":{"tier":"work","preferred_lane":"codex-personal"}}
 *
 * `attrs` is a non-empty object drawn from the closed override set
 * {tier, preferred_lane} — the two routing hints with a live dispatch
 * surface. Every other queue attribute is eligibility or identity and
 * stays policy, exactly as the strategy bounds it: needs, min_tier,
 * max_tier, max_cost_class, data_class, work_class, exclusive, repo,
 * deps, priority and impact are never overridable, and an operator
 * spelling one must not have it silently dropped — the whole document
 * refuses (noContract) rather than apply a subset. `tier` must be one
 * of QUEUE_TIERS (fast|mid|work|frontier) and `preferred_lane` the
 * queue schema's own lane-id grammar; anything else refuses.
 *
 * kind must be 'routing' on BOTH the experiment record and the resolved
 * document (a prompt experiment pinning a routing document is an
 * operator error, reported as a skip, never guessed). Arm semantics
 * mirror activation.ts: 'candidate' resolves record.candidate.policyDigest,
 * 'control' resolves record.base.policyDigest — the unchanged base
 * policy, whose own declared attrs ARE the control treatment.
 *
 * THE TWO DELIVERY SURFACES, and why both are rewritten:
 *
 *   - router-queue.md attrs (the `(…)` envelope): restock.py reads
 *     `tier=`/`preferred_lane=` when it builds each ready.tsv row and
 *     its work-market spec, and dispatchd re-derives the spec live for
 *     spec-less rows — so queue edits reach jobs not yet restocked AND
 *     spec-less rows already in ready.tsv.
 *   - ready.tsv rows (dispatchd's live work queue, same ready.lock):
 *     the tier column (field 3 on every row layout) and the spec JSON's
 *     preferred_lane are read by work_market.choose on every dispatch
 *     tick — so row edits reach jobs restock already claimed, which is
 *     where most of a job's READY life is spent. The spec column is
 *     positional, not last-field: work_market.requirements reads
 *     fields[5] on dispatchable rows and restock's unpark rebuild reads
 *     fields[6:] on status-first parked rows, so field 5 is the spec on
 *     normal and dispatcher-column layouts and field 6 when field 0
 *     carries a PARKED-* status (PARKED-DEP.*, PARKED-MERGERATE.*,
 *     PARKED-DEPENDENCY.*). A row whose spec column does not parse as a
 *     JSON object carries no spec — legacy five-field rows get theirs
 *     re-derived from the queue attrs live inside dispatchd itself, so
 *     the queue edit still delivers preferred_lane to them; parked rows
 *     parse the same way — job id is field 1 when field 0 is a PARKED-*
 *     status, else field 0, and tier is always field 3.
 *
 * Atomicity is per JOB: a labeled line's declared overrides apply to
 * the queue attrs and every matching ready row together, or not at all.
 * `tier` additionally must sit inside the job's effective bounds — the
 * strictest min_tier/max_tier across the queue attrs and every
 * parseable ready spec (a future restock rebuilds the spec from the
 * queue attrs, so the tighter bound is the one that survives); an
 * override outside them would leave the job unrunnable, which is an
 * eligibility violation, not a routing choice, and refuses the whole
 * job. Conflicting duplicate attrs on the line (two different `tier=`
 * values — a shape restock already skips as unknown-tier) refuse as
 * ambiguous rather than guess which the operators meant.
 *
 * Idempotency needs no marker: overrides are value replacements, so a
 * pass over already-compliant attrs/rows is a no-op, an operator's
 * manual revert is re-derived while the experiment stays in live
 * exposure, and a crashed pass between the two file writes self-heals
 * on the next one — each file's before-snapshot check refuses a stale
 * write and the attempt loop re-reads both.
 *
 * Honest boundaries, same as the stamp pass:
 *  - Only READY/CLAIMED lines carrying a complete ab=/arm= pair are
 *    considered — RUNNING lines already launched, and every other
 *    status is not dispatchable queue work. Labels naming closed or
 *    unknown experiments, half-pairs, arms outside candidate|control,
 *    non-routing kinds and contract-less documents are counted skips,
 *    never touches.
 *  - The document store is read once per attempt through
 *    readPolicyDocumentStore; 'missing' resolves every digest
 *    docMissing, an unverifiable store resolves nothing and reports
 *    its state — unknown stays unknown, never a guessed policy.
 *  - Both writes go through replaceQueueText: the dispatcher's
 *    ready.lock plus a whole-file before-snapshot check and atomic
 *    rename — the same lock restock.py holds for ready.tsv, so queue
 *    and ready writes serialize against restock, unpark rewrites and
 *    the stamp pass. A ready.tsv 'missing' is a designed absence (no
 *    rows to fix), never an error; 'unreadable'/'not-file'/'too-large'
 *    reports its state and skips row edits while queue edits still
 *    apply — each surface's evidence stays honest about what it did.
 *  - Treatment delivery is best-effort before dispatch, never
 *    post-hoc: a job claimed and launched before its override lands
 *    runs the incumbent routing while keeping its arm labels — arm
 *    attribution is unaffected, and the diluted arm is the honest
 *    measurement of a queue-file treatment channel.
 *  - Overrides persist after an experiment leaves live exposure: the
 *    labeled job was allocated during exposure and completes under its
 *    arm's declared policy; only NEW allocations stop. There is no
 *    revert pass — reverting mid-flight would contaminate the arm.
 */
import { dirname, join } from 'node:path';

import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { replaceQueueText } from '../queue/dedupe.js';
import { QUEUE_TIERS } from '../queue/schema.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import { readLedgerFile } from '../router/outcomes.js';
import {
  readPolicyDocumentStore,
  type PolicyDocument,
  type PolicyDocumentStoreRead,
} from './policy-documents.js';
import {
  experimentJournalPath,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentRecord,
} from './experiments.js';
import { liveExperimentRecords } from './experiment-stamp.js';

export const EXPERIMENT_ROUTING_APPLY_SCHEMA = 'improve.experiment-routing-apply.v1';
/** The only `apply` discriminator a routing-kind document content may declare. */
export const POLICY_QUEUE_ATTRS_APPLY = 'queue-attrs';
/** The closed override set — the routing hints with a live dispatch surface. */
export const ROUTING_OVERRIDE_KEYS = ['tier', 'preferred_lane'] as const;
export type RoutingOverrideKey = (typeof ROUTING_OVERRIDE_KEYS)[number];
/** preferred_lane's grammar is the queue schema's own lane-id rule — the same one work_market.requirements fullmatches. */
export const ROUTING_LANE_RE = /^[a-z][a-z0-9-]*$/;
const TIER_RANK: ReadonlyMap<string, number> = new Map(QUEUE_TIERS.map((t, i) => [t, i]));
/** Queue lines one apply pass may rewrite; the next pass continues. */
export const EXPERIMENT_ROUTING_EDIT_MAX = 1000;
/** Sample of this pass's writes carried in the report. */
const ROUTING_EDIT_SAMPLE = 50;
/** router-queue.md read bound — the same healthy-queue bound the stamp applies. */
export const EXPERIMENT_ROUTING_QUEUE_BYTES = 32 * 1024 * 1024;
/** ready.tsv read bound — the live dispatch queue is far smaller than the markdown queue. */
export const EXPERIMENT_ROUTING_READY_BYTES = 8 * 1024 * 1024;
/** Whole-file rewrite attempts per sync call when either file moves under the lock. */
export const EXPERIMENT_ROUTING_MAX_ATTEMPTS = 4;

/** dispatchd's metric() label read, applied to the attrs envelope exactly as experiment-stamp does. */
const AB_ATTR = /\bab=(\S+?)[,),\s]/;
const ARM_ATTR = /\barm=(\S+?)[,),\s]/;

const MEASURED_ARMS: ReadonlySet<string> = new Set(['candidate', 'control']);

// ---------------------------------------------------------------------------
// Document contract (pure)
// ---------------------------------------------------------------------------

export interface RoutingAttrOverrides {
  tier?: string;
  preferred_lane?: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Extract the declared routing overrides from a policy document, or null
 * when the content does not carry exactly the queue-attrs contract.
 * The document's own kind must be 'routing' — a mismatched kind is the
 * caller's docKindMismatch skip, but refusing here too keeps the
 * contract self-contained for direct callers.
 */
export function routingAttrsForDocument(document: PolicyDocument): RoutingAttrOverrides | null {
  if (document.kind !== 'routing') return null;
  const content = document.content;
  if (!isPlainObject(content)) return null;
  const keys = Object.keys(content);
  if (keys.length !== 2 || !keys.includes('apply') || !keys.includes('attrs')) return null;
  if (content['apply'] !== POLICY_QUEUE_ATTRS_APPLY) return null;
  const attrs = content['attrs'];
  if (!isPlainObject(attrs)) return null;
  const attrKeys = Object.keys(attrs);
  if (attrKeys.length === 0 || attrKeys.length > ROUTING_OVERRIDE_KEYS.length) return null;
  const overrides: RoutingAttrOverrides = {};
  for (const key of attrKeys) {
    if (!(ROUTING_OVERRIDE_KEYS as readonly string[]).includes(key)) return null;
    const value = attrs[key];
    if (typeof value !== 'string') return null;
    if (key === 'tier') {
      if (!TIER_RANK.has(value)) return null;
      overrides.tier = value;
    } else {
      if (!ROUTING_LANE_RE.test(value)) return null;
      overrides.preferred_lane = value;
    }
  }
  return overrides;
}

// ---------------------------------------------------------------------------
// Tier bounds (pure)
// ---------------------------------------------------------------------------

/** Effective tier bounds gathered from every evidence source for one job. */
export interface RoutingTierBounds {
  minTier?: string;
  maxTier?: string;
  /** A bound was present but not a known tier — overrides cannot be verified. */
  malformed: boolean;
}

const EMPTY_BOUNDS: RoutingTierBounds = { malformed: false };

/**
 * First-match `name=value` read inside an attrs envelope, restock.py's own
 * boundary grammar — case-SENSITIVE like every dispatch-side parser:
 * `MIN_TIER=` is invisible to restock and bounds nothing.
 */
function attrField(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|[,;\\s])${name}=([^,;\\s)]*)`).exec(attrs);
  return m?.[1];
}

/**
 * The job's tier bounds as the queue attrs declare them. Only the
 * strict `key=value` token form counts — the same form restock.py's
 * regexes read; a spaced `tier = x` spelling is invisible to dispatch
 * and bounds nothing. A present-but-unknown tier value marks the
 * bounds malformed: the line was already broken and no override can
 * be verified against it.
 */
export function queueTierBounds(attrs: string): RoutingTierBounds {
  const bounds: RoutingTierBounds = { ...EMPTY_BOUNDS };
  for (const name of ['min_tier', 'max_tier'] as const) {
    const raw = attrField(attrs, name);
    if (raw === undefined) continue;
    if (!TIER_RANK.has(raw)) { bounds.malformed = true; continue; }
    if (name === 'min_tier') bounds.minTier = raw; else bounds.maxTier = raw;
  }
  return bounds;
}

/** Merge one more bound source into the effective bounds (strictest wins). */
export function mergeTierBounds(into: RoutingTierBounds, from: RoutingTierBounds): RoutingTierBounds {
  const out: RoutingTierBounds = { ...into };
  out.malformed = into.malformed || from.malformed;
  if (from.minTier !== undefined
    && (out.minTier === undefined || (TIER_RANK.get(from.minTier) ?? -1) > (TIER_RANK.get(out.minTier) ?? -1))) {
    out.minTier = from.minTier;
  }
  if (from.maxTier !== undefined
    && (out.maxTier === undefined || (TIER_RANK.get(from.maxTier) ?? -1) < (TIER_RANK.get(out.maxTier) ?? -1))) {
    out.maxTier = from.maxTier;
  }
  return out;
}

/** True when newTier sits inside every recorded bound; malformed bounds never pass. */
export function tierWithinBounds(tier: string, bounds: RoutingTierBounds): boolean {
  if (bounds.malformed) return false;
  const rank = TIER_RANK.get(tier);
  if (rank === undefined) return false;
  if (bounds.minTier !== undefined && rank < (TIER_RANK.get(bounds.minTier) ?? 0)) return false;
  if (bounds.maxTier !== undefined && rank > (TIER_RANK.get(bounds.maxTier) ?? 0)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Queue-attrs rewrite (pure)
// ---------------------------------------------------------------------------

/**
 * Every `key=value` occurrence of an override key inside an attrs
 * envelope, as [start, end) spans covering `key=value` exactly (the
 * required boundary char sits just before start). The boundary grammar
 * is restock.py's own — start, comma, semicolon or whitespace — so
 * `min_tier=`/`max_tier=` can never alias `tier=` and a `preferred_lane`
 * inside another attr's value cannot either.
 */
function attrTokenSpans(attrs: string, key: string): Array<[number, number, string]> {
  const re = new RegExp(`(^|[,;\\s])${key}=([^,;\\s)]*)`, 'g');
  const spans: Array<[number, number, string]> = [];
  for (let m = re.exec(attrs); m !== null; m = re.exec(attrs)) {
    spans.push([m.index + m[1]!.length, m.index + m[0].length, m[2] ?? '']);
  }
  return spans;
}

export type QueueAttrsRewrite =
  | { ok: true; attrs: string; changed: boolean }
  | { ok: false; reason: 'ambiguous' | 'out-of-bounds' };

/**
 * Rewrite an attrs envelope's override keys to the declared values.
 * Existing tokens are replaced in place — preserving position and every
 * other byte — and a key with no token is appended as `, key=value`.
 * Duplicate tokens must all agree on one current value or the line is
 * ambiguous (restock already skips conflicting tier= spellings);
 * same-valued duplicates are all rewritten so the post-edit envelope
 * stays single-valued. `tier` is checked against the caller-merged
 * effective bounds; `preferred_lane` carries no bounds.
 */
export function queueAttrsWithOverrides(
  attrs: string,
  overrides: RoutingAttrOverrides,
  bounds: RoutingTierBounds,
): QueueAttrsRewrite {
  if (overrides.tier !== undefined && !tierWithinBounds(overrides.tier, bounds)) {
    return { ok: false, reason: 'out-of-bounds' };
  }
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const appended: string[] = [];
  for (const key of ROUTING_OVERRIDE_KEYS) {
    const value = overrides[key];
    if (value === undefined) continue;
    const spans = attrTokenSpans(attrs, key);
    const distinct = new Set(spans.map(([, , v]) => v));
    if (distinct.size > 1) return { ok: false, reason: 'ambiguous' };
    for (const [start, end, current] of spans) {
      if (current !== value) edits.push({ start, end, text: `${key}=${value}` });
    }
    if (spans.length === 0) appended.push(`${key}=${value}`);
  }
  let out = attrs;
  let changed = false;
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) {
    out = `${out.slice(0, e.start)}${e.text}${out.slice(e.end)}`;
    changed = true;
  }
  if (appended.length > 0) {
    const sep = out.trim() === '' ? '' : /[,;]\s*$/.test(out) ? ' ' : ', ';
    out = `${out}${sep}${appended.join(', ')}`;
    changed = true;
  }
  return { ok: true, attrs: out, changed };
}

// ---------------------------------------------------------------------------
// ready.tsv row rewrite (pure)
// ---------------------------------------------------------------------------

const PARKED_STATUS_RE = /^PARKED-/;

/**
 * The job id a ready.tsv row carries, under every layout restock.py and
 * dispatchd write: a PARKED-* status-first row keeps the job in field 1
 * (PARKED-DEP.lane, PARKED-MERGERATE.lane, PARKED-DEPENDENCY.lane, … —
 * dispatchd's own parked_row test is fields[0].startswith('PARKED-')),
 * every other layout — normal rows and dispatcher-column parked rows —
 * keeps it in field 0. Null for blank or field-less lines.
 */
export function readyRowJobId(fields: readonly string[]): string | null {
  if (fields.length === 0) return null;
  if (PARKED_STATUS_RE.test(fields[0]!)) {
    return fields.length > 1 && fields[1] !== '' ? fields[1]! : null;
  }
  return fields[0] !== '' ? fields[0]! : null;
}

/**
 * The column a row's work-market spec occupies, mirroring
 * work_market.requirements (fields[5] on every dispatchable layout) and
 * restock.py's unpark rebuild (fields[6:] on status-first parked rows):
 * 5 for normal and dispatcher-column rows, 6 when field 0 carries a
 * PARKED-* status. Returns -1 when the row is too short to carry one.
 */
export function readyRowSpecIndex(fields: readonly string[]): number {
  return PARKED_STATUS_RE.test(fields[0] ?? '') ? 6 : 5;
}

/**
 * The row's work-market spec, when the spec column parses as a JSON
 * object — the same position work_market.requirements reads on every
 * layout dispatchd feeds it. A prompt path can never parse as a JSON
 * object, so the check cannot mistake it; a spec that fails to parse is
 * absent evidence, never a guessed one.
 */
export function readyRowSpec(
  fields: readonly string[],
): { index: number; spec: Record<string, unknown> } | null {
  const index = readyRowSpecIndex(fields);
  const raw = fields[index];
  if (raw === undefined || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? { index, spec: parsed } : null;
  } catch {
    return null;
  }
}

/** Spec-derived tier bounds, malformed on any present-but-unknown value. */
export function specTierBounds(spec: Record<string, unknown>): RoutingTierBounds {
  const bounds: RoutingTierBounds = { ...EMPTY_BOUNDS };
  for (const key of ['min_tier', 'max_tier'] as const) {
    const raw = spec[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !TIER_RANK.has(raw)) { bounds.malformed = true; continue; }
    if (key === 'min_tier') bounds.minTier = raw; else bounds.maxTier = raw;
  }
  return bounds;
}

export interface ReadyRowRewrite {
  fields: string[];
  changed: boolean;
  /** True when the row carried a spec field (preferred_lane could be written). */
  hasSpec: boolean;
}

/**
 * Rewrite one ready.tsv row's dispatch-live routing fields: the tier
 * column (field 3 on every layout) and, when a spec field exists, its
 * preferred_lane. The caller has already verified tier bounds across
 * every evidence source; this function only splices values. Spec
 * serialization is compact JSON — work_market.requirements parses it
 * the same either way, and dispatchd re-serializes compactly itself.
 */
export function readyRowWithOverrides(
  fields: readonly string[],
  overrides: RoutingAttrOverrides,
): ReadyRowRewrite | null {
  if (fields.length < 4) return null;
  const out = [...fields];
  let changed = false;
  if (overrides.tier !== undefined && out[3] !== overrides.tier) {
    out[3] = overrides.tier;
    changed = true;
  }
  const specAt = readyRowSpec(fields);
  if (overrides.preferred_lane !== undefined && specAt !== null) {
    const spec = { ...specAt.spec };
    if (spec['preferred_lane'] !== overrides.preferred_lane) {
      spec['preferred_lane'] = overrides.preferred_lane;
      out[specAt.index] = JSON.stringify(spec);
      changed = true;
    }
  }
  return { fields: out, changed, hasSpec: specAt !== null };
}

// ---------------------------------------------------------------------------
// Pass report + plan
// ---------------------------------------------------------------------------

export interface ExperimentRoutingSkipped {
  /** Labeled lines whose ab= names no live-exposure experiment. */
  notLiveExperiment: number;
  /** Labeled lines on live experiments whose kind is not 'routing'. */
  notRoutingKind: number;
  /** Labeled lines missing a complete ab=/arm= pair (half-labeled). */
  unpaired: number;
  /** Labeled lines whose arm= is outside the measured candidate|control vocabulary. */
  armUnusable: number;
  /** Resolved arm digests with no stored document (or an absent store). */
  docMissing: number;
  /** Stored documents whose kind disagrees with the experiment's kind. */
  docKindMismatch: number;
  /** Stored routing documents declaring no queue-attrs contract. */
  noContract: number;
  /** Declared tier outside the job's effective min/max bounds (or bounds unverifiable). */
  outOfBounds: number;
  /** Lines whose override-key attrs already disagree with each other. */
  ambiguousAttr: number;
}

export interface ExperimentRoutingQueueEdit {
  /** 0-based line index in router-queue.md. */
  line: number;
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  /** The complete original line. */
  before: string;
  /** The complete rewritten line. */
  after: string;
}

export interface ExperimentRoutingReadyEdit {
  /** 0-based line index in ready.tsv. */
  line: number;
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  /** The complete original row. */
  before: string;
  /** The complete rewritten row. */
  after: string;
}

export interface ExperimentRoutingEdit {
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  /** The queue line's attrs changed. */
  queue: boolean;
  /** ready.tsv rows rewritten for the job. */
  readyRows: number;
}

export interface ExperimentRoutingPlan {
  /** READY/CLAIMED lines carrying any ab=/arm= token in the queue text. */
  labeledLines: number;
  /** Live-exposure routing experiments the pass could allocate across. */
  liveRoutingExperiments: number;
  /** Labeled lines that resolved to a feasible override set. */
  targets: number;
  /** Targets already compliant on every surface — resolved, nothing to write. */
  compliant: number;
  skipped: ExperimentRoutingSkipped;
  /** Queue lines whose attrs rewrite (bounded by EXPERIMENT_ROUTING_EDIT_MAX jobs). */
  queueEdits: ExperimentRoutingQueueEdit[];
  /** ready.tsv rows whose fields rewrite. */
  readyEdits: ExperimentRoutingReadyEdit[];
  /** Matching ready rows that carried no spec field for preferred_lane. */
  readyRowsWithoutSpec: number;
  /** More targets remained past the edit cap — the next pass continues. */
  truncated: boolean;
  /** Bounded sample of this pass's writes for the report. */
  edits: ExperimentRoutingEdit[];
}

const emptySkipped = (): ExperimentRoutingSkipped => ({
  notLiveExperiment: 0, notRoutingKind: 0, unpaired: 0, armUnusable: 0,
  docMissing: 0, docKindMismatch: 0, noContract: 0, outOfBounds: 0, ambiguousAttr: 0,
});

export interface ExperimentRoutingApplyReport {
  schema: typeof EXPERIMENT_ROUTING_APPLY_SCHEMA;
  /** 'applied' ran the write phase, 'dry-run' resolved without writing, 'not-run' never scanned. */
  state: 'applied' | 'dry-run' | 'not-run';
  /** Why the pass did not scan, when state is 'not-run'. */
  reason?: 'no-routing-experiments' | 'aborted';
  /** True when a write attempt completed both file swaps. */
  applied: boolean;
  attempts: number;
  journalState: ExperimentJournalRead['state'];
  journalPath: string;
  queueState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  queuePath: string;
  readyState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  readyPath: string;
  storeState: PolicyDocumentStoreRead['state'] | 'not-read';
  storeCorrupt: number;
  plan: ExperimentRoutingPlan | null;
  /** Set when the pass could not run to a plan (unreadable inputs, apply failure). */
  error?: string;
}

export interface ExperimentRoutingPlanOptions {
  /** Live-exposure records (canary/expanded) — the same set the stamp allocates across. */
  experiments: readonly ExperimentRecord[];
  /** The queue text as read this attempt (pre-edit snapshot). */
  queueText: string;
  /** The ready.tsv text as read this attempt; '' when the file is absent. */
  readyText: string;
  /** digest → document lookup for the store read this attempt. */
  documents: ReadonlyMap<string, PolicyDocument>;
  /** The store read state — non-'read' leaves every digest unresolved. */
  storeState: PolicyDocumentStoreRead['state'];
}

interface RoutingTarget {
  jobId: string;
  lineIndex: number;
  attrs: string;
  record: ExperimentRecord;
  arm: 'candidate' | 'control';
  policyDigest: string;
  overrides: RoutingAttrOverrides;
}

/**
 * Pure plan over one queue+ready snapshot: resolve every labeled
 * READY/CLAIMED line's arm digest through the document store, check the
 * declared overrides against the job's effective bounds, and emit the
 * queue-attr and ready-row rewrites as before/after pairs — the same
 * shape the stamp's plan.edits carries, so the apply phase splices them
 * onto the same snapshots under the lock. Deterministic: same inputs,
 * same plan.
 */
export function planExperimentRoutingApply(opts: ExperimentRoutingPlanOptions): ExperimentRoutingPlan {
  const routingExperiments = opts.experiments.filter((e) => e.kind === 'routing');
  const byId = new Map(routingExperiments.map((e) => [e.id, e]));
  const plan: ExperimentRoutingPlan = {
    labeledLines: 0,
    liveRoutingExperiments: routingExperiments.length,
    targets: 0,
    compliant: 0,
    skipped: emptySkipped(),
    queueEdits: [],
    readyEdits: [],
    readyRowsWithoutSpec: 0,
    truncated: false,
    edits: [],
  };
  if (routingExperiments.length === 0) return plan;

  // Index ready rows by job id once — parked layouts included.
  const readyRowsByJob = new Map<string, Array<{ index: number; fields: string[]; text: string }>>();
  if (opts.readyText !== '') {
    const rows = opts.readyText.split('\n');
    for (let i = 0; i < rows.length; i++) {
      const text = rows[i]!;
      if (text.trim() === '') continue;
      const fields = text.split('\t');
      const jobId = readyRowJobId(fields);
      if (jobId === null) continue;
      const list = readyRowsByJob.get(jobId) ?? [];
      list.push({ index: i, fields, text });
      readyRowsByJob.set(jobId, list);
    }
  }

  const queueLines = opts.queueText.split('\n');
  const targets: RoutingTarget[] = [];
  for (let i = 0; i < queueLines.length; i++) {
    const line = queueLines[i]!;
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    const attrs = match[5]!;
    const hay = `${attrs})`;
    const ab = AB_ATTR.exec(hay)?.[1] ?? null;
    const armLabel = ARM_ATTR.exec(hay)?.[1] ?? null;
    if (ab === null && armLabel === null) continue;
    plan.labeledLines += 1;
    if (ab === null || armLabel === null) { plan.skipped.unpaired += 1; continue; }
    const record = byId.get(ab);
    if (!record) {
      if (opts.experiments.some((e) => e.id === ab)) plan.skipped.notRoutingKind += 1;
      else plan.skipped.notLiveExperiment += 1;
      continue;
    }
    if (!MEASURED_ARMS.has(armLabel)) { plan.skipped.armUnusable += 1; continue; }
    const arm = armLabel as 'candidate' | 'control';
    const policyDigest = arm === 'candidate' ? record.candidate.policyDigest : record.base.policyDigest;
    const document = opts.storeState === 'read' ? opts.documents.get(policyDigest) : undefined;
    if (opts.storeState !== 'read' || document === undefined) { plan.skipped.docMissing += 1; continue; }
    if (document.kind !== record.kind) { plan.skipped.docKindMismatch += 1; continue; }
    const overrides = routingAttrsForDocument(document);
    if (overrides === null) { plan.skipped.noContract += 1; continue; }
    targets.push({
      jobId: match[4]!, lineIndex: i, attrs, record, arm, policyDigest, overrides,
    });
  }
  plan.targets = targets.length;

  // Feasibility + edits per target, bounded by the per-pass job cap.
  let jobBudget = EXPERIMENT_ROUTING_EDIT_MAX;
  for (const target of targets) {
    if (jobBudget <= 0) { plan.truncated = true; break; }

    // Effective tier bounds: queue attrs plus every parseable ready spec.
    let bounds = queueTierBounds(target.attrs);
    const rows = readyRowsByJob.get(target.jobId) ?? [];
    for (const row of rows) {
      const specAt = readyRowSpec(row.fields);
      if (specAt !== null) bounds = mergeTierBounds(bounds, specTierBounds(specAt.spec));
    }
    const queueRewrite = queueAttrsWithOverrides(target.attrs, target.overrides, bounds);
    if (!queueRewrite.ok) {
      plan.skipped[queueRewrite.reason === 'ambiguous' ? 'ambiguousAttr' : 'outOfBounds'] += 1;
      continue;
    }

    // Ready-row rewrites: tier always lands on field 3; preferred_lane
    // lands only where a spec field exists (spec-less rows receive it
    // through the queue attrs' live re-derivation instead).
    const rowEdits: ExperimentRoutingReadyEdit[] = [];
    for (const row of rows) {
      const rewrite = readyRowWithOverrides(row.fields, target.overrides);
      if (rewrite === null) continue;
      if (target.overrides.preferred_lane !== undefined && !rewrite.hasSpec) {
        plan.readyRowsWithoutSpec += 1;
      }
      if (!rewrite.changed) continue;
      rowEdits.push({
        line: row.index,
        jobId: target.jobId,
        experimentId: target.record.id,
        arm: target.arm,
        policyDigest: target.policyDigest,
        before: row.text,
        after: rewrite.fields.join('\t'),
      });
    }

    const queueChanged = queueRewrite.changed;
    if (!queueChanged && rowEdits.length === 0) {
      plan.compliant += 1;
      continue;
    }
    jobBudget -= 1;

    if (queueChanged) {
      const original = queueLines[target.lineIndex]!;
      const match = ROUTER_LINE.exec(original)!;
      // match[0] ends at the attrs-closing ')': splice the rewritten
      // attrs inside the same parentheses, keep the rest of the line.
      const head = match[0].slice(0, match[0].length - match[5]!.length - 1);
      const after = `${head}${queueRewrite.attrs})`;
      plan.queueEdits.push({
        line: target.lineIndex,
        jobId: target.jobId,
        experimentId: target.record.id,
        arm: target.arm,
        policyDigest: target.policyDigest,
        before: original,
        after: `${after}${original.slice(match[0].length)}`,
      });
    }
    plan.readyEdits.push(...rowEdits);
    if (plan.edits.length < ROUTING_EDIT_SAMPLE) {
      plan.edits.push({
        jobId: target.jobId,
        experimentId: target.record.id,
        arm: target.arm,
        policyDigest: target.policyDigest,
        queue: queueChanged,
        readyRows: rowEdits.length,
      });
    }
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Sync pass
// ---------------------------------------------------------------------------

export interface ExperimentRoutingApplyOptions {
  /** Fleet runs dir (defaultRunsDir()); queue/ready paths derive from it. */
  runsDir?: string;
  /** Test/diagnostic overrides; production resolves them from runsDir. */
  queuePath?: string;
  readyPath?: string;
  journalPath?: string;
  /** Write the rewrites; default is a read-only plan. */
  apply?: boolean;
  maxAttempts?: number;
  signal?: AbortSignal;
}

function routingBase(
  journal: ExperimentJournalRead,
  journalPath: string,
  queuePath: string,
  readyPath: string,
): Omit<ExperimentRoutingApplyReport, 'applied' | 'attempts' | 'plan' | 'state'> {
  return {
    schema: EXPERIMENT_ROUTING_APPLY_SCHEMA,
    journalState: journal.state,
    journalPath,
    queueState: 'not-read',
    queuePath,
    readyState: 'not-read',
    readyPath,
    storeState: 'not-read',
    storeCorrupt: 0,
  };
}

/**
 * One routing-policy pass: verify the journal, fold live exposure, then —
 * per attempt — read the queue, ready.tsv and document store, plan the
 * attr/row rewrites, and (with apply) swap both files under ready.lock,
 * ready.tsv first so the live dispatch surface lands before the queue
 * declaration. Never throws for input problems; they come back as
 * states. A moved file retries up to maxAttempts.
 */
export async function syncExperimentRoutingPolicies(
  opts: ExperimentRoutingApplyOptions = {},
): Promise<ExperimentRoutingApplyReport> {
  const runsDir = opts.runsDir ?? defaultRunsDir();
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
  const readyPath = opts.readyPath ?? join(runsDir, 'queue', 'ready.tsv');
  const journal = readExperimentJournal(journalPath);
  const live = liveExperimentRecords(journal);
  const routingLive = live.filter((r) => r.kind === 'routing').length;
  const base = routingBase(journal, journalPath, queuePath, readyPath);
  if (routingLive === 0) {
    return {
      ...base,
      state: 'not-run',
      ...(journal.state === 'read' ? { reason: 'no-routing-experiments' as const } : {}),
      applied: false,
      attempts: 0,
      plan: null,
    };
  }

  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? EXPERIMENT_ROUTING_MAX_ATTEMPTS));
  let lastPlan: ExperimentRoutingPlan | null = null;
  let queueState: ExperimentRoutingApplyReport['queueState'] = 'not-read';
  let readyState: ExperimentRoutingApplyReport['readyState'] = 'not-read';
  let storeState: ExperimentRoutingApplyReport['storeState'] = 'not-read';
  let storeCorrupt = 0;
  let attempts = 0;
  let applied = false;
  let failure: string | undefined;

  for (let attempt = 0; attempt < maxAttempts && !opts.signal?.aborted; attempt++) {
    attempts = attempt + 1;
    const queue = await readLedgerFile(queuePath, EXPERIMENT_ROUTING_QUEUE_BYTES);
    queueState = queue.state;
    if (queue.state !== 'read') break;
    const ready = await readLedgerFile(readyPath, EXPERIMENT_ROUTING_READY_BYTES);
    readyState = ready.state;
    const store = readPolicyDocumentStore({ dir: dirname(journalPath) });
    storeState = store.state;
    storeCorrupt = store.corrupt;
    const readyText = ready.state === 'read' ? ready.text : '';
    const documents = new Map(
      store.state === 'read' ? store.entries.map((e) => [e.digest, e.document]) : [],
    );
    const plan = planExperimentRoutingApply({
      experiments: live,
      queueText: queue.text,
      readyText,
      documents,
      storeState: store.state,
    });
    lastPlan = plan;
    if (opts.apply !== true || (plan.queueEdits.length === 0 && plan.readyEdits.length === 0)) break;

    // Apply: ready.tsv first (the live dispatch surface), then the queue
    // declaration. Each swap carries its own before-snapshot; a file that
    // moved under the lock throws and the attempt re-reads both — a
    // partial success self-heals on the next attempt or pass.
    try {
      if (plan.readyEdits.length > 0 && ready.state === 'read') {
        const readyLines = ready.text.split('\n');
        for (const edit of plan.readyEdits) readyLines[edit.line] = edit.after;
        const readyAfter = readyLines.join('\n');
        if (readyAfter !== ready.text) replaceQueueText(readyPath, ready.text, readyAfter);
      }
      if (plan.queueEdits.length > 0) {
        const queueLines = queue.text.split('\n');
        for (const edit of plan.queueEdits) queueLines[edit.line] = edit.after;
        const queueAfter = queueLines.join('\n');
        if (queueAfter !== queue.text) replaceQueueText(queuePath, queue.text, queueAfter);
      }
      applied = true;
      break;
    } catch {
      if (attempt + 1 >= maxAttempts) failure = 'queue-changed';
      continue;
    }
  }

  const aborted = opts.signal?.aborted === true;
  const ranOut = lastPlan === null && aborted;
  return {
    ...base,
    state: ranOut ? 'not-run' : opts.apply === true ? 'applied' : 'dry-run',
    ...(ranOut ? { reason: 'aborted' as const } : {}),
    applied,
    attempts,
    queueState,
    readyState,
    storeState,
    storeCorrupt,
    plan: lastPlan,
    ...(failure !== undefined ? { error: failure } : {}),
  };
}
