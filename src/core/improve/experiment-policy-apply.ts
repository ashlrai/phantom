/**
 * improve.experiment-policy-apply — the first per-kind dispatch consumer
 * the recursive-self-improvement strategy names as open application work
 * (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md,
 * "Proposed interfaces": "per-kind dispatch consumers that turn a
 * resolved document into job behavior remain the open application
 * work"). experiment-stamp.ts allocates queued work into experiment
 * arms by stamping `ab=<id> arm=<candidate|control>` onto router-queue
 * lines; this module is what makes a `kind:'prompt'` experiment's arms
 * actually differ — it resolves each labeled line's arm policyDigest
 * through the improve.policy-document.v1 store and appends the
 * document's declared prompt fragment to the job's prompt file
 * (`<runs>/queue/prompts/<job>.md`, the file dispatchd feeds an
 * agent's stdin at launch and embeds verbatim into batch-session
 * prompts).
 *
 * The content contract is deliberately tiny and opt-in — a document
 * applies only when its content is exactly the two keys:
 *
 *   {"apply":"prompt-fragment","fragment":"<text>"}
 *
 * Extra keys refuse rather than being silently ignored — an operator
 * spelling a second directive (a position, a template) must not have it
 * dropped on the floor.
 *
 * kind must be 'prompt' on BOTH the experiment record and the resolved
 * document (a routing experiment pinning a prompt document is an
 * operator error, reported as a skip, never guessed). The fragment is
 * bounded printable text (newlines and tabs allowed) appended under a
 * marked comment:
 *
 *   <!-- experiment-policy:<experimentId>:<arm>:<policyDigest> -->
 *   <fragment>
 *
 * The marker is the idempotency key: a prompt already carrying this
 * (experiment, arm, digest) triple is left untouched, so the pass is
 * safe to rerun and self-heals — a prompt restock.py or dispatchd's
 * requeue path rewrote without the fragment gets it re-appended on the
 * next pass while the line still carries live labels.
 *
 * Arm semantics mirror activation.ts: 'candidate' resolves
 * record.candidate.policyDigest, 'control' resolves
 * record.base.policyDigest — the unchanged base policy. A control arm
 * whose base document declares no prompt contract runs the incumbent
 * prompt exactly as before; that asymmetry IS the experiment.
 *
 * Honest boundaries, same as the stamp pass:
 *  - Only READY/CLAIMED lines carrying a complete ab=/arm= pair are
 *    considered — RUNNING lines already launched, and every other
 *    status is not dispatchable queue work. Labels on non-live or
 *    non-prompt experiments are counted, never touched.
 *  - The document store is read once per pass through
 *    readPolicyDocumentStore; 'missing' means every digest resolves
 *    docMissing, an unverifiable store ('unreadable'/'not-file'/
 *    'too-large') resolves nothing and reports its state — unknown
 *    stays unknown, never a guessed fragment.
 *  - Prompt reads go through readLedgerFile's bounded, O_NOFOLLOW,
 *    file-type-checked path; per-file failures are counted by state,
 *    never thrown. Writes are tmp+rename atomic at the existing file's
 *    mode, capped per pass; the queue stamp's own before-snapshot
 *    discipline does not extend to prompt files (no lock exists), so a
 *    same-millisecond restock rewrite can lose one append — the next
 *    pass re-derives from the file on disk.
 *  - Dispatchd identity effects are real and bounded: the fragment
 *    changes prompt_hash/request_hash/launch_retry_key (the job is a
 *    new request identity — fresh launch-retry budget, prompt-scoped
 *    empty gate resets once) while task_hash, the dedupe OR-match and
 *    capability-failure lane blocks key on the untouched task line and
 *    survive. dispatchd's is_hard model scan reads prompt text, so a
 *    fragment naming hard-work keywords can move a batch member's
 *    model pick — that is part of the measured effect, and fragment
 *    authors own the choice.
 */
import { randomUUID } from 'node:crypto';
import {
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { readLedgerFile } from '../router/outcomes.js';
import { ROUTER_LINE } from '../queue/supersede.js';
import {
  readPolicyDocumentStore,
  type PolicyDocument,
  type PolicyDocumentStoreRead,
} from './policy-documents.js';
import type { ExperimentRecord } from './experiments.js';

export const EXPERIMENT_POLICY_APPLY_SCHEMA = 'improve.experiment-policy-apply.v1';
/** The only `apply` discriminator a prompt-kind document content may declare. */
export const POLICY_PROMPT_FRAGMENT_APPLY = 'prompt-fragment';
/** Fragment text cap — a task-scoped instruction snippet, not a document. */
export const POLICY_PROMPT_FRAGMENT_MAX_CHARS = 2048;
/** Prompt file read bound; real prompts are a few KiB, this refuses pathological files. */
export const POLICY_PROMPT_FILE_MAX_BYTES = 512 * 1024;
/** Resolved targets one apply pass processes (prompt reads + writes); the next pass continues. */
export const POLICY_APPLY_TARGET_MAX = 500;
/** Per-pass sample of applied edits carried in the report. */
const POLICY_APPLY_EDIT_SAMPLE = 50;

/** dispatchd's metric() label read, applied to the attrs envelope exactly as experiment-stamp does. */
const AB_ATTR = /\bab=(\S+?)[,),\s]/;
const ARM_ATTR = /\barm=(\S+?)[,),\s]/;

/** The ab=/arm= pair a labeled line's attrs carry; either half missing reads as unlabeled-pair. */
function lineLabels(attrs: string): { ab: string | null; arm: string | null } {
  const hay = `${attrs})`;
  return {
    ab: AB_ATTR.exec(hay)?.[1] ?? null,
    arm: ARM_ATTR.exec(hay)?.[1] ?? null,
  };
}

const MEASURED_ARMS: ReadonlySet<string> = new Set(['candidate', 'control']);

// ---------------------------------------------------------------------------
// Fragment contract + prompt rewrite (pure)
// ---------------------------------------------------------------------------

/**
 * Extract the declared prompt fragment from a policy document, or null
 * when the content does not carry exactly the prompt-fragment contract.
 * Printable text plus newline/tab only — the fragment is appended into
 * an agent prompt, so control characters other than whitespace are
 * refused rather than escaped into ambiguity.
 */
export function promptFragmentForDocument(document: PolicyDocument): string | null {
  if (document.kind !== 'prompt') return null;
  const content = document.content;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return null;
  const c = content as Record<string, unknown>;
  const keys = Object.keys(c);
  if (keys.length !== 2 || !keys.includes('apply') || !keys.includes('fragment')) return null;
  if (c['apply'] !== POLICY_PROMPT_FRAGMENT_APPLY) return null;
  const fragment = c['fragment'];
  if (typeof fragment !== 'string' || fragment.length === 0 || fragment.length > POLICY_PROMPT_FRAGMENT_MAX_CHARS) {
    return null;
  }
  for (const ch of fragment) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x0a || cp === 0x09) continue;
    if (cp < 0x20 || cp === 0x7f) return null;
  }
  return fragment;
}

/** The idempotency marker one (experiment, arm, digest) application leaves in the prompt. */
export function promptPolicyMarker(experimentId: string, arm: string, policyDigest: string): string {
  return `experiment-policy:${experimentId}:${arm}:${policyDigest}`;
}

export interface PromptFragmentApplication {
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  fragment: string;
}

/**
 * The prompt text with the fragment appended under its marker comment,
 * or null when the marker is already present (idempotent no-op). Pure:
 * same inputs, same output; the caller owns the write.
 */
export function promptWithFragment(content: string, app: PromptFragmentApplication): string | null {
  const marker = promptPolicyMarker(app.experimentId, app.arm, app.policyDigest);
  if (content.includes(marker)) return null;
  const sep = content === '' ? '' : content.endsWith('\n\n') ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return `${content}${sep}<!-- ${marker} -->\n${app.fragment}\n`;
}

// ---------------------------------------------------------------------------
// Pass report + resolution
// ---------------------------------------------------------------------------

export interface ExperimentPromptPolicySkipped {
  /** Labeled lines whose ab= names no live-exposure experiment. */
  notLiveExperiment: number;
  /** Labeled lines on live experiments whose kind is not 'prompt'. */
  notPromptKind: number;
  /** Labeled lines missing a complete ab=/arm= pair (half-labeled). */
  unpaired: number;
  /** Labeled lines whose arm= is outside the measured candidate|control vocabulary. */
  armUnusable: number;
  /** Resolved arm digests with no stored document (or an absent store). */
  docMissing: number;
  /** Stored documents whose kind disagrees with the experiment's kind. */
  docKindMismatch: number;
  /** Stored prompt documents declaring no prompt-fragment contract. */
  noContract: number;
}

export interface ExperimentPromptPolicyEdit {
  jobId: string;
  experimentId: string;
  arm: 'candidate' | 'control';
  policyDigest: string;
  /** Prompt file size before and after the append. */
  bytesBefore: number;
  bytesAfter: number;
}

export interface ExperimentPromptPolicyReport {
  schema: typeof EXPERIMENT_POLICY_APPLY_SCHEMA;
  /** 'applied' ran the write phase (writes may still be zero), 'dry-run' resolved without writing, 'not-run' never scanned. */
  state: 'applied' | 'dry-run' | 'not-run';
  /** Why the pass did not scan, when state is 'not-run'. */
  reason?: 'no-prompt-experiments' | 'aborted';
  promptsDir: string;
  storeState: PolicyDocumentStoreRead['state'] | 'not-read';
  storeCorrupt: number;
  /** READY/CLAIMED lines carrying any ab=/arm= token in the effective queue text. */
  labeledLines: number;
  /** Live-exposure experiments of kind 'prompt' the pass could allocate across. */
  livePromptExperiments: number;
  /** Labeled lines that resolved to a fragment application. */
  targets: number;
  applied: number;
  alreadyApplied: number;
  missingPrompt: number;
  unreadablePrompt: number;
  tooLargePrompt: number;
  writeFailed: number;
  skipped: ExperimentPromptPolicySkipped;
  /** More targets remained past POLICY_APPLY_TARGET_MAX — the next pass continues. */
  truncated: boolean;
  /** Bounded sample of this pass's writes. */
  edits: ExperimentPromptPolicyEdit[];
}

/**
 * The not-run report a caller reports when the pass never scanned —
 * no live prompt experiments, an aborted signal, or no effective queue
 * text to resolve labels from. livePromptExperiments stays honest: it
 * counts the prompt-kind records the caller could see, 0 when the pass
 * stopped before folding live exposure.
 */
export function experimentPromptPolicyIdle(
  promptsDir: string,
  livePromptExperiments = 0,
  reason?: ExperimentPromptPolicyReport['reason'],
): ExperimentPromptPolicyReport {
  return {
    schema: EXPERIMENT_POLICY_APPLY_SCHEMA,
    state: 'not-run',
    ...(reason !== undefined ? { reason } : {}),
    promptsDir,
    storeState: 'not-read',
    storeCorrupt: 0,
    labeledLines: 0,
    livePromptExperiments,
    targets: 0,
    applied: 0,
    alreadyApplied: 0,
    missingPrompt: 0,
    unreadablePrompt: 0,
    tooLargePrompt: 0,
    writeFailed: 0,
    skipped: {
      notLiveExperiment: 0, notPromptKind: 0, unpaired: 0, armUnusable: 0,
      docMissing: 0, docKindMismatch: 0, noContract: 0,
    },
    truncated: false,
    edits: [],
  };
}

interface ResolvedTarget {
  jobId: string;
  app: PromptFragmentApplication;
}

export interface ExperimentPromptPolicyOptions {
  /** Live-exposure records (canary/expanded) — the same set the stamp allocates across. */
  experiments: readonly ExperimentRecord[];
  /** The effective post-pass queue text: stamped lines included when the write landed or is previewed. */
  queueText: string;
  /** Directory holding policy-documents.jsonl — the experiment journal's own directory. */
  storeDir: string;
  /** `<runsDir>/queue/prompts` — where dispatchd reads `<job>.md` prompt files. */
  promptsDir: string;
  /** Write fragments; default false resolves and counts only (the stamp's dry-run). */
  apply?: boolean;
  signal?: AbortSignal;
}

/**
 * One prompt-policy pass over the effective queue text: resolve every
 * labeled READY/CLAIMED line's arm digest through the document store,
 * then (with apply) append each resolved fragment to the job's prompt
 * file under its marker. Never throws for input problems — every
 * failure is a counted state on the report.
 */
export async function applyExperimentPromptPolicies(
  opts: ExperimentPromptPolicyOptions,
): Promise<ExperimentPromptPolicyReport> {
  const promptsDir = opts.promptsDir;
  const promptExperiments = opts.experiments.filter((e) => e.kind === 'prompt');
  if (promptExperiments.length === 0) {
    return experimentPromptPolicyIdle(promptsDir, 0, 'no-prompt-experiments');
  }
  if (opts.signal?.aborted) {
    return experimentPromptPolicyIdle(promptsDir, promptExperiments.length, 'aborted');
  }

  const store = readPolicyDocumentStore({ dir: opts.storeDir });
  const byId = new Map(promptExperiments.map((e) => [e.id, e]));
  const byDigest = new Map(store.state === 'read' ? store.entries.map((e) => [e.digest, e.document]) : []);

  const report: ExperimentPromptPolicyReport = {
    ...experimentPromptPolicyIdle(promptsDir, promptExperiments.length),
    state: opts.apply === true ? 'applied' : 'dry-run',
    storeState: store.state,
    storeCorrupt: store.corrupt,
  };

  // Resolve every labeled line first — the queue scan is in-memory and
  // bounded by the queue read the stamp already paid for.
  const targets: ResolvedTarget[] = [];
  const lines = opts.queueText.split('\n');
  for (const line of lines) {
    const match = ROUTER_LINE.exec(line);
    if (!match) continue;
    const status = match[2]!.toUpperCase();
    if (status !== 'READY' && status !== 'CLAIMED') continue;
    const { ab, arm } = lineLabels(match[5]!);
    if (ab === null && arm === null) continue;
    report.labeledLines += 1;
    if (ab === null || arm === null) { report.skipped.unpaired += 1; continue; }
    const record = byId.get(ab);
    if (!record) {
      // A live non-prompt experiment's labels, or a closed/unknown id —
      // distinguish by re-checking the full live set the caller passed.
      if (opts.experiments.some((e) => e.id === ab)) report.skipped.notPromptKind += 1;
      else report.skipped.notLiveExperiment += 1;
      continue;
    }
    if (!MEASURED_ARMS.has(arm)) { report.skipped.armUnusable += 1; continue; }
    const policyDigest = arm === 'candidate' ? record.candidate.policyDigest : record.base.policyDigest;
    const document = byDigest.get(policyDigest);
    if (store.state !== 'read') {
      // Unverifiable store: every digest stays unresolved, honestly.
      report.skipped.docMissing += 1;
      continue;
    }
    if (!document) { report.skipped.docMissing += 1; continue; }
    if (document.kind !== record.kind) { report.skipped.docKindMismatch += 1; continue; }
    const fragment = promptFragmentForDocument(document);
    if (fragment === null) { report.skipped.noContract += 1; continue; }
    targets.push({
      jobId: match[4]!,
      app: { experimentId: record.id, arm: arm as 'candidate' | 'control', policyDigest, fragment },
    });
  }
  report.targets = targets.length;

  // Apply phase: bounded reads + atomic appends. The cap bounds prompt
  // reads per pass — persistent per-file failures cannot spin past it.
  // Dry-run resolves and counts targets only — nothing touches the
  // prompts directory.
  let attempts = 0;
  for (const target of targets) {
    if (opts.signal?.aborted) break;
    if (opts.apply !== true) continue;
    if (attempts >= POLICY_APPLY_TARGET_MAX) { report.truncated = true; break; }
    attempts += 1;
    // ROUTER_LINE's job-id charset ([A-Za-z0-9][\w.-]*) admits no path
    // separator, so <job>.md can never escape promptsDir.
    const promptPath = join(promptsDir, `${target.jobId}.md`);
    const read = await readLedgerFile(promptPath, POLICY_PROMPT_FILE_MAX_BYTES);
    if (read.state === 'missing') { report.missingPrompt += 1; continue; }
    if (read.state === 'too-large') { report.tooLargePrompt += 1; continue; }
    if (read.state !== 'read') { report.unreadablePrompt += 1; continue; }
    const next = promptWithFragment(read.text, target.app);
    if (next === null) { report.alreadyApplied += 1; continue; }
    const tmp = `${promptPath}.${randomUUID()}.tmp`;
    try {
      const mode = statSync(promptPath).mode & 0o777;
      writeFileSync(tmp, next, { mode });
      renameSync(tmp, promptPath);
      report.applied += 1;
      if (report.edits.length < POLICY_APPLY_EDIT_SAMPLE) {
        report.edits.push({
          jobId: target.jobId,
          experimentId: target.app.experimentId,
          arm: target.app.arm,
          policyDigest: target.app.policyDigest,
          bytesBefore: Buffer.byteLength(read.text, 'utf8'),
          bytesAfter: Buffer.byteLength(next, 'utf8'),
        });
      }
    } catch {
      report.writeFailed += 1;
      try { unlinkSync(tmp); } catch { /* best-effort tmp cleanup */ }
    }
  }
  return report;
}
