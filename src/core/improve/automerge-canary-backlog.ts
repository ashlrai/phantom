/**
 * Auto-merge canary shadow-observation journal recurring adverse
 * outcomes and store-health stalls → self-improvement backlog items.
 *
 * The bounded auto-merge canary (issue #27, docs/AUTHORITY.md audit)
 * observes every staged auto-merge proposal without granting it merge
 * authority: merge.ts's finally block calls
 * completeAutoMergeCanaryShadowObservation →
 * observeAutoMergeCanaryShadow(Async) in
 * src/core/fleet/automerge-canary-observer.ts once per staged proposal,
 * which classifies the exact staging commit and appends one signed
 * AutoMergeCanaryStateV1 revision through appendShadowObservation in
 * src/core/fleet/automerge-canary-store.ts — but only while a manually
 * activated shadow epoch is live (AUTOMERGE_CANARY_ENFORCE_SUPPORTED
 * stays false; the ladder in automerge-canary-ladder.ts is not wired
 * into any runtime path). Each observation lands as a new revision
 * whose lastShadowEvidence records the outcome — 'eligible',
 * 'rejected', 'binding-mismatch' or 'inspection-error' — the mismatch
 * fields when bindings drifted, and the observed-at timestamp. The
 * store keeps every epoch's revision chain (bounded at
 * AUTOMERGE_CANARY_MAX_REVISIONS_PER_EPOCH per epoch) plus the newest
 * AUTOMERGE_CANARY_MAX_TERMINAL_EPOCHS terminal summaries, and its
 * reader verifies signatures and the attestation chain, reporting
 * integrity findings as diagnostics.
 *
 * Until now the store's only reader was the point-in-time
 * `phm fleet automerge-canary status` card — a recurring pattern of
 * refused, mismatched or failed shadow observations looked like a
 * healthy canary between checks, and a degraded or stalled epoch sat
 * in a state file nobody folded into work. The canary exists to
 * answer "would auto-merge have been safe"; its own adverse evidence
 * is exactly the self-improvement signal that answer needs, so
 * automergeCanaryBacklogItems carries it into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The store is read once through
 *    readAutomergeCanaryStore — itself a pure observation that never
 *    creates, locks, chmods, repairs or loads a creating key path.
 *    A missing store is the normal never-activated state and a clean
 *    empty result; a degraded read still returns every signature-
 *    verified revision, which the fold uses while the health cell
 *    reports the diagnostics.
 *  - Observations count only under the writer's contract: a revision
 *    contributes an observation only when its shadowCounters.attempts
 *    is exactly one more than the previous revision's of the same
 *    epoch — the same transition rule the store's own chain check
 *    applies — and its lastShadowEvidence is present with an in-
 *    vocabulary outcome and a parseable observedAt. Anything else is
 *    skipped, never guessed; duplicate observation digests collapse.
 *  - Recurring means recorded, not asserted: an outcome cell emits
 *    only at AUTOMERGE_CANARY_MIN_OBSERVATIONS adverse observations
 *    inside the window. 'eligible' observations are context in the
 *    prompts, never evidence on their own — a canary that only sees
 *    eligible merges has nothing to fix. casRetries survive only as
 *    cumulative counters, so per-observation retry detail stays
 *    unknown and is never estimated.
 *  - The health cell is point-in-time by design: it fires only on the
 *    states that are themselves unresolved work — a degraded or
 *    critical read (integrity diagnostics, an operational critical
 *    blocker, an overdue observation window or expired lease) and a
 *    'halt-requested' state whose halt effect has not landed. A
 *    'halted' epoch and a clean 'shadow' epoch are terminal or
 *    healthy states, never items.
 *  - Coverage is stated, never implied: terminal summaries retain no
 *    per-observation counters, so epochs whose revision files aged
 *    out contribute nothing; the observer's failure stage and audit
 *    detail live in audit events ('inbox:auto-merge-canary-shadow'),
 *    not the store, and the prompts say so.
 *  - The evidence is this install's canary: every revision describes
 *    the fleet's own auto-merge path, so items emit only when the
 *    backlog target's repository name is 'phantom' — the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the cell identity — the
 *    outcome type, or the health status plus diagnostic set — never
 *    counts, fields or timestamps, so a refresh re-derives the same
 *    id while the pattern persists and a canary that stabilizes
 *    simply stops re-adding.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readAutomergeCanaryStore,
  type AutoMergeCanaryDiagnostic,
  type AutoMergeCanaryReadResult,
  type AutoMergeCanaryShadowMismatchField,
  type AutoMergeCanaryShadowOutcome,
} from '../fleet/automerge-canary-store.js';

/** Outcome cells plus one health cell; the cap only bounds surprises. */
export const AUTOMERGE_CANARY_BACKLOG_MAX_ITEMS = 6;
const AUTOMERGE_CANARY_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const AUTOMERGE_CANARY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on observation timestamps, same convention the sibling folds tolerate. */
const AUTOMERGE_CANARY_FUTURE_SKEW_MS = 60_000;
/** Adverse observations of one outcome the cell needs inside the window before its recurrence counts. */
export const AUTOMERGE_CANARY_MIN_OBSERVATIONS = 3;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: canary evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

const ADVERSE_OUTCOMES = ['rejected', 'binding-mismatch', 'inspection-error'] as const;
type AdverseOutcome = (typeof ADVERSE_OUTCOMES)[number];
const OUTCOMES = new Set<string>(['eligible', ...ADVERSE_OUTCOMES]);
const MISMATCH_FIELDS = new Set<string>([
  'repositoryId', 'fetchDestinationDigest', 'pushDestinationDigest', 'baseRefDigest',
  'baseOid', 'headOid', 'policyDigest', 'configDigest', 'classifierDigest', 'pathDigest',
]);
/** Diagnostics that mark an unresolved live-epoch stall; integrity diagnostics arrive via sourceState 'degraded'. */
const STALL_DIAGNOSTICS = new Set<AutoMergeCanaryDiagnostic>(['observation-overdue', 'lease-expired']);

export interface AutoMergeCanaryItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Store reader override (default: readAutomergeCanaryStore); tests only. */
  readStore?: (options?: { now?: Date }) => AutoMergeCanaryReadResult;
  /** Most items one call emits (default AUTOMERGE_CANARY_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default AUTOMERGE_CANARY_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window and the store read (default: now). */
  now?: Date;
}

/** One verified shadow observation recovered from a revision's attempts transition. */
export interface AutoMergeCanaryObservation {
  epochId: string;
  revision: number;
  /** observedAt as epoch ms. */
  atMs: number;
  outcome: AutoMergeCanaryShadowOutcome;
  mismatchFields: AutoMergeCanaryShadowMismatchField[];
  observationDigest: string;
}

/** The single recurring cell for one adverse outcome type. */
export interface AutoMergeCanaryOutcomeCell {
  outcome: AdverseOutcome;
  /** Adverse observations of this outcome inside the window. */
  observations: number;
  /** Every verified observation inside the window across outcomes — the denominator context. */
  totalObservations: number;
  /** 'eligible' observations inside the window — what the canary did prove. */
  eligible: number;
  /** Distinct epochs that produced the cell's observations. */
  epochs: Set<string>;
  /** mismatchFields tally for binding-mismatch cells (empty otherwise). */
  mismatchFieldCounts: Map<string, number>;
  firstAtMs: number;
  lastAtMs: number;
  /** Newest few observations for the prompt, oldest first. */
  recent: { atMs: number; epochId: string; revision: number; outcome: string }[];
}

/** The store-health cell: unresolved degraded/critical/halt-requested state. */
export interface AutoMergeCanaryHealthCell {
  status: string;
  sourceState: string;
  severity: string;
  diagnostics: string[];
  active: boolean;
  blockerCode: string | null;
  blockerSeverity: string | null;
  blockerSince: string | null;
  epochState: string | null;
  epochId: string | null;
  pendingEffect: string | null;
  terminalEpochs: number;
  revisions: number;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Pure: recover one observation from a revision row. The writer's
 * contract — verified by the store's strictState before the row ever
 * reaches this fold — is re-checked only where the fold consumes it:
 * the attempts transition must be exactly +1 and lastShadowEvidence
 * must carry an in-vocabulary outcome, a parseable observedAt and a
 * string observationDigest. Anything else is not an observation.
 */
function observationOf(
  row: AutoMergeCanaryReadResult['revisions'][number],
  previous: AutoMergeCanaryReadResult['revisions'][number] | undefined,
): AutoMergeCanaryObservation | null {
  if (previous === undefined) return null;
  if (row.epochId !== previous.epochId) return null;
  if (row.shadowCounters.attempts !== previous.shadowCounters.attempts + 1) return null;
  const evidence = row.lastShadowEvidence;
  if (evidence === null || !isRecord(evidence)) return null;
  if (typeof evidence.observationDigest !== 'string' || evidence.observationDigest === '') return null;
  if (typeof evidence.outcome !== 'string' || !OUTCOMES.has(evidence.outcome)) return null;
  const atMs = Date.parse(evidence.observedAt);
  if (!Number.isFinite(atMs)) return null;
  const mismatchFields = Array.isArray(evidence.mismatchFields)
    ? evidence.mismatchFields.filter((field): field is AutoMergeCanaryShadowMismatchField =>
        typeof field === 'string' && MISMATCH_FIELDS.has(field))
    : [];
  return {
    epochId: row.epochId,
    revision: row.revision,
    atMs,
    outcome: evidence.outcome as AutoMergeCanaryShadowOutcome,
    mismatchFields,
    observationDigest: evidence.observationDigest,
  };
}

/**
 * Pure: fold a store read into per-outcome recurring cells plus the
 * health cell. Revisions group by epochId and sort by revision — the
 * flattened read concatenates epochs, so the attempts-transition rule
 * only applies inside one chain. Rows outside the window are counted,
 * never folded; duplicate observation digests collapse to the first.
 */
export function foldAutomergeCanaryEvidence(
  read: AutoMergeCanaryReadResult,
  opts: { nowMs: number; windowMs?: number },
): { cells: AutoMergeCanaryOutcomeCell[]; health: AutoMergeCanaryHealthCell | null; observations: number; outsideWindow: number } {
  const windowMs = opts.windowMs ?? AUTOMERGE_CANARY_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const windowEnd = opts.nowMs + AUTOMERGE_CANARY_FUTURE_SKEW_MS;

  const byEpoch = new Map<string, AutoMergeCanaryReadResult['revisions']>();
  for (const row of read.revisions) {
    const rows = byEpoch.get(row.epochId) ?? [];
    rows.push(row);
    byEpoch.set(row.epochId, rows);
  }

  const observations: AutoMergeCanaryObservation[] = [];
  const seenDigests = new Set<string>();
  let outsideWindow = 0;
  for (const rows of byEpoch.values()) {
    rows.sort((a, b) => a.revision - b.revision);
    for (let index = 1; index < rows.length; index += 1) {
      const observation = observationOf(rows[index]!, rows[index - 1]);
      if (observation === null) continue;
      if (observation.atMs < windowStart || observation.atMs > windowEnd) {
        outsideWindow += 1;
        continue;
      }
      if (seenDigests.has(observation.observationDigest)) continue;
      seenDigests.add(observation.observationDigest);
      observations.push(observation);
    }
  }
  observations.sort((a, b) => a.atMs - b.atMs);

  const totalObservations = observations.length;
  const eligible = observations.filter((o) => o.outcome === 'eligible').length;
  const cells: AutoMergeCanaryOutcomeCell[] = [];
  for (const outcome of ADVERSE_OUTCOMES) {
    const mine = observations.filter((o) => o.outcome === outcome);
    if (mine.length < AUTOMERGE_CANARY_MIN_OBSERVATIONS) continue;
    const mismatchFieldCounts = new Map<string, number>();
    for (const observation of mine) {
      for (const field of observation.mismatchFields) {
        mismatchFieldCounts.set(field, (mismatchFieldCounts.get(field) ?? 0) + 1);
      }
    }
    cells.push({
      outcome,
      observations: mine.length,
      totalObservations,
      eligible,
      epochs: new Set(mine.map((o) => o.epochId)),
      mismatchFieldCounts,
      firstAtMs: mine[0]!.atMs,
      lastAtMs: mine[mine.length - 1]!.atMs,
      recent: mine.slice(-6).map((o) => ({ atMs: o.atMs, epochId: o.epochId, revision: o.revision, outcome: o.outcome })),
    });
  }

  let health: AutoMergeCanaryHealthCell | null = null;
  const stallDiagnostics = read.diagnostics.filter((d) => STALL_DIAGNOSTICS.has(d));
  const unresolved =
    read.sourceState === 'degraded' ||
    read.severity === 'critical' ||
    read.status === 'critical' ||
    read.status === 'halt-requested' ||
    stallDiagnostics.length > 0;
  if (unresolved) {
    const state = read.state;
    health = {
      status: read.status,
      sourceState: read.sourceState,
      severity: read.severity,
      diagnostics: [...read.diagnostics].sort(),
      active: read.active,
      blockerCode: state?.blocker?.code ?? null,
      blockerSeverity: state?.blocker?.severity ?? null,
      blockerSince: state?.blocker?.since ?? null,
      epochState: state?.state ?? null,
      epochId: state?.epochId ?? null,
      pendingEffect: state?.pendingEffect?.kind ?? null,
      terminalEpochs: read.terminalEpochs.length,
      revisions: read.revisions.length,
    };
  }

  return { cells, health, observations: totalObservations, outsideWindow };
}

/** The evidence pointers every prompt shares; the store, its writer, its activation path and its existing reader are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the signed auto-merge canary store under the Phantom state home ($ASHLR_HOME/fleet/automerge-canary, else ~/.ashlr/fleet/automerge-canary): automergeCanaryStoreDirectory in src/core/fleet/automerge-canary-store.ts resolves it, and readAutomergeCanaryStore — a pure observation that never creates, locks, chmods or repairs — returns every signature-verified revision chain (bounded at 64 revisions per epoch), the newest 32 terminal summaries, and diagnostics for integrity findings. The writer chain is appendShadowObservation ← observeAutoMergeCanaryShadow(Async) in src/core/fleet/automerge-canary-observer.ts ← completeAutoMergeCanaryShadowObservation in src/core/inbox/merge.ts, which merge.ts calls in a finally after every staged auto-merge proposal while a shadow epoch is live; epochs activate only through `phm fleet automerge-canary prepare-shadow|activate-shadow` (src/cli/automerge-canary.ts) and end through halt/reconcile — AUTOMERGE_CANARY_ENFORCE_SUPPORTED stays false, so the canary never grants merge authority. Each observation appends one revision whose lastShadowEvidence records the outcome (eligible, rejected, binding-mismatch, inspection-error), the mismatch fields when bindings drifted, and observedAt; the observer\'s failure stage and reason detail go to audit events (\'inbox:auto-merge-canary-shadow\'), not the store, and casRetries survive only as cumulative counters.';

const NO_CHANGE = 'If the epoch has since halted or reconciled, the window has rolled forward past the observations, the rejections are correct policy verdicts on genuinely unmergeable proposals, the mismatches trace to a deliberate mid-epoch policy/config change the epoch was meant to catch, or the errors were a bounded incident already fixed — report no-change and name the evidence.';

function coverageNote(outsideWindow: number, degraded: boolean, terminalEpochs: number): string {
  const notes: string[] = [];
  if (outsideWindow > 0) notes.push(`${outsideWindow} observation(s) outside the window not counted`);
  if (degraded) notes.push('the store read was degraded — every returned revision was signature-verified but integrity diagnostics are reported separately');
  if (terminalEpochs > 0) notes.push(`${terminalEpochs} terminal epoch(s) retain summaries only — their per-observation counters are not retained`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` First ${first}, last ${last}.`;
}

function observationLines(cell: AutoMergeCanaryOutcomeCell): string {
  return cell.recent
    .map((o) => `- ${new Date(o.atMs).toISOString()} epoch ${o.epochId.slice(0, 8)} revision ${o.revision} '${o.outcome}'`)
    .join('\n');
}

function mismatchText(cell: AutoMergeCanaryOutcomeCell): string {
  if (cell.outcome !== 'binding-mismatch' || cell.mismatchFieldCounts.size === 0) return '';
  const parts = [...cell.mismatchFieldCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([field, count]) => `${field}×${count}`);
  return ` Mismatched binding fields across the cell's observations: ${parts.join(', ')}.`;
}

const OUTCOME_WORDS: Record<AdverseOutcome, string> = {
  rejected: 'rejected by the canary classifier',
  'binding-mismatch': 'recorded binding mismatches against the epoch\'s activation bindings',
  'inspection-error': 'failed inspection before a verdict could be recorded',
};

function outcomePrompt(cell: AutoMergeCanaryOutcomeCell, windowDays: number, degraded: boolean, terminalEpochs: number, outsideWindow: number): string {
  const ratio = cell.totalObservations > 0
    ? ` (${cell.observations} of ${cell.totalObservations} verified observation(s) inside the window; ${cell.eligible} came back 'eligible')`
    : '';
  const guidance = cell.outcome === 'rejected'
    ? 'Find out whether the rejections are correct policy verdicts — proposals that genuinely must not auto-merge — or classifier miscalibration: compare what the canary\'s inspect/derive path (inspectCommittedAutoMergeCanaryPatch and deriveBindings in src/core/fleet/automerge-canary-observer.ts) classifies against what the auto-merge policy in src/core/inbox/merge.ts would have done. A canary that only ever rejects is measuring nothing; a canary that rejects safe proposals is evidence the bindings or policy digests drifted.'
    : cell.outcome === 'binding-mismatch'
      ? 'A binding mismatch means the staged proposal\'s repository, destination, base ref/OID, head OID, policy, config, classifier or path digest differed from the epoch\'s activation record — the canary is comparing against bindings that no longer describe the merge path. Check whether policyDigest/configDigest/classifierDigest rotated mid-epoch (a deliberate change the epoch should have been re-activated for) or whether baseOid/headOid churn is normal staging movement the comparison is too strict about; the mismatched fields are tallied above. The comparison itself is bindingMismatches in src/core/fleet/automerge-canary-observer.ts.'
      : 'An inspection-error observation means the observer could not complete its read/inspect/derive/append/retry stage before recording a verdict — the store keeps only the outcome, so the failure stage lives in the audit events (\'inbox:auto-merge-canary-shadow\' via deps.auditEvent in src/core/fleet/automerge-canary-observer.ts). Check the audit log around each listed timestamp for the stage and code, then the inspect/derive dependencies (inspectCommittedAutoMergeCanaryPatch, resolveGitHubOriginAuthorityDetails) for the fault.';
  return [
    `Phantom's auto-merge canary keeps recording ${OUTCOME_WORDS[cell.outcome]} — ${cell.observations} observation(s) across ${cell.epochs.size} epoch(s) inside the ${windowDays}-day window${ratio}, the self-improvement work this backlog exists for.`,
    '',
    `Each observation is one staged auto-merge proposal the shadow observer classified while a shadow epoch was live; the store verifies every revision's signature and attestation chain before this fold sees it.${mismatchText(cell)}${spanText(cell.firstAtMs, cell.lastAtMs)} Newest observations:\n${observationLines(cell)}${coverageNote(outsideWindow, degraded, terminalEpochs)}`,
    '',
    EVIDENCE,
    '',
    `${guidance} ${NO_CHANGE}`,
  ].join('\n');
}

function healthPrompt(cell: AutoMergeCanaryHealthCell, degraded: boolean, terminalEpochs: number, outsideWindow: number): string {
  const diagnosticText = cell.diagnostics.length > 0 ? cell.diagnostics.join(', ') : 'none recorded';
  const stallText = cell.diagnostics.some((d) => STALL_DIAGNOSTICS.has(d as AutoMergeCanaryDiagnostic))
    ? ' An observation-overdue or lease-expired diagnostic means the live epoch\'s bounded window lapsed without the observation completing or the lease renewing — the observer has gone inactive and the epoch is sitting un-reconciled.'
    : '';
  const blockerText = cell.blockerCode !== null
    ? ` The epoch carries blocker '${cell.blockerCode}' (${cell.blockerSeverity ?? 'unknown severity'}${cell.blockerSince !== null ? `, since ${cell.blockerSince}` : ''}).`
    : '';
  const pendingText = cell.pendingEffect !== null
    ? ` A '${cell.pendingEffect}' effect is still pending — the requested state change never landed.`
    : '';
  const lead = cell.sourceState === 'degraded'
    ? 'Phantom\'s auto-merge canary store is degraded — signature-verified revisions exist but the reader reports integrity diagnostics, so the canary\'s own evidence chain cannot be fully trusted.'
    : cell.status === 'halt-requested'
      ? 'Phantom\'s auto-merge canary is stuck in halt-requested — an operator asked the epoch to halt and the halt effect has not completed, so the canary is neither observing cleanly nor stopped.'
      : 'Phantom\'s auto-merge canary reports a critical state — an operational diagnostic (overdue observation, expired lease, capacity pressure or a critical blocker) means the live epoch is stalled or unsafe.';
  return [
    `${lead} This is the self-improvement work this backlog exists for.`,
    '',
    `Read state: sourceState '${cell.sourceState}', status '${cell.status}', severity '${cell.severity}', ${cell.revisions} verified revision(s) across the retained chains, ${cell.terminalEpochs} terminal epoch summary(ies), active=${cell.active}${cell.epochId !== null ? `, epoch ${cell.epochId.slice(0, 8)} in state '${cell.epochState ?? 'unknown'}'` : ''}.${stallText}${blockerText}${pendingText} Diagnostics: ${diagnosticText}.${coverageNote(outsideWindow, degraded, terminalEpochs)}`,
    '',
    EVIDENCE,
    '',
    `Find why the canary store or epoch is in this state: for degraded reads, the diagnostics name the integrity finding — 'chain-broken', 'revision-gap' or 'revision-conflict' mean the attestation chain or revision sequence broke (check for a torn write, a clock rollback the store's clockHighWater guards, or two writers racing the CAS retry path in appendShadowObservation), 'invalid-record'/'invalid-summary' mean a file failed strict parsing, 'capacity-exceeded' means the 64-revision or 32-summary bounds were hit, and 'future-time' means a recorded timestamp is ahead of the read clock. For a stalled epoch, check whether ` + '`phm fleet automerge-canary reconcile`' + ' or `halt` was meant to run and did not, and whether the observation deadline in the epoch\'s budgets was simply too short for the staging cadence. The store is this repository\'s own machinery; if the state is a designed hold or an already-reconciled epoch the read raced, report no-change and name the evidence. ' + NO_CHANGE,
  ].join('\n');
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

function canaryItem(id: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'automerge-canary',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function outcomeItem(cell: AutoMergeCanaryOutcomeCell, repo: string, windowDays: number, degraded: boolean, terminalEpochs: number, outsideWindow: number): CloudBacklogItem {
  const titles: Record<AdverseOutcome, string> = {
    rejected: 'Auto-merge canary keeps rejecting staged proposals',
    'binding-mismatch': 'Auto-merge canary keeps recording binding mismatches',
    'inspection-error': 'Auto-merge canary keeps failing inspection',
  };
  return canaryItem(
    `automerge-canary-${sha(`automerge-canary:${cell.outcome}`)}`,
    titles[cell.outcome],
    outcomePrompt(cell, windowDays, degraded, terminalEpochs, outsideWindow),
    repo,
  );
}

function healthItem(cell: AutoMergeCanaryHealthCell, repo: string, degraded: boolean, terminalEpochs: number, outsideWindow: number): CloudBacklogItem {
  const identity = `automerge-canary:store-health:${cell.status}:${[...cell.diagnostics].sort().join(',')}`;
  return canaryItem(
    `automerge-canary-${sha(identity)}`,
    'Auto-merge canary store or epoch is degraded or stalled',
    healthPrompt(cell, degraded, terminalEpochs, outsideWindow),
    repo,
  );
}

/**
 * Backlog items for the auto-merge canary store's recurring adverse
 * shadow outcomes and unresolved store/epoch health. Total: any read
 * or fold failure yields no items rather than throwing into discovery.
 */
export async function automergeCanaryBacklogItems(opts: AutoMergeCanaryItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const now = opts.now ?? new Date();
    const readStore = opts.readStore ?? readAutomergeCanaryStore;
    const read = readStore({ now });
    if (read.sourceState === 'missing') return [];

    const nowMs = now.getTime();
    const windowMs = opts.windowMs ?? AUTOMERGE_CANARY_WINDOW_MS;
    const { cells, health, outsideWindow } = foldAutomergeCanaryEvidence(read, { nowMs, windowMs });
    const degraded = read.sourceState === 'degraded';
    const terminalEpochs = read.terminalEpochs.length;
    const windowDays = Math.max(1, Math.round(windowMs / (24 * 60 * 60 * 1000)));
    const limit = Math.max(1, Math.min(opts.limit ?? AUTOMERGE_CANARY_BACKLOG_MAX_ITEMS, AUTOMERGE_CANARY_ITEM_HARD_MAX));

    const items: CloudBacklogItem[] = [];
    for (const cell of cells) {
      items.push(outcomeItem(cell, repo, windowDays, degraded, terminalEpochs, outsideWindow));
    }
    if (health !== null) {
      items.push(healthItem(health, repo, degraded, terminalEpochs, outsideWindow));
    }
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
