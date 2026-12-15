/**
 * improve.experiment-policy-apply — the per-job policy consumer the
 * runtime-policy experiment track was missing. experiment-stamp.ts
 * resolves each queued task's arm and stamps `ab=<id> arm=<candidate|
 * control>` onto router-queue.md lines; dispatchd copies the labels onto
 * jobs.jsonl rows; experiment-arms.ts folds them into completedPerArm.
 * But until now NOTHING turned a stamped arm into the behavior the arm
 * names: both arms of a live experiment ran identical policy, so the
 * per-arm outcome tallies expand reads measured task-mix noise rather
 * than a policy effect (experiment-backlog.ts's live-exposure cell names
 * exactly this gap).
 *
 * This pass is the dispatch consumer the stamp labels were missing,
 * serving both per-job kinds:
 *  - 'prompt': resolves each stamped job's arm policyDigest through
 *    the improve.policy-document.v1 store and applies the document's
 *    prompt fragment to the job's dispatch prompt file
 *    (<runsDir>/queue/prompts/<job>.md — the path restock.py generates
 *    and dispatchd reads at claim) BEFORE dispatch commits the job.
 *  - 'routing': resolves the same way and applies the document's lane
 *    hint to the job's preferred_lane surfaces — the router-queue.md
 *    envelope attrs and the ready.tsv spec cell — so the work market's
 *    choose() sees a preferred_lane that actually differs per arm.
 *
 * In both cases the agent then runs behavior that differs per arm, so
 * completedPerArm measures a real policy delta.
 *
 * Scope — live exposure only, per-job kinds only:
 *  - Only records the verified journal holds in canary/expanded (the
 *    liveExperimentRecords fold — the same exposure gate stamping uses)
 *    and only kinds 'prompt' and 'routing' allocate overlays. 'skill'
 *    and 'loop' have no per-job surface at all; those stay journaled
 *    and are counted foreign.
 *  - Only READY/CLAIMED router-queue.md lines carrying the stamp
 *    pass's ab=/arm= labels are candidates — the label is the arm
 *    authority (it is also what the outcome fold tallies by), never
 *    re-derived, so applied behavior always matches measured cohort.
 *  - A job with an execution-or-terminal jobs-ledger row is already
 *    dispatched: its prompt was consumed, so it is skipped exactly like
 *    the stamp pass skips it.
 *
 * Arm semantics — each arm runs ITS OWN resolved policy:
 *  - candidate arm → record.candidate.policyDigest's document;
 *    control arm → record.base.policyDigest's document.
 *  - A digest with no stored document resolves 'default': the arm runs
 *    the incumbent prompt (the dispatch default — the same reading
 *    policyPairAssessment gives 'missing'), so nothing is written.
 *  - A stored document of a different kind is 'mismatch' and a
 *    prompt-kind document whose content is not fragment-shaped is
 *    'invalid' — neither is applied; both are counted, never guessed.
 *  - A store that did not read leaves every digest 'unknown' — nothing
 *    is applied rather than a guessed policy.
 *
 * Prompt-document content contract (defined here, the first consumer):
 *  content is either a bare string or an object with a `fragment`
 *  string field (other fields ignored for forward compatibility). The
 *  fragment is appended once, delimited, at the end of the prompt file:
 *
 *    === EXPERIMENT POLICY ab=<id> arm=<arm> surface=<surface> ===
 *    <fragment>
 *    === END EXPERIMENT POLICY ===
 *
 *  Bounded: fragment ≤ EXPERIMENT_POLICY_FRAGMENT_MAX chars, printable
 *  plus newlines, secret-scrubbed (scrubSecrets is idempotent). The
 *  `ab=<id>` marker makes application idempotent — a file already
 *  carrying this experiment's overlay is never re-appended, and one
 *  job carries at most one overlay (the label vocabulary is
 *  single-valued).
 *
 * Routing-document content contract (defined here, the second
 * consumer): content is either a bare lane string or an object with
 * a `preferred_lane` string field (other fields ignored for forward
 * compatibility). The lane must satisfy the work market's
 * preferred_lane vocabulary and never name a local pin or the
 * no-preference sentinel — 'codex-local', 'omlx' and 'any' resolve
 * 'invalid' rather than stranding a job on a lane dispatchd cannot
 * serve. The hint lands on both surfaces dispatchd's market reads:
 * the router-queue.md envelope gains/replaces `preferred_lane=<lane>`
 * (from_envelope's first-precedence field, so it wins over any
 * lane=/pool= enqueue hint), and a ready.tsv row's spec cell gains
 * the same key (the cell shadows the envelope once restocked). A
 * spec-less ready row resolves its spec from the envelope at pick
 * time, so the envelope edit already covers it; a cell that is not
 * an editable spec object is counted 'invalid', never repaired.
 *
 * Write safety mirrors experiment-stamp.ts: queue and jobs reads go
 * through readLedgerFile/readLedgerTail bounds, prompt paths are
 * constructed as <promptsDir>/<job>.md from ROUTER_LINE ids (no
 * separators possible) and read O_NOFOLLOW, prompt writes are
 * tmp+rename inside the same directory preserving the file's
 * permission bits — dispatchd always sees a complete old or new
 * prompt — and routing surface edits go through replaceQueueText:
 * the dispatcher's ready.lock, a whole-file before-snapshot check and
 * atomic rename, retried like the stamp pass so a concurrent queue or
 * ready.tsv rewrite re-plans against fresh evidence rather than
 * clobbering it. READY (not yet picked) lines usually have no prompt
 * file yet — restock generates it at pick time and this pass
 * re-applies on a later tick, so coverage self-heals; a job that
 * launches between plan and write is an honest miss (noise toward the
 * null, never a fabricated effect).
 *
 * Honesty rules, same as experiment-stamp.ts: the journal is read
 * through readExperimentJournal's verified chain ('missing' means no
 * live exposure; any other non-read state applies nothing); the jobs
 * tail is bounded (ROUTER_OUTCOME_LEDGER_LIMIT) with jobs.truncated
 * reporting the cut; unknown stays unknown — unreadable queue/jobs/
 * prompt files report their state and are never guessed into writes.
 */
import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { readySpecCell } from '../fleet/unfed-market.js';
import { ledgerEventName, ledgerJobId } from '../fleet/empty-cause.js';
import {
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  parseJsonObjectLine,
  readLedgerFile,
  readLedgerTail,
  resolveRouterRunsDir,
  type LedgerTailState,
} from '../router/outcomes.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import { replaceQueueText } from '../queue/dedupe.js';
import { experimentJournalPath, readExperimentJournal, type ExperimentJournalRead, type ExperimentRecord } from './experiments.js';
import { liveExperimentRecords } from './experiment-stamp.js';
import {
  readPolicyDocumentStore,
  type PolicyDocument,
  type PolicyDocumentStoreRead,
} from './policy-documents.js';
import { scrubSecrets } from '../util/scrub.js';

export const EXPERIMENT_POLICY_APPLY_SCHEMA = 'improve.experiment-policy-apply.v1';
export const EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA = 'improve.experiment-policy-apply-plan.v1';
export const EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA = 'improve.experiment-routing-apply-plan.v1';
/** router-queue.md read bound — the same healthy-queue bound experiment-stamp applies. */
export const EXPERIMENT_POLICY_APPLY_QUEUE_BYTES = 32 * 1024 * 1024;
/** ready.tsv read bound — the market's own queue snapshot stays far smaller. */
export const EXPERIMENT_ROUTING_READY_BYTES = 8 * 1024 * 1024;
/** One prompt file's read bound; past it the file is reported, never truncated. */
export const EXPERIMENT_POLICY_PROMPT_FILE_BYTES = 256 * 1024;
/** Char cap for one arm's prompt fragment. */
export const EXPERIMENT_POLICY_FRAGMENT_MAX = 4096;
/** One apply pass writes at most this many prompt files; the next pass continues. */
export const EXPERIMENT_POLICY_APPLY_MAX = 500;
/** One apply pass emits at most this many routing surface edits; the next pass continues. */
export const EXPERIMENT_ROUTING_APPLY_MAX = 500;
/** Queue-rewrite attempts per apply pass before reporting 'queue-changed'. */
export const EXPERIMENT_ROUTING_APPLY_MAX_ATTEMPTS = 4;

/** dispatchd's own loose label reads on attrs+')' — the shape experiment-stamp applies. */
const AB_ATTR = /\bab=(\S+?)[),\s]/;
const ARM_ATTR = /\barm=(\S+?)[),\s]/;

/**
 * jobs.jsonl events that mean the job has been dispatched or resolved —
 * mirrors experiment-stamp.ts's EXECUTED_EVENTS (and experiment-observe's
 * DISPATCHED_EVENTS) so this pass sees the same pre-dispatch boundary.
 */
const EXECUTED_EVENTS: ReadonlySet<string> = new Set([
  'claim',
  'launch',
  'batch_claim',
  'launch_failed',
  'launch_terminal',
  'finish',
  'task_outcome',
  'outcome',
  'publish',
  'claude_recovery',
]);

// ---------------------------------------------------------------------------
// Prompt-fragment extraction — the kind='prompt' content contract
// ---------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The fragment candidate inside a policy document's content: a bare
 * string, or an object carrying a `fragment` string (other fields are
 * ignored so a document can grow placement hints without breaking this
 * consumer). Everything else is not a prompt fragment.
 */
function fragmentCandidate(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (isObj(content) && typeof content['fragment'] === 'string') return content['fragment'];
  return null;
}

/** Printable text plus newlines: every char is >=0x20 (or \n), none is 0x7f. */
function fragmentTextOk(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a) continue;
    if (cp < 0x20 || cp === 0x7f) return false;
  }
  return true;
}

/**
 * Extract the applicable prompt fragment from a stored policy document,
 * or null when the document cannot underwrite one: kind must be 'prompt'
 * (a document of another kind belongs to another surface family), the
 * content must carry fragment-shaped text, and the scrubbed result must
 * be non-empty and within EXPERIMENT_POLICY_FRAGMENT_MAX. Pure and
 * total — every non-answer is null, never a guess.
 */
export function promptPolicyFragment(document: PolicyDocument): string | null {
  if (document.kind !== 'prompt') return null;
  const candidate = fragmentCandidate(document.content);
  if (candidate === null) return null;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.length > EXPERIMENT_POLICY_FRAGMENT_MAX || !fragmentTextOk(trimmed)) {
    return null;
  }
  const scrubbed = scrubSecrets(trimmed).trim();
  return scrubbed.length === 0 ? null : scrubbed;
}

// ---------------------------------------------------------------------------
// Plan — pure overlay decisions over one queue text
// ---------------------------------------------------------------------------

/** How one arm's pinned digest resolves for prompt application. */
export type ExperimentPolicyArmResolution =
  /** Stored prompt document with an applicable fragment — an overlay can apply. */
  | 'fragment'
  /** Digest has no stored document — the arm runs the incumbent prompt (dispatch default). */
  | 'default'
  /** The store did not read — resolution is unknown, nothing applies. */
  | 'unknown'
  /** Stored document names a different experiment kind — not a prompt policy. */
  | 'mismatch'
  /** Stored prompt document whose content is not fragment-shaped. */
  | 'invalid';

export interface ExperimentPolicyOverlay {
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  /** The arm's pinned policyDigest the overlay resolves. */
  policyDigest: string;
  /** The policy document's surface label (identifier-bounded, marker-safe). */
  surface: string;
  /** The scrubbed fragment to append. */
  fragment: string;
  status: 'READY' | 'CLAIMED';
}

export interface ExperimentPolicyApplyCounts {
  /** Queue lines scanned. */
  lines: number;
  /** RUNNING lines carrying ab= labels (never candidates). */
  running: number;
  /** READY/CLAIMED lines carrying an ab= label — the labeled cohort. */
  labeled: number;
  /** Labeled lines whose ab= names no live 'prompt'-kind experiment. */
  foreignExperiment: number;
  /** Labeled lines whose arm= is missing or outside candidate|control. */
  badArm: number;
  /** Labeled jobs the jobs tail proves dispatched or resolved. */
  executed: number;
  /** Jobs whose arm digest has no stored document — incumbent prompt by design. */
  policyDefault: number;
  /** Jobs whose arm digest could not resolve — the store did not read. */
  policyUnknown: number;
  /** Jobs whose arm document is stored under a different experiment kind. */
  policyMismatch: number;
  /** Jobs whose arm document is prompt-kind but not fragment-shaped. */
  policyInvalid: number;
  /** Overlays this plan emits (bounded by EXPERIMENT_POLICY_APPLY_MAX). */
  planned: number;
}

export interface ExperimentPolicyApplyPlan {
  schema: typeof EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA;
  /** Live 'prompt'-kind experiments with their per-arm resolution summary. */
  experiments: Array<{
    id: string;
    state: ExperimentRecord['state'];
    candidatePermille: number;
    base: { policyDigest: string; resolution: ExperimentPolicyArmResolution };
    candidate: { policyDigest: string; resolution: ExperimentPolicyArmResolution };
  }>;
  counts: ExperimentPolicyApplyCounts;
  overlays: ExperimentPolicyOverlay[];
  /** True when eligible overlays remained past EXPERIMENT_POLICY_APPLY_MAX. */
  overlaysTruncated: boolean;
}

/** Per-digest resolution cache entry built once per plan. */
interface DigestResolution {
  resolution: ExperimentPolicyArmResolution;
  fragment: string | null;
  surface: string | null;
}

function resolveDigestForPrompt(store: PolicyDocumentStoreRead, digest: string, cache: Map<string, DigestResolution>): DigestResolution {
  const hit = cache.get(digest);
  if (hit) return hit;
  let out: DigestResolution;
  if (store.state !== 'read') {
    out = { resolution: 'unknown', fragment: null, surface: null };
  } else {
    const entry = store.entries.find((e) => e.digest === digest);
    if (!entry) {
      out = { resolution: 'default', fragment: null, surface: null };
    } else if (entry.document.kind !== 'prompt') {
      out = { resolution: 'mismatch', fragment: null, surface: null };
    } else {
      const fragment = promptPolicyFragment(entry.document);
      out = fragment === null
        ? { resolution: 'invalid', fragment: null, surface: null }
        : { resolution: 'fragment', fragment, surface: entry.document.surface };
    }
  }
  cache.set(digest, out);
  return out;
}

/**
 * Pure overlay plan over one queue text. `experiments` is the verified
 * live-exposure record set (liveExperimentRecords order); only kind
 * 'prompt' records allocate overlays. `executedJobIds` is the set of
 * job ids the jobs tail proves dispatched or resolved.
 * Deterministic: same inputs, same overlays.
 */
export function planExperimentPolicyApply(opts: {
  experiments: readonly ExperimentRecord[];
  queueText: string;
  executedJobIds?: ReadonlySet<string>;
  store: PolicyDocumentStoreRead;
  maxOverlays?: number;
}): ExperimentPolicyApplyPlan {
  const promptExperiments = opts.experiments.filter((r) => r.kind === 'prompt');
  const byId = new Map(promptExperiments.map((r) => [r.id, r]));
  const executed = opts.executedJobIds ?? new Set<string>();
  const maxOverlays = Math.max(0, Math.floor(opts.maxOverlays ?? EXPERIMENT_POLICY_APPLY_MAX));
  const cache = new Map<string, DigestResolution>();
  const counts: ExperimentPolicyApplyCounts = {
    lines: 0, running: 0, labeled: 0, foreignExperiment: 0, badArm: 0, executed: 0,
    policyDefault: 0, policyUnknown: 0, policyMismatch: 0, policyInvalid: 0, planned: 0,
  };
  const overlays: ExperimentPolicyOverlay[] = [];
  const seenJobs = new Set<string>();
  let overlaysTruncated = false;

  const armResolution = (record: ExperimentRecord, arm: 'base' | 'candidate'): { policyDigest: string; resolution: ExperimentPolicyArmResolution } => {
    const policyDigest = arm === 'base' ? record.base.policyDigest : record.candidate.policyDigest;
    return { policyDigest, resolution: resolveDigestForPrompt(opts.store, policyDigest, cache).resolution };
  };

  const lines = opts.queueText.split('\n');
  counts.lines = lines.length;
  for (const line of lines) {
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    const hay = `${match[5]!})`;
    const ab = AB_ATTR.exec(hay);
    if (ab === null) continue;
    if (status === 'RUNNING') { counts.running += 1; continue; }
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    counts.labeled += 1;
    const record = byId.get(ab[1]!);
    if (record === undefined) { counts.foreignExperiment += 1; continue; }
    const armToken = ARM_ATTR.exec(hay)?.[1];
    if (armToken !== 'candidate' && armToken !== 'control') { counts.badArm += 1; continue; }
    const jobId = match[4]!;
    if (executed.has(jobId)) { counts.executed += 1; continue; }
    const arm = armToken;
    const policyDigest = arm === 'candidate' ? record.candidate.policyDigest : record.base.policyDigest;
    const resolved = resolveDigestForPrompt(opts.store, policyDigest, cache);
    if (resolved.resolution === 'unknown') { counts.policyUnknown += 1; continue; }
    if (resolved.resolution === 'default') { counts.policyDefault += 1; continue; }
    if (resolved.resolution === 'mismatch') { counts.policyMismatch += 1; continue; }
    if (resolved.resolution !== 'fragment' || resolved.fragment === null || resolved.surface === null) {
      counts.policyInvalid += 1;
      continue;
    }
    // One overlay per job: the label vocabulary is single-valued, so a
    // second labeled line for the same id (a duplicate row) reuses the
    // first decision rather than double-appending.
    if (seenJobs.has(jobId)) continue;
    seenJobs.add(jobId);
    if (overlays.length < maxOverlays) {
      overlays.push({
        jobId,
        experimentId: record.id,
        arm,
        policyDigest,
        surface: resolved.surface,
        fragment: resolved.fragment,
        status: status as 'READY' | 'CLAIMED',
      });
      counts.planned += 1;
    } else {
      overlaysTruncated = true;
    }
  }

  return {
    schema: EXPERIMENT_POLICY_APPLY_PLAN_SCHEMA,
    experiments: promptExperiments.map((r) => ({
      id: r.id,
      state: r.state,
      candidatePermille: r.allocation.candidatePermille,
      base: armResolution(r, 'base'),
      candidate: armResolution(r, 'candidate'),
    })),
    counts,
    overlays,
    overlaysTruncated,
  };
}

// ---------------------------------------------------------------------------
// Routing consumer — the kind='routing' content contract and surface edits
// ---------------------------------------------------------------------------
//
// A kind='routing' policy document names the lane hint its arm's jobs
// should carry: content is either a bare lane string or an object with a
// `preferred_lane` string field (other fields ignored for forward
// compatibility — e.g. a future weight table can ride beside the hint).
// The hint is applied to BOTH surfaces dispatchd reads a job's spec
// from, so the arm's policy reaches choose() whichever shape the row is
// in when it is picked:
//
//  - router-queue.md envelope attrs: `preferred_lane=<lane>` is written
//    (replacing an existing preferred_lane= attr, else appended). For a
//    ready.tsv row with no spec cell dispatchd derives the spec through
//    work_market.from_envelope, and restock.py derives the spec cell it
//    writes from the same attrs — so the envelope carries the hint for
//    jobs not yet restocked and for every future re-restock.
//  - ready.tsv spec cell (field 6): spec.preferred_lane is set to the
//    lane and the cell re-serialized compactly, mirroring the
//    separators=(",", ":") form dispatchd and restock write. For a
//    6+-field row requirements() reads this cell directly, so the hint
//    applies even when the envelope is never consulted again.
//
// Lane vocabulary mirrors work_market.py: the value must fullmatch
// [a-z][a-z0-9-]* — an invalid value would make requirements() reject
// the whole row (invalid_requirements, job stranded), so it is refused
// here as 'invalid' instead. Two further exclusions keep an experiment
// from pinning work onto capacity-bound local execution: 'codex-local'
// and 'omlx' are the market's local lanes — a preferred_lane naming one
// triggers local_execution_required, which rejects EVERY remote lane,
// so the arm could strand its jobs on a saturated or unhealthy local
// slot; and 'any' is the queue's no-preference sentinel (restock
// normalizes pool=any before writing), not a lane — a document naming
// it is ambiguous about whether it meant "no hint" or "any remote
// lane", so it is refused rather than guessed. Lanes absent from the
// live market view are allowed: choose() records unknown_preference
// for them honestly, and the view is dynamic — this consumer does not
// second-guess lane existence.
//
// Idempotency mirrors the market's own precedence (from_envelope reads
// preferred_lane=, then lane=, then pool=): a surface already carrying
// the arm's lane as its effective preferred_lane needs no edit, so
// re-runs converge to zero writes. Edges the plan cannot cover are
// counted, never guessed: a ready row whose spec cell is absent leaves
// coverage to the envelope (from_envelope fills it at pick time), a
// cell that is not a valid spec object is 'invalid' and left for
// dispatchd's own invalid_requirements handling, and jobs past the
// edit cap are reported truncated for the next pass.

/** Work-market spec cell keys (contrib/mac/work_market.py requirements() `allowed`). */
const ROUTING_SPEC_KEYS: ReadonlySet<string> = new Set([
  'preferred_lane', 'needs', 'min_tier', 'max_tier', 'max_cost_class',
  'data_class', 'work_class', 'repo', 'exclusive', 'priority', 'impact',
]);

/** Lane hints an experiment must never write: local pins and the no-preference sentinel. */
const ROUTING_LANE_DENIED: ReadonlySet<string> = new Set(['codex-local', 'omlx', 'any']);
const ROUTING_LANE_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Extract the applicable lane hint from a stored policy document, or
 * null when it cannot underwrite one: kind must be 'routing', the
 * content must carry lane-shaped text (bare string or
 * {preferred_lane} string), and the value must satisfy the work
 * market's preferred_lane vocabulary without hitting the denied set.
 * Pure and total — every non-answer is null, never a guess.
 */
export function routingPolicyLane(document: PolicyDocument): string | null {
  if (document.kind !== 'routing') return null;
  let candidate: unknown = document.content;
  if (isObj(candidate)) candidate = candidate['preferred_lane'];
  if (typeof candidate !== 'string') return null;
  const lane = candidate.trim();
  if (!ROUTING_LANE_RE.test(lane) || ROUTING_LANE_DENIED.has(lane)) return null;
  return lane;
}

/** How one arm's pinned digest resolves for routing application. */
export type ExperimentRoutingArmResolution =
  /** Stored routing document with an applicable lane — hints can apply. */
  | 'lane'
  /** Digest has no stored document — the arm runs the job's incumbent hint. */
  | 'default'
  /** The store did not read — resolution is unknown, nothing applies. */
  | 'unknown'
  /** Stored document names a different experiment kind — not a routing policy. */
  | 'mismatch'
  /** Stored routing document whose content is not lane-shaped or names a denied lane. */
  | 'invalid';

export interface ExperimentRoutingQueueEdit {
  /** 0-based index into the queue text's split('\n') lines. */
  line: number;
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  /** The lane hint this edit writes. */
  preferredLane: string;
  before: string;
  after: string;
}

export interface ExperimentRoutingReadyEdit {
  line: number;
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  preferredLane: string;
  before: string;
  after: string;
}

export interface ExperimentRoutingApplyCounts {
  lines: number;
  running: number;
  labeled: number;
  foreignExperiment: number;
  badArm: number;
  executed: number;
  policyDefault: number;
  policyUnknown: number;
  policyMismatch: number;
  policyInvalid: number;
  /** Jobs whose arm resolved to an applicable lane hint. */
  resolved: number;
  /** Resolved jobs emitting at least one surface edit. */
  planned: number;
  /** Resolved jobs whose every checked surface already carries the lane. */
  alreadyCovered: number;
  /** Resolved jobs with no pending edit but at least one surface that cannot carry the hint. */
  uncovered: number;
  /** Pending router-queue.md envelope edits emitted. */
  queueEdits: number;
  /** Jobs whose envelope effective preferred_lane already equals the arm's lane. */
  queueAlready: number;
  /** Pending ready.tsv spec-cell edits emitted. */
  readyEdits: number;
  /** Ready rows whose spec cell already carries the arm's lane. */
  readyAlready: number;
  /** Resolved jobs with no matching ready.tsv row (envelope covers the future restock). */
  readyNoRow: number;
  /** Ready rows matching a resolved job whose spec cell is not an editable spec object. */
  readyInvalid: number;
}

export interface ExperimentRoutingApplyPlan {
  schema: typeof EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA;
  experiments: Array<{
    id: string;
    state: ExperimentRecord['state'];
    candidatePermille: number;
    base: { policyDigest: string; resolution: ExperimentRoutingArmResolution };
    candidate: { policyDigest: string; resolution: ExperimentRoutingArmResolution };
  }>;
  counts: ExperimentRoutingApplyCounts;
  queueEdits: ExperimentRoutingQueueEdit[];
  readyEdits: ExperimentRoutingReadyEdit[];
  /** True when eligible edits remained past the edit cap. */
  editsTruncated: boolean;
}

/** Per-digest resolution cache entry built once per plan. */
interface RoutingDigestResolution {
  resolution: ExperimentRoutingArmResolution;
  lane: string | null;
}

function resolveDigestForRouting(store: PolicyDocumentStoreRead, digest: string, cache: Map<string, RoutingDigestResolution>): RoutingDigestResolution {
  const hit = cache.get(digest);
  if (hit) return hit;
  let out: RoutingDigestResolution;
  if (store.state !== 'read') {
    out = { resolution: 'unknown', lane: null };
  } else {
    const entry = store.entries.find((e) => e.digest === digest);
    if (!entry) {
      out = { resolution: 'default', lane: null };
    } else if (entry.document.kind !== 'routing') {
      out = { resolution: 'mismatch', lane: null };
    } else {
      const lane = routingPolicyLane(entry.document);
      out = lane === null
        ? { resolution: 'invalid', lane: null }
        : { resolution: 'lane', lane };
    }
  }
  cache.set(digest, out);
  return out;
}

/** work_market.from_envelope's field() read: first boundary-delimited key=value. */
function envelopeAttr(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|[,;\\s])${name}=([^,;\\s)]+)`).exec(attrs);
  return match === null ? null : match[1]!;
}

/**
 * The lane hint a router-queue.md envelope currently expresses, using
 * from_envelope's precedence (preferred_lane=, then lane=, then pool=).
 * Null means no hint attr — dispatchd's requirements() then defaults
 * the spec's preferred_lane to the row's lane column or None.
 */
function envelopeEffectiveLane(attrs: string): string | null {
  return envelopeAttr(attrs, 'preferred_lane') ?? envelopeAttr(attrs, 'lane') ?? envelopeAttr(attrs, 'pool');
}

/**
 * The attrs string with preferred_lane=<lane> made authoritative:
 * an existing preferred_lane= attr (first boundary match, the one
 * from_envelope reads) has its value replaced; otherwise the attr is
 * appended. lane=/pool= attrs may stay — preferred_lane wins the
 * from_envelope precedence, and they still describe the enqueue hint.
 */
function envelopeWithLane(attrs: string, lane: string): string {
  const replaced = /(^|[,;\s])preferred_lane=[^,;\s)]+/.exec(attrs);
  if (replaced !== null) {
    return `${attrs.slice(0, replaced.index)}${replaced[1]}preferred_lane=${lane}${attrs.slice(replaced.index + replaced[0].length)}`;
  }
  const trimmed = attrs.replace(/[,;\s]+$/, '');
  return trimmed === '' ? `preferred_lane=${lane}` : `${trimmed}, preferred_lane=${lane}`;
}

/**
 * The ready.tsv line's spec cell (field index 5) rewritten with
 * preferred_lane=<lane>. 'absent' when the row carries no spec cell
 * (5-field rows take the hint from the envelope at pick time);
 * 'invalid' when the cell is not an editable spec object —
 * readySpecCell's parse/size bound, not a plain object, or carrying
 * keys outside the work market's allowed set (requirements() would
 * reject the row — this consumer does not repair or extend foreign
 * spec shapes). 'already' when the cell's preferred_lane already is
 * the arm's lane. 'edit' rewrites only the spec cell and preserves a
 * trailing CR like queue/order.ts's steer path.
 */
function readyCellWithLane(line: string, lane: string): { before: string; after: string; state: 'edit' | 'already' | 'absent' | 'invalid' } {
  const fields = line.split('\t');
  if (fields.length < 6) return { before: line, after: line, state: 'absent' };
  const spec = readySpecCell(fields[5]);
  if (spec === null || spec === 'invalid' || Object.keys(spec).some((k) => !ROUTING_SPEC_KEYS.has(k))) {
    return { before: line, after: line, state: 'invalid' };
  }
  if (spec['preferred_lane'] === lane) return { before: line, after: line, state: 'already' };
  spec['preferred_lane'] = lane;
  const cr = fields[5]!.endsWith('\r') ? '\r' : '';
  fields[5] = `${JSON.stringify(spec)}${cr}`;
  return { before: line, after: fields.join('\t'), state: 'edit' };
}

/**
 * Pure routing-hint plan over one queue text plus one ready.tsv text.
 * `experiments` is the verified live-exposure record set
 * (liveExperimentRecords order); only kind 'routing' records allocate
 * hints — 'prompt' jobs are foreign here exactly as routing jobs are
 * foreign to planExperimentPolicyApply. `readyText` null means the
 * ready.tsv read did not happen this pass: envelope edits still plan
 * (they are the durable hint source) but no cell edits or cell tallies
 * are produced. `executedJobIds` is the set of job ids the jobs tail
 * proves dispatched or resolved. Deterministic: same inputs, same
 * edits.
 */
export function planExperimentRoutingApply(opts: {
  experiments: readonly ExperimentRecord[];
  queueText: string;
  readyText?: string | null;
  executedJobIds?: ReadonlySet<string>;
  store: PolicyDocumentStoreRead;
  maxEdits?: number;
}): ExperimentRoutingApplyPlan {
  const routingExperiments = opts.experiments.filter((r) => r.kind === 'routing');
  const byId = new Map(routingExperiments.map((r) => [r.id, r]));
  const executed = opts.executedJobIds ?? new Set<string>();
  const maxEdits = Math.max(0, Math.floor(opts.maxEdits ?? EXPERIMENT_ROUTING_APPLY_MAX));
  const cache = new Map<string, RoutingDigestResolution>();
  const counts: ExperimentRoutingApplyCounts = {
    lines: 0, running: 0, labeled: 0, foreignExperiment: 0, badArm: 0, executed: 0,
    policyDefault: 0, policyUnknown: 0, policyMismatch: 0, policyInvalid: 0,
    resolved: 0, planned: 0, alreadyCovered: 0, uncovered: 0,
    queueEdits: 0, queueAlready: 0, readyEdits: 0, readyAlready: 0, readyNoRow: 0, readyInvalid: 0,
  };
  const queueEdits: ExperimentRoutingQueueEdit[] = [];
  const readyEdits: ExperimentRoutingReadyEdit[] = [];
  const seenJobs = new Set<string>();
  let editsTruncated = false;
  let editBudget = maxEdits;

  const armResolution = (record: ExperimentRecord, arm: 'base' | 'candidate'): { policyDigest: string; resolution: ExperimentRoutingArmResolution } => {
    const policyDigest = arm === 'base' ? record.base.policyDigest : record.candidate.policyDigest;
    return { policyDigest, resolution: resolveDigestForRouting(opts.store, policyDigest, cache).resolution };
  };

  // Pass 1 — queue scan: resolve each stamped job's arm to a lane and
  // remember the line index + attrs for the envelope edit.
  interface ResolvedJob {
    jobId: string;
    experimentId: string;
    arm: 'candidate' | 'control';
    lane: string;
    lineIndex: number;
    queueState: 'edit' | 'already';
    queueAfter: string | null;
    ready: Array<{ line: number; state: 'edit' | 'already' | 'delegated' | 'invalid'; before: string; after: string | null }>;
  }
  const resolvedJobs: ResolvedJob[] = [];
  const jobById = new Map<string, ResolvedJob>();

  const lines = opts.queueText.split('\n');
  counts.lines = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    const hay = `${match[5]!})`;
    const ab = AB_ATTR.exec(hay);
    if (ab === null) continue;
    if (status === 'RUNNING') { counts.running += 1; continue; }
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    counts.labeled += 1;
    const record = byId.get(ab[1]!);
    if (record === undefined) { counts.foreignExperiment += 1; continue; }
    const armToken = ARM_ATTR.exec(hay)?.[1];
    if (armToken !== 'candidate' && armToken !== 'control') { counts.badArm += 1; continue; }
    const jobId = match[4]!;
    if (executed.has(jobId)) { counts.executed += 1; continue; }
    const arm = armToken;
    const policyDigest = arm === 'candidate' ? record.candidate.policyDigest : record.base.policyDigest;
    const resolved = resolveDigestForRouting(opts.store, policyDigest, cache);
    if (resolved.resolution === 'unknown') { counts.policyUnknown += 1; continue; }
    if (resolved.resolution === 'default') { counts.policyDefault += 1; continue; }
    if (resolved.resolution === 'mismatch') { counts.policyMismatch += 1; continue; }
    if (resolved.resolution !== 'lane' || resolved.lane === null) {
      counts.policyInvalid += 1;
      continue;
    }
    // One decision per job: the label vocabulary is single-valued, so a
    // second labeled line for the same id (a duplicate row) reuses the
    // first decision rather than double-emitting surface edits.
    if (seenJobs.has(jobId)) continue;
    seenJobs.add(jobId);
    counts.resolved += 1;
    const attrs = match[5]!;
    const queueAlready = envelopeEffectiveLane(attrs) === resolved.lane;
    // Rebuild the line with the attrs paren swapped: match[0] ends at
    // the attrs close paren, so '(' + attrs + ')' is its tail.
    let queueAfter: string | null = null;
    if (!queueAlready) {
      const full = match[0];
      const head = full.slice(0, full.length - attrs.length - 2);
      const newAttrs = envelopeWithLane(attrs, resolved.lane);
      const newFull = `${head}(${newAttrs})`;
      queueAfter = `${line.slice(0, match.index)}${newFull}${line.slice(match.index + full.length)}`;
    }
    const job: ResolvedJob = {
      jobId, experimentId: record.id, arm, lane: resolved.lane,
      lineIndex: i, queueState: queueAlready ? 'already' : 'edit', queueAfter,
      ready: [],
    };
    resolvedJobs.push(job);
    jobById.set(jobId, job);
  }

  // Pass 2 — ready.tsv scan: match rows to resolved jobs and classify
  // each row's spec cell. Only runs when a ready text was supplied.
  const readyLines = opts.readyText === undefined || opts.readyText === null ? null : opts.readyText.split('\n');
  if (readyLines !== null) {
    for (let i = 0; i < readyLines.length; i += 1) {
      const rline = readyLines[i]!;
      if (rline.trim() === '') continue;
      const fields = rline.split('\t');
      if (fields.length < 5) continue;
      const jobId = fields[0]!;
      const job = jobById.get(jobId);
      if (job === undefined) continue;
      // dispatchd's parked_row(): PARKED- ids and PARKED- lane hints are
      // never launched — leave their cells alone.
      if (jobId.startsWith('PARKED-') || fields[2]!.startsWith('PARKED-')) continue;
      const cell = readyCellWithLane(rline, job.lane);
      // 'absent' means the row has no spec cell: dispatchd derives the
      // spec through from_envelope at pick time, so the envelope edit
      // above already covers it — a delegated surface, not a gap.
      job.ready.push({
        line: i,
        state: cell.state === 'absent' ? 'delegated' : cell.state,
        before: rline,
        after: cell.state === 'edit' ? cell.after : null,
      });
      if (cell.state === 'already') counts.readyAlready += 1;
      else if (cell.state === 'invalid') counts.readyInvalid += 1;
    }
  }

  // Pass 3 — emit bounded edits and job-level tallies. A job counts
  // 'planned' when at least one surface edit was emitted; with none
  // emitted it is 'alreadyCovered' only when every surface already
  // carries the lane (a delegated 5-field row counts covered exactly
  // when the envelope does), else 'uncovered' — an invalid cell or an
  // edit the cap withheld.
  for (const job of resolvedJobs) {
    let emitted = 0;
    const tryEmit = (): boolean => {
      if (editBudget <= 0) { editsTruncated = true; return false; }
      editBudget -= 1;
      return true;
    };
    let queueCovered = job.queueState === 'already';
    if (job.queueState === 'edit' && job.queueAfter !== null) {
      if (tryEmit()) {
        queueEdits.push({
          line: job.lineIndex, jobId: job.jobId, experimentId: job.experimentId, arm: job.arm,
          preferredLane: job.lane, before: lines[job.lineIndex]!, after: job.queueAfter,
        });
        counts.queueEdits += 1;
        emitted += 1;
        queueCovered = true;
      }
    } else {
      counts.queueAlready += 1;
    }
    if (readyLines !== null && job.ready.length === 0) counts.readyNoRow += 1;
    let readyCovered = true;
    for (const row of job.ready) {
      if (row.state === 'edit' && row.after !== null) {
        if (tryEmit()) {
          readyEdits.push({
            line: row.line, jobId: job.jobId, experimentId: job.experimentId, arm: job.arm,
            preferredLane: job.lane, before: row.before, after: row.after,
          });
          counts.readyEdits += 1;
          emitted += 1;
        } else {
          readyCovered = false;
        }
      } else if (row.state === 'invalid' || (row.state === 'delegated' && !queueCovered)) {
        readyCovered = false;
      }
    }
    if (emitted > 0) counts.planned += 1;
    else if (!queueCovered || !readyCovered) counts.uncovered += 1;
    else counts.alreadyCovered += 1;
  }

  return {
    schema: EXPERIMENT_ROUTING_APPLY_PLAN_SCHEMA,
    experiments: routingExperiments.map((r) => ({
      id: r.id,
      state: r.state,
      candidatePermille: r.allocation.candidatePermille,
      base: armResolution(r, 'base'),
      candidate: armResolution(r, 'candidate'),
    })),
    counts,
    queueEdits,
    readyEdits,
    editsTruncated,
  };
}

// ---------------------------------------------------------------------------
// Sync — verified reads, bounded plan, atomic prompt writes
// ---------------------------------------------------------------------------

export interface ExperimentPolicyApplyOptions {
  /** Fleet runs dir (resolveRouterRunsDir()); queue/prompts/metrics paths derive from it. */
  runsDir?: string;
  /** Journal override (default: experimentJournalPath() — $ASHLR_HOME/improve/experiments.jsonl). */
  journalPath?: string;
  /** Test/diagnostic overrides; production resolves them from runsDir/journalPath. */
  queuePath?: string;
  jobsPath?: string;
  promptsDir?: string;
  /** ready.tsv override; production resolves <runsDir>/queue/ready.tsv. */
  readyPath?: string;
  /** Write the planned overlays into prompt files and queue hint surfaces; default is a read-only plan. */
  apply?: boolean;
  maxOverlays?: number;
  /** Cap on routing surface edits per pass (default EXPERIMENT_ROUTING_APPLY_MAX). */
  maxRoutingEdits?: number;
  /** Queue-rewrite attempts for the routing apply (default EXPERIMENT_ROUTING_APPLY_MAX_ATTEMPTS). */
  maxAttempts?: number;
  signal?: AbortSignal;
}

export interface ExperimentPolicyApplyFileCounts {
  /** Prompt files this pass rewrote with an overlay. */
  applied: number;
  /** Prompt files already carrying this experiment's overlay marker. */
  alreadyApplied: number;
  /** Planned jobs with no prompt file (READY-unpicked or cleaned up). */
  promptMissing: number;
  /** Prompt paths that are not readable regular files (absent handled above). */
  promptUnsafe: number;
  /** Prompt files past EXPERIMENT_POLICY_PROMPT_FILE_BYTES. */
  promptTooLarge: number;
  /** tmp+rename writes that failed. */
  writeFailed: number;
}

/** Per-file tallies for the routing consumer's queue-surface writes. */
export interface ExperimentRoutingFileCounts {
  /** Queue-rewrite attempts this pass ran. */
  attempts: number;
  /** router-queue.md rewrites that landed (envelope hint edits). */
  queueWrites: number;
  /** ready.tsv rewrites that landed (spec-cell hint edits). */
  readyWrites: number;
  /** Queue-surface edits the final plan still had pending (cap or failure). */
  pending: number;
  /** replaceQueueText failures across attempts. */
  writeFailed: number;
}

export interface ExperimentPolicyApplyResult {
  schema: typeof EXPERIMENT_POLICY_APPLY_SCHEMA;
  /** True when at least one overlay surface was written this pass (prompt file or queue hint). */
  applied: boolean;
  journalState: ExperimentJournalRead['state'];
  journalPath: string;
  storeState: PolicyDocumentStoreRead['state'];
  storePath: string;
  storeCorrupt: number;
  /** 'not-read' when the pass stopped before touching the file. */
  queueState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  queuePath: string;
  jobsState: LedgerTailState | 'missing' | 'error' | 'not-read';
  jobsPath: string;
  /** The jobs tail hit its byte bound — executed-set coverage is a lower bound. */
  jobsTruncated: boolean;
  /** 'not-read' when the pass stopped before touching ready.tsv or no routing exposure exists. */
  readyState: 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large' | 'error' | 'not-read';
  readyPath: string;
  /** Verified live-exposure experiments of kind 'prompt' — the prompt allocatable set. */
  livePromptExperiments: number;
  /** Verified live-exposure experiments of kind 'routing' — the routing allocatable set. */
  liveRoutingExperiments: number;
  /** All verified live-exposure experiments regardless of kind. */
  liveExperiments: number;
  plan: ExperimentPolicyApplyPlan | null;
  /** Per-file apply tallies; null unless apply:true and a plan ran. */
  files: ExperimentPolicyApplyFileCounts | null;
  routingPlan: ExperimentRoutingApplyPlan | null;
  /** Routing queue-write tallies; null unless apply:true and a routing plan ran. */
  routingFiles: ExperimentRoutingFileCounts | null;
  /** Set when the pass could not run to a plan (unreadable inputs, apply failure). */
  error?: string;
}

function applyBase(
  journal: ExperimentJournalRead,
  journalPath: string,
  store: PolicyDocumentStoreRead,
  queuePath: string,
  jobsPath: string,
  readyPath: string,
  liveExperiments: number,
  livePromptExperiments: number,
  liveRoutingExperiments: number,
): Omit<ExperimentPolicyApplyResult, 'applied' | 'plan' | 'files' | 'routingPlan' | 'routingFiles'> {
  return {
    schema: EXPERIMENT_POLICY_APPLY_SCHEMA,
    journalState: journal.state,
    journalPath,
    storeState: store.state,
    storePath: store.path,
    storeCorrupt: store.corrupt,
    queueState: 'not-read',
    queuePath,
    jobsState: 'not-read',
    jobsPath,
    jobsTruncated: false,
    readyState: 'not-read',
    readyPath,
    livePromptExperiments,
    liveRoutingExperiments,
    liveExperiments,
  };
}

/** The delimited overlay block appended to a prompt file. */
function overlayBlock(overlay: ExperimentPolicyOverlay): string {
  return `\n=== EXPERIMENT POLICY ab=${overlay.experimentId} arm=${overlay.arm} surface=${overlay.surface} ===\n${overlay.fragment}\n=== END EXPERIMENT POLICY ===\n`;
}

/** Idempotency probe: one experiment → at most one overlay per prompt file. */
function hasOverlay(text: string, experimentId: string): boolean {
  // ' arm=' bounds the id so ab=exp-1 never matches ab=exp-10.
  return text.includes(`EXPERIMENT POLICY ab=${experimentId} arm=`);
}

async function applyOverlay(promptPath: string, overlay: ExperimentPolicyOverlay): Promise<'applied' | 'already' | 'missing' | 'unsafe' | 'too-large' | 'failed'> {
  const read = await readLedgerFile(promptPath, EXPERIMENT_POLICY_PROMPT_FILE_BYTES);
  if (read.state === 'missing') return 'missing';
  if (read.state === 'too-large') return 'too-large';
  if (read.state !== 'read') return 'unsafe';
  if (hasOverlay(read.text, overlay.experimentId)) return 'already';
  const base = read.text.endsWith('\n') ? read.text : `${read.text}\n`;
  const next = `${base}${overlayBlock(overlay)}`;
  // tmp+rename in the same directory: dispatchd always sees a complete
  // old or new prompt. Preserve the existing file's permission bits.
  const prior = await stat(promptPath).catch(() => null);
  const mode = prior !== null && prior.isFile() ? prior.mode & 0o777 : 0o600;
  const tmpPath = join(dirname(promptPath), `.${overlay.jobId}.policy-apply.${process.pid}.${Date.now()}.tmp`);
  try {
    const handle = await open(tmpPath, 'w', mode);
    try {
      await handle.writeFile(next);
    } finally {
      await handle.close();
    }
    await rename(tmpPath, promptPath);
    return 'applied';
  } catch {
    await unlink(tmpPath).catch(() => undefined);
    return 'failed';
  }
}

/**
 * One apply pass: verify the journal, fold live exposure, read the
 * policy-document store, then serve both per-job kinds — 'prompt'
 * appends each eligible job's arm fragment to its prompt file and
 * 'routing' writes each eligible job's arm lane hint onto its
 * preferred_lane surfaces. Never throws for input problems; they come
 * back as states. Prompt writes are independent per file; routing
 * writes go through the dispatcher's ready.lock with a before-snapshot
 * check and retry, so a concurrent queue/ready.tsv rewrite re-plans
 * against fresh evidence. Every write is idempotent so the next pass
 * converges.
 */
export async function syncExperimentPolicyApply(opts: ExperimentPolicyApplyOptions = {}): Promise<ExperimentPolicyApplyResult> {
  let runsDir: string;
  try {
    runsDir = resolveRouterRunsDir(opts.runsDir);
  } catch {
    return {
      schema: EXPERIMENT_POLICY_APPLY_SCHEMA,
      applied: false,
      journalState: 'missing',
      journalPath: opts.journalPath ?? experimentJournalPath(),
      storeState: 'missing',
      storePath: '',
      storeCorrupt: 0,
      queueState: 'not-read',
      queuePath: '',
      jobsState: 'not-read',
      jobsPath: '',
      jobsTruncated: false,
      readyState: 'not-read',
      readyPath: '',
      livePromptExperiments: 0,
      liveRoutingExperiments: 0,
      liveExperiments: 0,
      plan: null,
      files: null,
      routingPlan: null,
      routingFiles: null,
      error: 'runs-dir-invalid',
    };
  }
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const storeDir = dirname(journalPath);
  const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
  const jobsPath = opts.jobsPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const promptsDir = opts.promptsDir ?? join(runsDir, 'queue', 'prompts');
  const readyPath = opts.readyPath ?? join(runsDir, 'queue', 'ready.tsv');

  const journal = readExperimentJournal(journalPath);
  const live = liveExperimentRecords(journal);
  const livePromptExperiments = live.filter((r) => r.kind === 'prompt');
  const liveRoutingExperiments = live.filter((r) => r.kind === 'routing');
  const store = readPolicyDocumentStore({ dir: storeDir });
  const base = applyBase(journal, journalPath, store, queuePath, jobsPath, readyPath, live.length, livePromptExperiments.length, liveRoutingExperiments.length);
  if (livePromptExperiments.length + liveRoutingExperiments.length === 0) {
    return { ...base, applied: false, plan: null, files: null, routingPlan: null, routingFiles: null };
  }

  const queue = await readLedgerFile(queuePath, EXPERIMENT_POLICY_APPLY_QUEUE_BYTES);
  const withQueue = { ...base, queueState: queue.state as ExperimentPolicyApplyResult['queueState'] };
  if (queue.state !== 'read') {
    return { ...withQueue, applied: false, plan: null, files: null, routingPlan: null, routingFiles: null };
  }

  // Executed-set: only jobs labeled for a live per-job experiment can
  // produce overlays, so the jobs-tail fold stays bounded to that cohort.
  const livePerJobIds = new Set([...livePromptExperiments, ...liveRoutingExperiments].map((r) => r.id));
  const candidateIds = new Set<string>();
  for (const line of queue.text.split('\n')) {
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    const ab = AB_ATTR.exec(`${match[5]!})`);
    if (ab !== null && livePerJobIds.has(ab[1]!)) candidateIds.add(match[4]!);
  }
  const jobs = await readLedgerTail(jobsPath);
  const jobsTruncated = jobs.state === 'read' ? jobs.truncated : false;
  if (jobs.state !== 'read' && jobs.state !== 'missing') {
    return {
      ...withQueue,
      jobsState: jobs.state,
      jobsTruncated,
      applied: false,
      plan: null,
      files: null,
      routingPlan: null,
      routingFiles: null,
    };
  }
  const executedJobIds = new Set<string>();
  if (jobs.state === 'read' && candidateIds.size > 0) {
    for (const line of jobs.text.split('\n')) {
      if (line.trim() === '') continue;
      const row = parseJsonObjectLine(line);
      if (!row) continue;
      const event = ledgerEventName(row);
      if (event === null || !EXECUTED_EVENTS.has(event)) continue;
      const jobId = ledgerJobId(row);
      if (jobId !== null && candidateIds.has(jobId)) executedJobIds.add(jobId);
    }
  }

  const plan = planExperimentPolicyApply({
    experiments: live,
    queueText: queue.text,
    executedJobIds,
    store,
    ...(opts.maxOverlays !== undefined ? { maxOverlays: opts.maxOverlays } : {}),
  });

  const files: ExperimentPolicyApplyFileCounts = {
    applied: 0, alreadyApplied: 0, promptMissing: 0, promptUnsafe: 0, promptTooLarge: 0, writeFailed: 0,
  };
  let appliedAny = false;
  if (opts.apply === true && plan.overlays.length > 0) {
    // A missing prompts dir makes every overlay 'missing' anyway; create
    // it best-effort so a fresh runs dir can still take writes.
    await mkdir(promptsDir, { recursive: true }).catch(() => undefined);
    for (const overlay of plan.overlays) {
      if (opts.signal?.aborted) break;
      const outcome = await applyOverlay(join(promptsDir, `${overlay.jobId}.md`), overlay);
      if (outcome === 'applied') { files.applied += 1; appliedAny = true; }
      else if (outcome === 'already') files.alreadyApplied += 1;
      else if (outcome === 'missing') files.promptMissing += 1;
      else if (outcome === 'too-large') files.promptTooLarge += 1;
      else if (outcome === 'unsafe') files.promptUnsafe += 1;
      else files.writeFailed += 1;
    }
  }

  // Routing consumer: 'routing'-kind live exposure gets the same
  // verified reads plus ready.tsv, then either a read-only plan or the
  // locked queue-surface rewrite loop. A missing ready.tsv reads as
  // zero rows — every resolved job is then envelope-covered; an
  // unreadable one stays unknown (readyText null) and only envelope
  // edits plan.
  let readyState: ExperimentPolicyApplyResult['readyState'] = 'not-read';
  let routingPlan: ExperimentRoutingApplyPlan | null = null;
  let routingFiles: ExperimentRoutingFileCounts | null = null;
  if (liveRoutingExperiments.length > 0) {
    const maxRoutingEdits = Math.max(0, Math.floor(opts.maxRoutingEdits ?? EXPERIMENT_ROUTING_APPLY_MAX));
    if (opts.apply === true) {
      const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? EXPERIMENT_ROUTING_APPLY_MAX_ATTEMPTS));
      const tallies: ExperimentRoutingFileCounts = { attempts: 0, queueWrites: 0, readyWrites: 0, pending: 0, writeFailed: 0 };
      let failure: string | undefined;
      // Edits the last plan emitted that no attempt landed — a successful
      // pass zeroes it, a failed write leaves its surface's edits
      // outstanding, and a mid-loop abort keeps the last honest count.
      // Edits the per-pass cap withheld never entered the plan's edit
      // lists; the plan's own editsTruncated flag reports that remainder.
      let pendingEdits = 0;
      for (let attempt = 0; attempt < maxAttempts && !opts.signal?.aborted; attempt += 1) {
        tallies.attempts = attempt + 1;
        const q = await readLedgerFile(queuePath, EXPERIMENT_POLICY_APPLY_QUEUE_BYTES);
        if (q.state !== 'read') { failure = 'queue-unreadable'; break; }
        const r = await readLedgerFile(readyPath, EXPERIMENT_ROUTING_READY_BYTES);
        readyState = r.state as ExperimentPolicyApplyResult['readyState'];
        if (r.state !== 'read' && r.state !== 'missing') { failure = 'ready-unreadable'; break; }
        const j = await readLedgerTail(jobsPath);
        if (j.state !== 'read' && j.state !== 'missing') { failure = 'jobs-unreadable'; break; }
        // Rebuild the executed set against this attempt's fresh queue
        // snapshot — the same bounded fold the dry path ran once.
        const routingIds = new Set(liveRoutingExperiments.map((e) => e.id));
        const ids = new Set<string>();
        for (const line of q.text.split('\n')) {
          const match = ROUTER_LINE.exec(line);
          if (!match) continue;
          const status = match[2]!.toUpperCase();
          if (status !== 'READY' && status !== 'CLAIMED') continue;
          const ab = AB_ATTR.exec(`${match[5]!})`);
          if (ab !== null && routingIds.has(ab[1]!)) ids.add(match[4]!);
        }
        const executed = new Set<string>();
        if (j.state === 'read' && ids.size > 0) {
          for (const line of j.text.split('\n')) {
            if (line.trim() === '') continue;
            const row = parseJsonObjectLine(line);
            if (!row) continue;
            const event = ledgerEventName(row);
            if (event === null || !EXECUTED_EVENTS.has(event)) continue;
            const jobId = ledgerJobId(row);
            if (jobId !== null && ids.has(jobId)) executed.add(jobId);
          }
        }
        const attemptPlan = planExperimentRoutingApply({
          experiments: live,
          queueText: q.text,
          readyText: r.state === 'read' ? r.text : r.state === 'missing' ? '' : null,
          executedJobIds: executed,
          store,
          maxEdits: maxRoutingEdits,
        });
        routingPlan = attemptPlan;
        const planEdits = attemptPlan.queueEdits.length + attemptPlan.readyEdits.length;
        if (planEdits === 0) { pendingEdits = 0; break; }
        const queueLines = q.text.split('\n');
        for (const edit of attemptPlan.queueEdits) queueLines[edit.line] = edit.after;
        const readyText = r.state === 'read' ? r.text : null;
        const readyLines = readyText === null ? null : readyText.split('\n');
        // The two surfaces write independently: a stale snapshot on one
        // file must not hold back edits the other can still land.
        let landed = 0;
        let writeFailed = false;
        if (attemptPlan.queueEdits.length > 0) {
          try {
            replaceQueueText(queuePath, q.text, queueLines.join('\n'));
            tallies.queueWrites += 1;
            appliedAny = true;
            landed += attemptPlan.queueEdits.length;
          } catch {
            tallies.writeFailed += 1;
            writeFailed = true;
          }
        }
        if (readyText !== null && readyLines !== null && attemptPlan.readyEdits.length > 0) {
          try {
            for (const edit of attemptPlan.readyEdits) readyLines[edit.line] = edit.after;
            replaceQueueText(readyPath, readyText, readyLines.join('\n'));
            tallies.readyWrites += 1;
            appliedAny = true;
            landed += attemptPlan.readyEdits.length;
          } catch {
            tallies.writeFailed += 1;
            writeFailed = true;
          }
        }
        pendingEdits = planEdits - landed;
        if (!writeFailed) break;
        if (attempt + 1 >= maxAttempts) failure = 'queue-changed';
      }
      tallies.pending = pendingEdits;
      routingFiles = tallies;
      if (failure !== undefined) {
        return {
          ...withQueue,
          jobsState: jobs.state === 'missing' ? 'missing' : 'read',
          jobsTruncated,
          readyState,
          applied: appliedAny,
          plan,
          files: opts.apply === true ? files : null,
          routingPlan,
          routingFiles,
          error: failure,
        };
      }
    } else {
      const ready = await readLedgerFile(readyPath, EXPERIMENT_ROUTING_READY_BYTES);
      readyState = ready.state as ExperimentPolicyApplyResult['readyState'];
      routingPlan = planExperimentRoutingApply({
        experiments: live,
        queueText: queue.text,
        readyText: ready.state === 'read' ? ready.text : ready.state === 'missing' ? '' : null,
        executedJobIds,
        store,
        maxEdits: maxRoutingEdits,
      });
    }
  }

  return {
    ...withQueue,
    jobsState: jobs.state === 'missing' ? 'missing' : 'read',
    jobsTruncated,
    readyState,
    applied: appliedAny,
    plan,
    files: opts.apply === true ? files : null,
    routingPlan,
    routingFiles,
  };
}
