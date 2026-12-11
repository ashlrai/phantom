/**
 * improve.experiment-policy-apply — the first per-kind dispatch consumer
 * for improve.experiment.v1 policy digests.
 *
 * experiments.ts journals the state machine, activation.ts assigns the
 * deterministic arm, experiment-stamp.ts writes the `ab=<id> arm=<arm>`
 * labels onto router-queue.md, and policy-documents.ts binds each arm's
 * policyDigest to canonical document content. What none of them did —
 * the gap experiment-backlog.ts names verbatim ("the record's
 * candidate/base policyDigest … still reach no behavior a job runs …
 * both arms still run identical policy and completedPerArm measures
 * task-mix noise rather than a policy effect") — is turn a resolved
 * document into the behavior the dispatched job actually runs. This
 * module is that consumer for `kind: 'prompt'` experiments; routing,
 * skill and loop kinds still have no dispatch surface and get no
 * intents.
 *
 * The application surface is the job's prompt file,
 * `queue/prompts/<job>.md` — the exact bytes dispatchd pipes to the
 * agent (restock.py's prompt_body regenerates the file from the queue
 * line on a re-pick, and requeue_member restores the claim-time
 * snapshot, so the file is the authoritative pre-dispatch prompt).
 * A prompt-kind policy document's `content` must be an object carrying
 * a `fragment` string; the fragment is applied as one marked section:
 *
 *   <!-- ashlar:experiment-policy v1 id="<exp>" arm="<arm>"
 *        digest="<policyDigest>" surface="<surface>" -->
 *   <fragment text>
 *   <!-- /ashlar:experiment-policy -->
 *
 * Reconciliation, not one-shot stamping: every pass recomputes the
 * desired section for every READY/CLAIMED line carrying a complete
 * ab=/arm= pair that names a LIVE (canary/expanded) prompt-kind
 * experiment, then makes the prompt file match — append/replace the
 * section, or remove it when the arm's digest resolves to no applicable
 * fragment. Idempotent by construction: desired text is a pure function
 * of (prompt content, arm resolution), so an unchanged file is never
 * rewritten and a restock-regenerated prompt is repaired on the next
 * pass.
 *
 * Per-arm independence: each arm resolves its own policyDigest. An arm
 * whose digest is missing from the store, resolves to a non-prompt
 * document, or carries malformed content runs the job's prompt
 * unmodified — for a prompt experiment the unmodified prompt IS the
 * incumbent/base behavior (the store's documents are overlays; absence
 * of an overlay is the incumbent). `phm improve experiment policy
 * resolve` reports the same per-arm resolution state this consumer
 * acts on, so an operator sees 'missing' before wondering why an arm
 * shows no delta.
 *
 * Sticky allocation, same rule as the labels: only live-exposure
 * experiments are reconciled. A job stamped while its experiment was
 * live keeps the arm policy it was allocated — the section is part of
 * the allocation, exactly like the ab=/arm= label that is never
 * rewritten when the experiment leaves canary/expanded. Containment
 * stops NEW arm allocation (new labels and new sections); the already
 * allocated cohort drains under its assigned arm, which is also what
 * the outcome fold counts. Recalling allocated work would need label
 * semantics this plane deliberately does not have.
 *
 * Honesty rules, same as the rest of the improve plane:
 *  - Fail-closed reads. The policy store must verify ('read' or the
 *    honest-empty 'missing'); an unreadable/oversized store produces
 *    no intents and touches no prompt — unverifiable policy never
 *    mutates behavior. A missing store reads as zero documents, so
 *    every arm resolves 'missing' and stale sections are stripped:
 *    policy that cannot be resolved to a stored document does not stay
 *    applied.
 *  - Bounded everywhere. Prompt reads are capped
 *    (EXPERIMENT_POLICY_PROMPT_MAX_BYTES), fragments at
 *    PROMPT_POLICY_FRAGMENT_MAX_BYTES, inspections per pass at
 *    EXPERIMENT_POLICY_INSPECT_MAX and writes at
 *    EXPERIMENT_POLICY_WRITE_MAX — past them the pass reports
 *    truncation and the next pass continues in queue order.
 *  - Atomic per file. Writes go to a sibling temp file (O_EXCL,
 *    O_NOFOLLOW, 0600) then rename over the target, so dispatchd never
 *    reads a torn prompt; a symlinked or non-regular target is refused,
 *    never followed. No ready.lock is needed — each prompt file is
 *    independent and the rename is the commit point.
 *  - No fabrication. A fragment containing the section markers is
 *    refused at resolution (it could forge or truncate the marked
 *    block); control characters other than newline/tab are refused.
 *    Lines whose labels are partial, name a dead/unknown experiment,
 *    name a non-prompt kind, or carry an arm outside candidate|control
 *    are left byte-identical — foreign label evidence is never
 *    reinterpreted.
 *  - Read-mostly. The only writes are prompt files whose content
 *    differs from the desired state; the queue itself is untouched
 *    here (experiment-stamp.ts owns router-queue.md).
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { ROUTER_LINE } from '../queue/supersede.js';
import type { ExperimentRecord } from './experiments.js';
import type { PolicyDocumentStoreRead } from './policy-documents.js';

/** The marker token every applied section carries; fragments may never contain it. */
export const EXPERIMENT_POLICY_MARKER = 'ashlar:experiment-policy';
/** Whole-file bound for one prompt read; past it the file is reported, never truncated. */
export const EXPERIMENT_POLICY_PROMPT_MAX_BYTES = 256 * 1024;
/** Canonical-JSON byte cap on a fragment before it may enter a prompt. */
export const PROMPT_POLICY_FRAGMENT_MAX_BYTES = 16 * 1024;
/** Prompt files inspected per reconcile pass. */
export const EXPERIMENT_POLICY_INSPECT_MAX = 2000;
/** Prompt files rewritten per reconcile pass; the rest defer to the next pass. */
export const EXPERIMENT_POLICY_WRITE_MAX = 200;

/** dispatchd's own loose label read, applied to attrs + ')' exactly as metric() does. */
const AB_ATTR = /\bab=(\S+?)[),\s]/;
const ARM_ATTR = /\barm=(\S+?)[),\s]/;

const OPEN_RE = /<!-- ashlar:experiment-policy[^\n]*-->/g;
const SECTION_RE = /<!-- ashlar:experiment-policy[^\n]*-->\n[\s\S]*?<!-- \/ashlar:experiment-policy -->\n?/g;

// ---------------------------------------------------------------------------
// Fragment extraction (pure)
// ---------------------------------------------------------------------------

/** Printable prompt-fragment text: any length within the byte cap, \n and \t allowed, no other control characters, never the marker. */
function validFragmentText(fragment: string): boolean {
  if (Buffer.byteLength(fragment, 'utf8') > PROMPT_POLICY_FRAGMENT_MAX_BYTES) return false;
  if (fragment.includes(EXPERIMENT_POLICY_MARKER)) return false;
  for (const ch of fragment) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a || cp === 0x09) continue;
    if (cp < 0x20 || cp === 0x7f) return false;
  }
  return true;
}

export type PromptPolicyFragment =
  | { ok: true; fragment: string }
  | { ok: false; reason: 'wrong-kind' | 'invalid-content' };

/**
 * The prompt-kind content contract: `content` must be an object with a
 * `fragment` string ('' is a valid explicit no-overlay). Every other
 * shape is invalid-content — the consumer never guesses at payload
 * structure it was not told.
 */
export function promptPolicyFragment(
  document: { kind: string; content: unknown },
): PromptPolicyFragment {
  if (document.kind !== 'prompt') return { ok: false, reason: 'wrong-kind' };
  const content = document.content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    return { ok: false, reason: 'invalid-content' };
  }
  const fragment = (content as Record<string, unknown>)['fragment'];
  if (typeof fragment !== 'string' || !validFragmentText(fragment)) {
    return { ok: false, reason: 'invalid-content' };
  }
  return { ok: true, fragment };
}

// ---------------------------------------------------------------------------
// Arm resolution (pure over a verified store read)
// ---------------------------------------------------------------------------

export type ArmPolicyResolution = 'stored' | 'missing' | 'wrong-kind' | 'invalid-content';

export interface ResolvedArmPolicy {
  policyDigest: string;
  resolution: ArmPolicyResolution;
  /** The validated fragment; non-null only when resolution is 'stored' ('' = explicit no-overlay). */
  fragment: string | null;
  surface: string | null;
  revision: string | null;
}

function resolveDigest(
  byDigest: ReadonlyMap<string, { kind: string; surface: string; revision: string; content: unknown }>,
  policyDigest: string,
): ResolvedArmPolicy {
  const base = { policyDigest, fragment: null, surface: null, revision: null };
  const doc = byDigest.get(policyDigest);
  if (!doc) return { ...base, resolution: 'missing' };
  const frag = promptPolicyFragment(doc);
  if (!frag.ok) {
    return { ...base, resolution: frag.reason, surface: doc.surface, revision: doc.revision };
  }
  return { ...base, resolution: 'stored', fragment: frag.fragment, surface: doc.surface, revision: doc.revision };
}

export interface ExperimentArmPolicies {
  base: ResolvedArmPolicy;
  candidate: ResolvedArmPolicy;
}

export type ArmPolicyMap = ReadonlyMap<string, ExperimentArmPolicies>;

/**
 * Resolve every prompt-kind record's base and candidate digests against
 * the verified store read, once per pass. A store that did not read
 * ('unreadable', 'not-file', 'too-large') yields an EMPTY map — no
 * experiment gets an arm policy, so no intent is produced and no prompt
 * is touched: unverifiable policy never mutates behavior. 'missing' is
 * the honest-empty store (zero documents) and resolves every digest
 * 'missing', which strips stale sections — applied policy that no
 * longer resolves to a stored document does not stay applied.
 */
export function armPoliciesForRecords(
  records: readonly ExperimentRecord[],
  store: PolicyDocumentStoreRead,
): ArmPolicyMap {
  const out = new Map<string, ExperimentArmPolicies>();
  if (store.state !== 'read' && store.state !== 'missing') return out;
  const byDigest = new Map(store.entries.map((e) => [e.digest, e.document]));
  for (const record of records) {
    if (record.kind !== 'prompt') continue;
    out.set(record.id, {
      base: resolveDigest(byDigest, record.base.policyDigest),
      candidate: resolveDigest(byDigest, record.candidate.policyDigest),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Section text (pure)
// ---------------------------------------------------------------------------

/** One marked section's exact bytes; every interpolated value is marker-safe by schema. */
export function policySectionText(opts: {
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  surface: string | null;
  fragment: string;
}): string {
  const surface = opts.surface ?? 'none';
  return `<!-- ${EXPERIMENT_POLICY_MARKER} v1 id="${opts.experimentId}" arm="${opts.arm}" ` +
    `digest="${opts.policyDigest}" surface="${surface}" -->\n${opts.fragment}\n<!-- /${EXPERIMENT_POLICY_MARKER} -->`;
}

/**
 * Remove every experiment-policy section: complete open→close blocks
 * first, then any orphaned open marker through end-of-file (a torn
 * section's tail is indistinguishable from fragment text and is dropped
 * with it — sections are only ever written whole and atomically).
 */
export function stripPolicySections(text: string): string {
  const stripped = text.replace(SECTION_RE, '');
  OPEN_RE.lastIndex = 0;
  const orphan = OPEN_RE.exec(stripped);
  if (orphan) return stripped.slice(0, orphan.index);
  return stripped;
}

/**
 * The desired prompt text for one intent: the current prompt with all
 * experiment-policy sections removed, plus the desired section appended
 * (null section → none). Trailing whitespace is normalized so the
 * result is a fixed point — reconciling twice writes once.
 */
export function desiredPolicyPrompt(current: string, section: string | null): string {
  const head = stripPolicySections(current).replace(/\s+$/, '');
  if (section === null) return head === '' ? '' : `${head}\n`;
  return `${head === '' ? '' : `${head}\n\n`}${section}\n`;
}

// ---------------------------------------------------------------------------
// Intent planning (pure over queue text + resolved arm policies)
// ---------------------------------------------------------------------------

export interface ExperimentPolicyIntent {
  /** 0-based line index in router-queue.md. */
  line: number;
  jobId: string;
  experimentId: string;
  kind: 'prompt';
  arm: 'candidate' | 'control';
  /** The desired marked section, or null to ensure no section is present. */
  section: string | null;
  resolution: ArmPolicyResolution;
  policyDigest: string;
  surface: string | null;
}

export interface PolicyApplyCounts {
  /** READY/CLAIMED lines carrying any ab=/arm= token. */
  labeled: number;
  /** Of those, complete pairs naming a live prompt-kind experiment — intent candidates. */
  eligible: number;
  /** Labeled lines whose ab= names no live experiment (dead, foreign or unknown) — untouched. */
  notLive: number;
  /** Live-experiment labels whose kind has no prompt consumer yet — untouched. */
  otherKind: number;
  /** Partial label pairs (ab without arm or arm without ab) — foreign evidence, untouched. */
  partial: number;
  /** arm= values outside candidate|control — untouched. */
  badArm: number;
}

export interface PolicyApplyPlan {
  intents: ExperimentPolicyIntent[];
  counts: PolicyApplyCounts;
  /** True when eligible lines remained past the inspect cap. */
  truncated: boolean;
}

/**
 * Plan the desired prompt section for every dispatchable line whose
 * labels name a live prompt-kind experiment. Pure: same queue text,
 * records and arm policies always produce the same intents. Lines for
 * dead experiments are deliberately absent — their allocated sections
 * are sticky like their labels.
 */
export function planPolicyApply(opts: {
  queueText: string;
  experiments: readonly ExperimentRecord[];
  armPolicies: ArmPolicyMap;
  inspectMax?: number;
}): PolicyApplyPlan {
  const byId = new Map(opts.experiments.map((r) => [r.id, r]));
  const inspectMax = Math.max(0, Math.floor(opts.inspectMax ?? EXPERIMENT_POLICY_INSPECT_MAX));
  const counts: PolicyApplyCounts = {
    labeled: 0, eligible: 0, notLive: 0, otherKind: 0, partial: 0, badArm: 0,
  };
  const intents: ExperimentPolicyIntent[] = [];
  let truncated = false;
  const lines = opts.queueText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const match = ROUTER_LINE.exec(lines[i]!);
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
    if (record.kind !== 'prompt' || !opts.armPolicies.has(ab)) { counts.otherKind += 1; continue; }
    if (arm !== 'candidate' && arm !== 'control') { counts.badArm += 1; continue; }
    counts.eligible += 1;
    if (intents.length >= inspectMax) { truncated = true; continue; }
    const policy = opts.armPolicies.get(ab)!;
    const resolved = arm === 'candidate' ? policy.candidate : policy.base;
    const section = resolved.resolution === 'stored' && resolved.fragment !== null && resolved.fragment !== ''
      ? policySectionText({
          experimentId: ab, arm, policyDigest: resolved.policyDigest,
          surface: resolved.surface, fragment: resolved.fragment,
        })
      : null;
    intents.push({
      line: i, jobId: match[4]!, experimentId: ab, kind: 'prompt', arm,
      section, resolution: resolved.resolution,
      policyDigest: resolved.policyDigest, surface: resolved.surface,
    });
  }
  return { intents, counts, truncated };
}

// ---------------------------------------------------------------------------
// File reconcile (bounded, atomic, honest states)
// ---------------------------------------------------------------------------

export interface PolicyReconcileSummary {
  /** Intents examined this pass (capped by inspectMax). */
  inspected: number;
  /** Prompt files rewritten with a section this pass. */
  applied: number;
  /** Prompt files rewritten with the section removed this pass. */
  stripped: number;
  /** Files already matching the desired state. */
  unchanged: number;
  /** Labeled jobs with no prompt file — reported, never created. */
  missing: number;
  /** Files past the read bound — reported, never truncated. */
  tooLarge: number;
  /** Symlinks, directories and other non-regular targets — refused. */
  notFile: number;
  /** Read/write failures — reported per file, never thrown. */
  errors: number;
  /** Writes deferred past writeMax — the next pass continues in queue order. */
  deferred: number;
  /** True when eligible intents remained past inspectMax. */
  truncated: boolean;
  /** True when desired writes remained past writeMax. */
  writesTruncated: boolean;
}

type PromptRead =
  | { state: 'read'; text: string }
  | { state: 'missing' | 'not-file' | 'too-large' | 'unreadable' };

/** Bounded no-follow read, same shape policy-documents.ts applies to its store. */
function readPromptFile(path: string): PromptRead {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'not-file' : 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: 'not-file' };
    if (st.size > EXPERIMENT_POLICY_PROMPT_MAX_BYTES) return { state: 'too-large' };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return { state: 'read', text: buf.subarray(0, n).toString('utf8') };
  } catch {
    return { state: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

/**
 * Atomic per-file write: sibling temp (O_EXCL|O_NOFOLLOW, 0600), full
 * write + fsync, then rename over the target — dispatchd sees old or
 * new, never torn. A symlinked target is refused before rename (rename
 * itself would replace the link, but a linked prompt is anomalous
 * evidence and is reported, not silently converted).
 */
function writePromptFile(path: string, text: string): void {
  const target = lstatSync(path, { throwIfNoEntry: false });
  if (target !== undefined) {
    if (target.isSymbolicLink() || !target.isFile()) throw new Error('prompt target is not a regular file');
  }
  const tmp = join(dirname(path), `.${basename(path)}.policy-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
    const bytes = Buffer.from(text, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (written <= 0) throw new Error('prompt write made no progress');
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    try { unlinkSync(tmp); } catch { /* temp already renamed or never created */ }
  }
}

/**
 * Reconcile prompt files against the planned intents. Reads each
 * candidate file (bounded), compares against the desired state and
 * rewrites only on difference — atomic rename per file, write-capped
 * per pass, every failure reported as an outcome, never thrown. Order
 * is queue order, so a capped pass always makes progress.
 */
export function reconcilePolicyPrompts(opts: {
  intents: readonly ExperimentPolicyIntent[];
  promptsDir: string;
  inspectMax?: number;
  writeMax?: number;
  signal?: AbortSignal;
}): PolicyReconcileSummary {
  const inspectMax = Math.max(0, Math.floor(opts.inspectMax ?? EXPERIMENT_POLICY_INSPECT_MAX));
  const writeMax = Math.max(0, Math.floor(opts.writeMax ?? EXPERIMENT_POLICY_WRITE_MAX));
  const summary: PolicyReconcileSummary = {
    inspected: 0, applied: 0, stripped: 0, unchanged: 0, missing: 0,
    tooLarge: 0, notFile: 0, errors: 0, deferred: 0,
    truncated: opts.intents.length > inspectMax, writesTruncated: false,
  };
  // The prompts directory itself must be a real directory — never
  // follow a symlinked queue/prompts into somewhere else.
  let dirOk = false;
  try {
    const st = lstatSync(opts.promptsDir);
    dirOk = st.isDirectory() && !st.isSymbolicLink();
  } catch { dirOk = false; }
  if (!dirOk) {
    summary.errors = Math.min(opts.intents.length, inspectMax);
    summary.inspected = summary.errors;
    return summary;
  }
  let writes = 0;
  for (const intent of opts.intents) {
    if (summary.inspected >= inspectMax || opts.signal?.aborted) break;
    summary.inspected += 1;
    const path = join(opts.promptsDir, `${intent.jobId}.md`);
    const read = readPromptFile(path);
    if (read.state !== 'read') {
      if (read.state === 'missing') summary.missing += 1;
      else if (read.state === 'too-large') summary.tooLarge += 1;
      else if (read.state === 'not-file') summary.notFile += 1;
      else summary.errors += 1;
      continue;
    }
    const desired = desiredPolicyPrompt(read.text, intent.section);
    if (desired === read.text) { summary.unchanged += 1; continue; }
    if (writes >= writeMax) { summary.deferred += 1; summary.writesTruncated = true; continue; }
    try {
      writePromptFile(path, desired);
      writes += 1;
      if (intent.section === null) summary.stripped += 1;
      else summary.applied += 1;
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}
