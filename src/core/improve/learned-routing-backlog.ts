/**
 * Learned-routing policy-assignment receipts → self-improvement backlog items.
 *
 * Phantom's learned-routing causal admission channel stands on one
 * append-only receipt store: ~/.ashlr/fleet/policy-assignment-receipts
 * (homedir-resolved, independent of ASHLR_HOME), written by
 * mintRoutingAssignmentReceipt (src/core/learning/routing-assignment-receipt.ts)
 * before every daemon dispatch while foundry.intelligence is configured
 * (src/core/daemon/loop.ts), and read complete-bounded by
 * readPolicyAssignmentReceipts (src/core/learning/policy-assignment-receipts.ts).
 * inspectRoutingLearningAuthority (src/core/run/learned-router.ts) folds that
 * read — plus the decisions ledger and proposal authorities — into the
 * RoutingLearningAuthority verdict that decides whether learned routing may
 * steer operationally (operationalSteering) or only observe.
 *
 * Until now that verdict reached exactly one surface: `phm fleet status`,
 * a point-in-time report nobody folds into backlog work. Four recorded
 * states of the channel were invisible to `phm improve discover`:
 *
 *  - A DEGRADED store read. The reader is fail-closed: unreadable or
 *    unsafe partitions, invalid rows, an exceeded bound or a mid-read
 *    mutation collapse to sourceState 'degraded', and with
 *    requireComplete the caller gets zero receipts — so the authority
 *    verdict records assignment-source-degraded and
 *    assignment-denominator-incomplete blockers on every evaluation while
 *    operationalSteering stays inactive. Meanwhile the mint path keeps
 *    running best-effort (loop.ts wraps it in try/catch and ignores the
 *    returned disposition), so writers may be appending into a ledger
 *    nobody can read — the same evidence-capture failure class the
 *    sibling skill-evidence feed exposes for the card corpus.
 *
 *  - A MISSING store while armed. foundry.intelligence configured means
 *    learnedRoutingActive and a mint attempt per dispatch — but the mint
 *    returns 'failed'/'invalid' without throwing for every pre-write
 *    failure (no existing provenance key at
 *    ~/.ashlr/foundry/provenance.key — loadExistingProvenanceKey never
 *    creates it — an unresolvable item repo, a degenerate candidate set,
 *    unsafe store storage), and loop.ts swallows both the throw and the
 *    disposition. The store root simply never appears, the read reports
 *    'missing' forever, and the authority records
 *    'assignment-source-missing' — a fully silent capture outage. The
 *    'missing' cell therefore requires BOTH the armed config AND recorded
 *    dispatch-production events in the window: dispatches provably ran,
 *    so the mint path provably executed and provably wrote nothing. The
 *    cell also folds the durable provenance key's read-only verdict —
 *    loadExistingProvenanceKeyReadOnly reports 'present', 'absent' or
 *    'unsafe' — into its prompt, so the dominant pre-write suspect is
 *    recorded evidence rather than a manual check the agent must run.
 *
 *  - A HEALTHY store holding ZERO receipts. The same silent capture
 *    outage one directory level deeper: recordPolicyAssignmentReceipt
 *    creates the store root in prepareDirectories — which runs only
 *    AFTER the provenance key loads, the receipt input validates and
 *    createWithKey builds the receipt — so a present-but-empty root
 *    proves at least one mint attempt got that far, then failed or was
 *    interrupted before publishReceiptWithoutClobber could hard-link a
 *    receipt into place. Lock acquisition, verifyDirectories,
 *    interrupted-publication recovery and the stage/hard-link/fsync
 *    publication each return 'failed'/'conflicted'/'invalid' without
 *    throwing, and residue-free failures (a lock timeout, a refused
 *    hard-link, an oversized-serialized 'invalid') leave the directory
 *    clean enough to keep reading 'healthy'. inspectRoutingLearningAuthority
 *    records observedSamples=0 — 'sample-floor-unmet' — on every route
 *    evaluation while operationalSteering stays 'inactive'. The
 *    'receipts-empty' cell applies the same armed-config +
 *    in-window-dispatch evidence bar as 'receipts-missing' and folds
 *    the same key verdict, since a key removed or made unsafe after the
 *    root was created fails every later mint at the first gate again.
 *
 *  - A HEALTHY store whose every receipt is structurally inadmissible.
 *    PolicyAssignmentReceiptV1 hardcodes causalIdentifiability:
 *    'not-identifiable' as a literal type, and the reader rejects any row
 *    carrying a different value — so inspectRoutingLearningAuthority's
 *    causalIdentifiable check (receipt.causalIdentifiability ===
 *    'identified') can never pass on V1 evidence. Every sample trips
 *    'assignment-causal-identifiability-unavailable',
 *    operationalSteering stays 'inactive' by construction, and the
 *    receipts' decision-joined outcomes remain observational diagnostics.
 *    That is the channel's deliberate dormancy, not corruption — but it
 *    is a recorded verdict worth surfacing as work exactly like the
 *    skill-evidence 'unselectable' cell: learned routing consumes
 *    outcome evidence that can never steer, and the fix (a V2 receipt
 *    version exposing authenticated pre-exposure causal assignment
 *    evidence, or an honest retirement of the channel) is backlog work,
 *    not a report someone must think to run.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The receipt read is the same complete bounded read
 *    inspectRoutingLearningAuthority performs (requireComplete,
 *    snapshot-verified, fail-closed); the dispatch-evidence read is the
 *    same bounded windowed read dispatchProductionBacklogItems applies,
 *    inspection-only. The durable-key probe is the same strictly
 *    read-only path — it can never create, repair or mutate the key it
 *    reports on. Nothing is written and no network is touched; any
 *    read failure degrades inside its own contract rather than throwing
 *    here.
 *  - Recorded verdicts only. 'degraded' emits on the read's own
 *    sourceState and quotes only its recorded counters and bounded stop
 *    reasons. 'missing' is the clean empty state of a fresh install and
 *    emits only with the armed-config + in-window-dispatch evidence
 *    described above; a healthy read holding zero receipts applies the
 *    same evidence bar for the 'receipts-empty' cell. The dormancy cell
 *    emits only on a healthy read with recorded receipts while the
 *    channel is armed, and the cell disappears on its own once the
 *    store goes missing or degraded.
 *  - Fleet machinery only. The receipt store describes this install's
 *    learned-routing memory, so items emit only for the fleet's own
 *    repository (ashlrai/phantom or its bare phantom shorthand).
 *  - Dedup is downstream. The item id hashes only the cell identity
 *    (receipts-degraded / receipts-missing / receipts-empty /
 *    causal-dormant — never the counters or timestamps), so a refresh
 *    re-derives the same id and
 *    appendUserBacklogItems adds only what is new; shifted counts do not
 *    spawn twin items, and a store that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counters are
 *    quoted only as recorded, the brief names the ledgers, the reader
 *    and mint functions, the report command and where the fix surfaces
 *    live, with the usual no-change escape — including the owner-only
 *    case of provisioning or repairing the host-local key and store.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import { loadConfigReadOnly } from '../config.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readDispatchProductionEventsDetailed,
  type DispatchProductionEventsReadResult,
} from '../fleet/dispatch-production-ledger.js';
import { loadExistingProvenanceKeyReadOnly } from '../foundry/provenance.js';
import {
  readPolicyAssignmentReceipts,
  type PolicyAssignmentReceiptReadResult,
} from '../learning/policy-assignment-receipts.js';

/** Items one call may emit; the cell set is bounded at four. */
export const LEARNED_ROUTING_MAX_ITEMS = 4;
const LEARNED_ROUTING_ITEM_HARD_MAX = 25;
/**
 * Dispatch-evidence window for the capture-outage cells: seven days,
 * the same recurrence window the sibling feeds anchor on — long enough
 * that a quiet week of dispatches still proves the mint path ran.
 */
export const LEARNED_ROUTING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Clock skew tolerated for dispatch events timestamped just past the read instant. */
const LEARNED_ROUTING_FUTURE_SKEW_MS = 60_000;

export interface LearnedRoutingItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Dispatch-evidence window in ms (default LEARNED_ROUTING_WINDOW_MS). */
  windowMs?: number;
  /** Most items one call emits (default LEARNED_ROUTING_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and the dispatch read (default: now). */
  now?: Date;
  /**
   * Injected receipt-store read (tests); skips the store read when set.
   * Same contract as readPolicyAssignmentReceipts({ requireComplete: true }).
   */
  receipts?: PolicyAssignmentReceiptReadResult;
  /**
   * Injected dispatch-production read (tests); consulted only when the
   * receipt store reports 'missing' or reads healthy-but-empty while
   * learned routing is armed. Same contract as
   * readDispatchProductionEventsDetailed.
   */
  dispatches?: DispatchProductionEventsReadResult;
  /**
   * Injected armed verdict (tests): true when foundry.intelligence is
   * configured — the same `intelRaw !== undefined && intelRaw !== null`
   * check loop.ts applies before setting learnedRoutingActive. When
   * unset the fold reads the same loadConfigReadOnly every consumer
   * makes; a config read failure counts as not armed (fail-closed).
   */
  armed?: boolean;
  /**
   * Injected durable-key probe (tests); consulted only when a
   * capture-outage cell (missing or empty) emits. Same verdict contract
   * as probeProvenanceKey — the default runs
   * loadExistingProvenanceKeyReadOnly, strictly read-only.
   */
  provenanceKey?: () => ProvenanceKeyProbe;
}

/**
 * The durable provenance key's read-only verdict for the capture-outage
 * cells:
 * 'present' when loadExistingProvenanceKeyReadOnly returns the 32-byte
 * key, 'absent' when it returns null (no file — the mint's first gate
 * fails 'failed'), 'unsafe' when it throws (unsafe storage — the mint's
 * own read hits the same wall). The probe never creates or repairs: it
 * is the same strictly read-only path observation callers use, so a
 * feed read can never mint or mutate the key it reports on.
 */
export type ProvenanceKeyProbe = 'present' | 'absent' | 'unsafe';

function probeProvenanceKey(): ProvenanceKeyProbe {
  try {
    return loadExistingProvenanceKeyReadOnly() === null ? 'absent' : 'present';
  } catch {
    return 'unsafe';
  }
}

/**
 * Resolve a capture-outage cell's key verdict. An injected probe that
 * throws reads as 'unsafe' — the same verdict the real probe reports
 * when the key file cannot be validated — so a broken seam can never
 * drop the cell or fabricate a healthy key.
 */
function provenanceKeyVerdict(probe: (() => ProvenanceKeyProbe) | undefined): ProvenanceKeyProbe {
  try {
    return (probe ?? probeProvenanceKey)();
  } catch {
    return 'unsafe';
  }
}

const NO_CHANGE = 'If the window has rolled forward, the store read has since returned healthy or missing-clean, the degraded verdict traces to deliberate operator state or an owner-only cause (host-local key or store repair under ~/.ashlr), or this checkout is not the fleet repository the receipts describe — report no-change and name the evidence.';

const RECEIPTS_EVIDENCE = 'The evidence is the policy-assignment receipt read itself: readPolicyAssignmentReceipts (src/core/learning/policy-assignment-receipts.ts) performs the complete bounded, snapshot-verified read of ~/.ashlr/fleet/policy-assignment-receipts that inspectRoutingLearningAuthority (src/core/run/learned-router.ts) applies with requireComplete on every route evaluation — and `phm fleet status --json` exposes the same sourceState through its routing-learning surface.';

/**
 * The armed check, mirrored from loop.ts's learnedRoutingActive gate:
 * `routingCfg.foundry?.intelligence` present and non-null. Read through
 * the same loadConfigReadOnly every improve consumer uses; any failure
 * resolves to not-armed so a broken config can never fabricate cells.
 */
function learnedRoutingArmed(override: boolean | undefined): boolean {
  if (override !== undefined) return override;
  try {
    const foundry = loadConfigReadOnly().foundry as Record<string, unknown> | undefined;
    return foundry?.['intelligence'] !== undefined && foundry?.['intelligence'] !== null;
  } catch {
    return false;
  }
}

interface Cell {
  key: string;
  title: string;
  prompt: string;
}

function degradedCell(receipts: PolicyAssignmentReceiptReadResult): Cell {
  const reasons = receipts.stopReasons.length > 0 ? receipts.stopReasons.join(', ') : 'no stop reason recorded';
  return {
    key: 'receipts-degraded',
    title: `Learned-routing receipt store read degraded (${reasons})`,
    prompt: [
      `Phantom's learned-routing policy-assignment receipt read reported degraded: the complete bounded read of ~/.ashlr/fleet/policy-assignment-receipts ${receipts.sourcePresent ? `scanned ${receipts.filesRead} file(s) / ${receipts.bytesRead} byte(s)` : 'found the store root absent or unsafe'} and recorded stop reasons [${reasons}] — ${receipts.invalidFiles} invalid file(s), limitExceeded=${receipts.limitExceeded}.`,
      '',
      `On degraded with requireComplete the reader returns zero receipts, so inspectRoutingLearningAuthority (src/core/run/learned-router.ts) records assignment-source-degraded and assignment-denominator-incomplete blockers on every route evaluation and operationalSteering can never leave 'inactive' — while \`phm fleet status --json\` is the only surface that shows the verdict. The mint path keeps running regardless: src/core/daemon/loop.ts calls mintRoutingAssignmentReceipt before every dispatch while foundry.intelligence is configured, wrapped in try/catch with the returned disposition ignored, so writers may be appending into a ledger nobody can read.`,
      '',
      `${RECEIPTS_EVIDENCE} The reader's degraded verdict covers: identity-key-unavailable (the provenance key ~/.ashlr/foundry/provenance.key missing or unsafe — mint fails 'failed' before writing), unsafe-storage (permissions/ownership/symlink drift on the store directories), invalid-file (rows failing the isPolicyAssignmentReceiptV1 guard — schema drift or tampering; forged rows are dropped, never trusted), source-mutated (the directory snapshot changed mid-read), file-limit/byte-limit (the store outgrew MAX_RECEIPT_FILES / MAX_RECEIPT_BYTES in policy-assignment-receipts.ts) and io-error.`,
      '',
      'Find out which stop reason fired and why: inspect the store partitions\' permissions and ownership and the newest receipt files for schema drift; fix the writer schema, the reader bounds or the key/storage provisioning in this repository\'s src/ where the cause lives. The receipt store and the provenance key are host-local owner state — repairing the files themselves is owner-only. ' + NO_CHANGE,
    ].join('\n'),
  };
}

const KEY_VERDICT_TEXT: Record<ProvenanceKeyProbe, string> = {
  absent: `The durable-key probe — loadExistingProvenanceKeyReadOnly (src/core/foundry/provenance.ts), the strictly read-only variant observation callers use so a read can never unlink or fsync — reports NO valid key at ~/.ashlr/foundry/provenance.key: mintRoutingAssignmentReceipt returns 'failed' at its first gate on exactly this state, which alone is sufficient to explain zero receipts. The key's only creation path is loadOrCreateKey on the proposal-signing lane — the mint deliberately never creates it — so an armed install whose authority setup never provisioned the key reproduces this cell exactly.`,
  present: `The durable-key probe reports a valid key at ~/.ashlr/foundry/provenance.key, so the mint's first gate is NOT the blocker — the failure sits in the remaining pre-write gates (an unresolvable item repo, a missing objective hash, a degenerate candidate set) or in the receipt-store write itself (~/.ashlr/fleet must exist and be writable by the daemon).`,
  unsafe: `The durable-key probe threw on ~/.ashlr/foundry/provenance.key — unsafe permissions, ownership or link state — and mintRoutingAssignmentReceipt hits the same wall: loadExistingProvenanceKey throws, the outer catch returns 'failed', and zero receipts is the recorded result. Repairing the key file itself is owner-only host state.`,
};

function missingCell(dispatchEvents: number, windowDays: number, keyProbe: ProvenanceKeyProbe): Cell {
  return {
    key: 'receipts-missing',
    title: 'Learned routing armed but assignment receipt store missing',
    prompt: [
      `foundry.intelligence is configured, so src/core/daemon/loop.ts sets learnedRoutingActive and calls mintRoutingAssignmentReceipt before every daemon dispatch — yet the complete bounded read of ~/.ashlr/fleet/policy-assignment-receipts reports sourceState 'missing': the store root does not exist and zero assignment receipts have ever been recorded, while ${dispatchEvents} dispatch-production event(s) in the last ${windowDays} day(s) prove dispatches ran.`,
      '',
      `The mint is deliberately best-effort and silent: loop.ts wraps it in try/catch and ignores the returned disposition, and mintRoutingAssignmentReceipt (src/core/learning/routing-assignment-receipt.ts) returns 'failed'/'invalid' without throwing for every pre-write failure — a missing provenance key (loadExistingProvenanceKey reads ~/.ashlr/foundry/provenance.key and never creates it; only the proposal-signing path's loadOrCreateKey does), an unresolvable item repo, a degenerate candidate set, or unsafe store storage all fail invisibly. inspectRoutingLearningAuthority records 'assignment-source-missing' on every route evaluation; the causal admission channel has zero evidence and operationalSteering can never leave 'inactive'.`,
      '',
      KEY_VERDICT_TEXT[keyProbe],
      '',
      `With the key verdict recorded above, the remaining pre-write gates to check are the daemon's dispatched items' resolvable repos and objective hashes and ~/.ashlr/fleet's writability; fix the provisioning or mint-input cause in this repository's src/. If the learned-routing channel should stay off, removing foundry.intelligence is the honest fix — report no-change and name the evidence. ` + NO_CHANGE,
    ].join('\n'),
  };
}

const EMPTY_NO_CHANGE = 'If the window has rolled forward, the store has since recorded receipts (the causal-dormant cell then owns the verdict), the empty read traces to deliberate operator state or an owner-only cause (host-local key or store repair under ~/.ashlr), or this checkout is not the fleet repository the receipts describe — report no-change and name the evidence.';

function emptyCell(dispatchEvents: number, windowDays: number, keyProbe: ProvenanceKeyProbe): Cell {
  return {
    key: 'receipts-empty',
    title: 'Learned routing armed but assignment receipt store holds zero receipts',
    prompt: [
      `foundry.intelligence is configured, so src/core/daemon/loop.ts sets learnedRoutingActive and calls mintRoutingAssignmentReceipt before every daemon dispatch — yet the complete bounded read of ~/.ashlr/fleet/policy-assignment-receipts reports sourceState 'healthy': the store root exists, passes every directory, permission and snapshot check, and holds ZERO receipt files, while ${dispatchEvents} dispatch-production event(s) in the last ${windowDays} day(s) prove dispatches ran.`,
      '',
      `recordPolicyAssignmentReceipt (src/core/learning/policy-assignment-receipts.ts) creates the store root in prepareDirectories — which runs only AFTER the provenance key loads, the receipt input validates and createWithKey builds the receipt — so an existing empty root proves at least one mint attempt got that far, then failed or was interrupted before publishReceiptWithoutClobber could hard-link a receipt into place. Every step after prepareDirectories fails just as silently: lock acquisition on .policy-assignment-receipts.lock, verifyDirectories, interrupted-publication recovery and the stage-write / hard-link / fsync publication each return 'failed'/'conflicted'/'invalid' without throwing, and loop.ts swallows both the throw and the disposition — a persistent post-prepare failure reproduces this cell exactly while leftover stage files would instead surface as the degraded cell's invalid-file stop reason. inspectRoutingLearningAuthority records observedSamples=0 ('sample-floor-unmet') on every route evaluation; the causal admission channel has zero evidence and operationalSteering can never leave 'inactive'.`,
      '',
      `The durable-key probe reports the key's CURRENT state — the root's existence proves an earlier mint passed that gate, but a key removed or made unsafe since then fails every later mint at the first gate again. ${KEY_VERDICT_TEXT[keyProbe]}`,
      '',
      `With the key verdict recorded above, the remaining suspects are the post-prepare write path itself: whether another process holds the store lock past lockWaitMs, whether the stage and target files' permissions, ownership or link counts fail the privateFile checks, and whether the filesystem refuses the no-clobber hard-link publication (a filesystem without hard-link support fails every publish while leaving the store clean). The store and key are host-local owner state — repairing them is owner-only; if the learned-routing channel should stay off, removing foundry.intelligence is the honest fix. ` + EMPTY_NO_CHANGE,
    ].join('\n'),
  };
}

function dormantCell(receipts: PolicyAssignmentReceiptReadResult): Cell {
  const count = receipts.receipts.length;
  return {
    key: 'causal-dormant',
    title: `Learned-routing causal channel dormant: ${count} receipt(s), none identifiable`,
    prompt: [
      `Phantom's policy-assignment receipt store reads healthy and holds ${count} recorded receipt(s), but every one is schemaVersion 1: policy-assignment-receipts.ts hardcodes causalIdentifiability: 'not-identifiable' as a literal type and the reader rejects any row carrying a different value — so inspectRoutingLearningAuthority's causalIdentifiable check (receipt.causalIdentifiability === 'identified', src/core/run/learned-router.ts) can never pass on this evidence. Every sample built from these receipts trips 'assignment-causal-identifiability-unavailable', operationalSteering stays 'inactive' by construction, and the decision-joined outcomes remain observational diagnostics only.`,
      '',
      `The receipts are not corrupt — they carry real authenticated evidence (HMAC digest + attestation verified on every read, preExposureVerified minting before any outcome exists, a deterministic-policy assignment with a recorded candidate set) and join to DecisionEntry rows through dispatchTrajectoryId (run:\${attemptId}). V1 declares them not-identifiable because the assignment was deterministic, not randomized: there is no authenticated counterfactual, so correlational outcomes must not steer routing. That is the channel's deliberate dormancy — but skills and outcomes distilled while it runs can never feed learned routing, and nothing else reports the hold.`,
      '',
      `Find out whether causal identifiability is now achievable: a V2 receipt version needs authenticated, pre-exposure causal assignment evidence (e.g. a committed randomization or propensity record the reader can verify) and must expose causalIdentifiability 'identified' before the admission gate can open — the downstream plumbing (receipt-to-sample join, cohort checks, the per-stratum sample floor in evaluateRoutingLearningAuthority) is already in place. Shipping that evidence contract, or deciding the deterministic channel stays observational and removing foundry.intelligence, are the honest resolutions; flipping flags or hand-editing the host-signed store is not. ` + NO_CHANGE,
    ].join('\n'),
  };
}

function cellItem(cell: Cell, repo: string): CloudBacklogItem {
  const id = `learned-routing-${createHash('sha256').update(`learned-routing:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: cell.prompt,
    area: 'learned-routing',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for learned-routing assignment-receipt verdicts: the
 * store's degraded bounded read, the armed-but-missing and
 * armed-but-empty capture outages, and the healthy-store V1 dormancy
 * verdict. Total: another repository, an injected or real read failure,
 * or a clean unarmed install yields no items rather than throwing into
 * discovery.
 */
export async function learnedRoutingBacklogItems(opts: LearnedRoutingItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const windowMs = opts.windowMs ?? LEARNED_ROUTING_WINDOW_MS;
    const asOfMs = (opts.now ?? new Date()).getTime();
    const receipts = opts.receipts ?? readPolicyAssignmentReceipts({ requireComplete: true });
    const armed = learnedRoutingArmed(opts.armed);

    const cells: Cell[] = [];
    if (receipts.sourceState === 'degraded') {
      cells.push(degradedCell(receipts));
    } else if (armed) {
      // 'missing' and a healthy-but-empty store are the same capture
      // outage one directory level apart: armed dispatches provably ran
      // the mint and provably zero receipts persist.
      if (receipts.sourceState === 'missing' || receipts.receipts.length === 0) {
        const dispatches = opts.dispatches ?? readDispatchProductionEventsDetailed({
          sinceMs: asOfMs - windowMs,
          asOfMs,
          inspectionOnly: true,
          canonicalTimestamps: true,
        });
        const windowStart = asOfMs - windowMs;
        const inWindow = dispatches.events.filter((event) => {
          const atMs = Date.parse(event.ts);
          return Number.isFinite(atMs) && atMs >= windowStart && atMs <= asOfMs + LEARNED_ROUTING_FUTURE_SKEW_MS;
        }).length;
        if (inWindow > 0) {
          const windowDays = Math.round(windowMs / (24 * 60 * 60 * 1000));
          const keyProbe = provenanceKeyVerdict(opts.provenanceKey);
          cells.push(receipts.sourceState === 'missing'
            ? missingCell(inWindow, windowDays, keyProbe)
            : emptyCell(inWindow, windowDays, keyProbe));
        }
      } else {
        cells.push(dormantCell(receipts));
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? LEARNED_ROUTING_MAX_ITEMS, LEARNED_ROUTING_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
