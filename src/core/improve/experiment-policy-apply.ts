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
 * This pass is the first dispatch consumer: for experiments whose kind
 * is 'prompt' it resolves each stamped job's arm policyDigest through
 * the improve.policy-document.v1 store and applies the document's
 * prompt fragment to the job's dispatch prompt file
 * (<runsDir>/queue/prompts/<job>.md — the path restock.py generates and
 * dispatchd reads at claim) BEFORE dispatch commits the job. The agent
 * then runs a prompt that actually differs per arm, so completedPerArm
 * measures a real policy delta.
 *
 * Scope — 'prompt' kind only, live exposure only:
 *  - Only records the verified journal holds in canary/expanded (the
 *    liveExperimentRecords fold — the same exposure gate stamping uses)
 *    and only kind 'prompt' allocate overlays. 'routing' policy
 *    application needs a dispatch-side lane decision consumer
 *    (contrib/mac, Security-pinned) and 'skill'/'loop' have no per-job
 *    surface at all; those stay journaled and are counted foreign.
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
 * Write safety mirrors experiment-stamp.ts: queue and jobs reads go
 * through readLedgerFile/readLedgerTail bounds, prompt paths are
 * constructed as <promptsDir>/<job>.md from ROUTER_LINE ids (no
 * separators possible) and read O_NOFOLLOW, and writes are tmp+rename
 * inside the same directory preserving the file's permission bits —
 * dispatchd always sees a complete old or new prompt. READY (not yet
 * picked) lines usually have no prompt file yet — restock generates it
 * at pick time and this pass re-applies on a later tick, so coverage
 * self-heals; a job that launches between plan and write is an honest
 * miss (noise toward the null, never a fabricated effect).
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
/** router-queue.md read bound — the same healthy-queue bound experiment-stamp applies. */
export const EXPERIMENT_POLICY_APPLY_QUEUE_BYTES = 32 * 1024 * 1024;
/** One prompt file's read bound; past it the file is reported, never truncated. */
export const EXPERIMENT_POLICY_PROMPT_FILE_BYTES = 256 * 1024;
/** Char cap for one arm's prompt fragment. */
export const EXPERIMENT_POLICY_FRAGMENT_MAX = 4096;
/** One apply pass writes at most this many prompt files; the next pass continues. */
export const EXPERIMENT_POLICY_APPLY_MAX = 500;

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
  /** Write the planned overlays into prompt files; default is a read-only plan. */
  apply?: boolean;
  maxOverlays?: number;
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

export interface ExperimentPolicyApplyResult {
  schema: typeof EXPERIMENT_POLICY_APPLY_SCHEMA;
  /** True when at least one prompt file was rewritten this pass. */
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
  /** Verified live-exposure experiments of kind 'prompt' — the only allocatable set. */
  livePromptExperiments: number;
  /** All verified live-exposure experiments regardless of kind. */
  liveExperiments: number;
  plan: ExperimentPolicyApplyPlan | null;
  /** Per-file apply tallies; null unless apply:true and a plan ran. */
  files: ExperimentPolicyApplyFileCounts | null;
  /** Set when the pass could not run to a plan (unreadable inputs, apply failure). */
  error?: string;
}

function applyBase(
  journal: ExperimentJournalRead,
  journalPath: string,
  store: PolicyDocumentStoreRead,
  queuePath: string,
  jobsPath: string,
  liveExperiments: number,
  livePromptExperiments: number,
): Omit<ExperimentPolicyApplyResult, 'applied' | 'plan' | 'files'> {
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
    livePromptExperiments,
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
 * policy-document store, then — per plan — append each eligible job's
 * arm fragment to its prompt file. Never throws for input problems;
 * they come back as states. Overlay writes are independent: one file's
 * failure never blinds the rest, and every write is idempotent so the
 * next pass converges.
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
      livePromptExperiments: 0,
      liveExperiments: 0,
      plan: null,
      files: null,
      error: 'runs-dir-invalid',
    };
  }
  const journalPath = opts.journalPath ?? experimentJournalPath();
  const storeDir = dirname(journalPath);
  const queuePath = opts.queuePath ?? join(runsDir, 'queue', 'router-queue.md');
  const jobsPath = opts.jobsPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const promptsDir = opts.promptsDir ?? join(runsDir, 'queue', 'prompts');

  const journal = readExperimentJournal(journalPath);
  const live = liveExperimentRecords(journal);
  const livePromptExperiments = live.filter((r) => r.kind === 'prompt');
  const store = readPolicyDocumentStore({ dir: storeDir });
  const base = applyBase(journal, journalPath, store, queuePath, jobsPath, live.length, livePromptExperiments.length);
  if (livePromptExperiments.length === 0) {
    return { ...base, applied: false, plan: null, files: null };
  }

  const queue = await readLedgerFile(queuePath, EXPERIMENT_POLICY_APPLY_QUEUE_BYTES);
  const withQueue = { ...base, queueState: queue.state as ExperimentPolicyApplyResult['queueState'] };
  if (queue.state !== 'read') {
    return { ...withQueue, applied: false, plan: null, files: null };
  }

  // Executed-set: only jobs labeled for a live prompt experiment can
  // produce overlays, so the jobs-tail fold stays bounded to that cohort.
  const livePromptIds = new Set(livePromptExperiments.map((r) => r.id));
  const candidateIds = new Set<string>();
  for (const line of queue.text.split('\n')) {
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    const ab = AB_ATTR.exec(`${match[5]!})`);
    if (ab !== null && livePromptIds.has(ab[1]!)) candidateIds.add(match[4]!);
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

  return {
    ...withQueue,
    jobsState: jobs.state === 'missing' ? 'missing' : 'read',
    jobsTruncated,
    applied: appliedAny,
    plan,
    files: opts.apply === true ? files : null,
  };
}
