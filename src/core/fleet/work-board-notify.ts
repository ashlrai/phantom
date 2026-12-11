/** Board → source-thread notifier for Mason/Dot's Nov12 22:29 + 22:30 ET
 * orders: only meaningful work-state changes go back to the thread the
 * request came from — ASSIGNED (named owner + durable claim receipt),
 * BLOCKED (named dependency) and VERIFIED (every supplied PR, head,
 * tests or artifact field).
 * RUNNING and RECEIVED stay silent; conversational acknowledgments are
 * never posted.
 *
 * The module is transport-free: `sendNotifications` replies through
 * channel senders the caller injects, so the daemon, the CLI or a test can
 * wire the real bus/Slack paths without this file knowing a credential.
 * Once-only is durable, not incidental: a JSONL ledger under
 * `~/.ashlr-runs/work-board-notify/` dedupes across passes, and a row is
 * appended only after a send returns a durable receipt. A failed send
 * writes no ledger row and retries on the next pass; its outcome —
 * like every plan drop — is journaled to `attempts.jsonl` beside the
 * ledger so the self-improvement fold can see what sent.jsonl
 * deliberately omits. Delta-backed rows dedupe
 * exact normalized evidence and thread bindings, including on reentry.
 * Legacy state-only rows conservatively fence state entries because their
 * delivered evidence is unknown; same-state changes remain eligible. The
 * state key stays exposed for Set-based callers. Labels and claim
 * owners are untrusted data and grant no authority. */
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isSlackChannelId, isSlackTeamId, isSlackTs, parseSlackThreadRef } from '../agents/slack-network.js';
import type { WorkBoardResult } from '../comms/work-board.js';
import type { WorkItemEvidence, WorkItemState } from '../comms/work-item-state.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { ensurePrivateDirectory, readPrivateFileCapped, writePrivateFileAtomic } from '../verse/preferences.js';

/** The only to-states that ever post; RUNNING and RECEIVED stay silent. */
export const BOARD_NOTIFY_STATES = ['ASSIGNED', 'BLOCKED', 'VERIFIED'] as const;
export type BoardNotifyState = typeof BOARD_NOTIFY_STATES[number];

/** One board item as the notifier needs it: the shared `listWorkBoard`
 * row plus the blocker/verification evidence the listing drops. */
export interface BoardSnapshotItem {
  id: string;
  state: WorkItemState;
  asOf: string;
  source: string;
  owner: string | null;
  claimReceipt: string | null;
  channel: string;
  channelRef: string | null;
  blocker: WorkItemEvidence['blocker'] | null;
  verified: WorkItemEvidence['verified'] | null;
}

const usablePr = (pr: unknown): pr is number => typeof pr === 'number' && Number.isSafeInteger(pr) && pr > 0;

/** Enrich a work-board listing with the blocker/verified evidence each
 * item's own classification already used. `readEvidence` is the only I/O
 * seam; items in other states need none and stay unenriched. */
export function snapshotBoard(
  board: WorkBoardResult,
  readEvidence?: (itemId: string) => WorkItemEvidence | undefined,
): BoardSnapshotItem[] {
  return board.items.map(item => {
    let blocker: BoardSnapshotItem['blocker'] = null;
    let verified: BoardSnapshotItem['verified'] = null;
    if ((item.state === 'BLOCKED' || item.state === 'VERIFIED') && readEvidence) {
      try {
        const evidence = readEvidence(item.id);
        blocker = evidence?.blocker ?? null;
        verified = evidence?.verified ? { ...evidence.verified } : null;
        if (verified && !usablePr(verified.pr)) delete verified.pr;
      } catch { /* A failed evidence read leaves nulls: the planner drops it loud. */ }
    }
    return { ...item, blocker, verified };
  });
}

export interface BoardTransitionEvidence {
  asOf: string;
  source: string;
  owner?: string;
  claimReceipt?: string;
  dependency?: string;
  evidenceAt?: string;
  evidenceSource?: string;
  pr?: number;
  head?: string;
  tests?: string;
  artifact?: string;
}

export interface BoardTransition {
  itemId: string;
  /** Previous state; null when the item first appears on the board. */
  from: WorkItemState | null;
  to: WorkItemState;
  evidence: BoardTransitionEvidence;
  /** Envelope channel label ('bus' for legacy envelopes carrying none). */
  sourceChannel: string;
  /** Exact channel_ref the request came in on, or null. */
  sourceThread: string | null;
}

function transitionEvidence(item: BoardSnapshotItem): BoardTransitionEvidence {
  const evidence: BoardTransitionEvidence = { asOf: item.asOf, source: item.source };
  if (item.owner !== null) evidence.owner = item.owner;
  if (item.claimReceipt !== null) evidence.claimReceipt = item.claimReceipt;
  if (item.state === 'BLOCKED' && item.blocker) {
    evidence.dependency = item.blocker.dependency;
    evidence.evidenceAt = item.blocker.at;
    evidence.evidenceSource = item.blocker.source;
  }
  if (item.state === 'VERIFIED' && item.verified) {
    const { pr, head, tests, artifact } = item.verified;
    evidence.evidenceAt = item.verified.at;
    evidence.evidenceSource = item.verified.source;
    if (pr !== undefined) evidence.pr = pr;
    if (head !== undefined) evidence.head = head;
    if (tests !== undefined) evidence.tests = tests;
    if (artifact !== undefined) evidence.artifact = artifact;
  }
  return evidence;
}

/** Diff two board snapshots into per-item transitions. Items that
 * vanished produce nothing. A state change always transitions; a
 * same-state item transitions only when its meaningful delta — the
 * normalized evidence plus channel/thread binding — actually moved, so
 * asOf-only or irrelevant-field churn stays silent. */
export function diffBoard(
  prev: readonly BoardSnapshotItem[],
  next: readonly BoardSnapshotItem[],
): BoardTransition[] {
  const before = new Map(prev.map(item => [item.id, item]));
  const transitions: BoardTransition[] = [];
  for (const item of next) {
    const prior = before.get(item.id);
    if (prior && prior.state === item.state) {
      if (!(BOARD_NOTIFY_STATES as readonly string[]).includes(item.state)) continue;
      if (snapshotDeltaMaterial(prior) === snapshotDeltaMaterial(item)) continue;
    }
    transitions.push({
      itemId: item.id,
      from: prior?.state ?? null,
      to: item.state,
      evidence: transitionEvidence(item),
      sourceChannel: item.channel,
      sourceThread: item.channelRef,
    });
  }
  return transitions;
}

export interface BoardNotice {
  itemId: string;
  state: BoardNotifyState;
  asOf: string;
  /** sha256 prefix of the meaningful-delta material; the durable dedupe
   * identity and the sender idempotency input. */
  delta: string;
  /** The bounded evidence line the thread needs: owner + claim receipt,
   * the dependency, or the labeled verification fields. */
  detail: string;
  /** Evidence source label, e.g. `claim:<receipt>` or `bus-reply:<id>`. */
  source: string;
  /** One line with state, as-of time, detail, outcome provenance and source. */
  text: string;
  sourceChannel: string;
  sourceThread: string | null;
}

export interface BoardPlanDrop {
  itemId: string;
  state: WorkItemState;
  reason: string;
  /** Envelope channel label the notice would have routed to. */
  channel: string;
  /** Exact channel_ref the notice would have replied into, or null. */
  thread: string | null;
}

export interface BoardNotifyPlan {
  notices: BoardNotice[];
  dropped: BoardPlanDrop[];
}

/** One printable line; ids, owners and dependency text are untrusted. */
const field = (value: string, max: number): string =>
  value.replace(/[\r\n\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, char => char === '\u200c' || char === '\u200d' ? char : '?')
    .slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trim();

export function boardNotifyLedgerKey(itemId: string, state: string, delta?: string): string {
  return delta === undefined ? `${itemId} ${state}` : `${itemId} ${state} ${delta}`;
}

// Internal provenance keys preserve the public state key without conflating
// legacy state-only proof with modern delta-backed receipts.
const provenanceKey = (itemId: string, state: string, kind: 'legacy' | 'modern'): string =>
  JSON.stringify(['board-notify-provenance', itemId, state, kind]);

const normDeltaField = (v: string | null | undefined): string => (v ?? '').replace(/\s+/g, ' ').trim();

function slackIdentity(ref: string | null): string | null {
  if (ref === null) return null;
  const parsed = parseSlackThreadRef(ref);
  const parts = parsed ? [parsed.teamId, parsed.channelId, parsed.rootTs] : ref.split('/');
  if (parts.length !== 3 || !isSlackTeamId(parts[0]) || !isSlackChannelId(parts[1]) || !isSlackTs(parts[2])) return null;
  const [seconds, fraction] = parts[2]!.split('.') as [string, string];
  return JSON.stringify([parts[0], parts[1], seconds.replace(/^0+/, '') || '0', fraction.replace(/0+$/, '')]);
}

const slackReceipts = new WeakMap<ReadonlySet<string>, Array<{ item: string; state: string; thread: string; delta: string }>>();

/** The evidence fields a meaningful delta is computed from. */
export interface BoardNotifyDeltaFields {
  state: WorkItemState;
  channel: string;
  thread: string | null;
  owner?: string | null;
  claimReceipt?: string | null;
  dependency?: string | null;
  pr?: number;
  head?: string | null;
  tests?: string | null;
  artifact?: string | null;
}

/** Canonical meaningful-delta material for a postable state: the
 * normalized evidence the thread needs (ASSIGNED owner+claim, BLOCKED
 * dependency, VERIFIED pr/head/tests/artifact, plus complete receipt-backed
 * ownership for either outcome) bound to the channel and
 * thread it routes to, so a reroute is a new identity. `asOf` and the
 * source label are excluded — they move every pass and would defeat
 * dedupe. Returns null for silent states or missing evidence; the
 * planner drops those loud before keying. */
export function boardNotifyDeltaMaterial(f: BoardNotifyDeltaFields): string | null {
  let core: Record<string, string | number | null>;
  if (f.state === 'ASSIGNED') {
    const owner = normDeltaField(f.owner), claim = normDeltaField(f.claimReceipt);
    if (owner === '' || claim === '') return null;
    core = { owner, claim };
  } else if (f.state === 'BLOCKED') {
    const dependency = normDeltaField(f.dependency);
    if (dependency === '') return null;
    core = { dependency };
  } else if (f.state === 'VERIFIED') {
    const head = normDeltaField(f.head), tests = normDeltaField(f.tests), artifact = normDeltaField(f.artifact);
    if (!usablePr(f.pr) && head === '' && tests === '' && artifact === '') return null;
    core = { pr: usablePr(f.pr) ? f.pr : null, head: head === '' ? null : head, tests: tests === '' ? null : tests, artifact: artifact === '' ? null : artifact };
  } else return null;
  if (f.state === 'BLOCKED' || f.state === 'VERIFIED') {
    const owner = normDeltaField(f.owner), claim = normDeltaField(f.claimReceipt);
    // Partial attribution stays byte-for-byte compatible with prior receipts.
    // Claims identify coordination changes; they grant no execution authority.
    if (owner !== '' && claim !== '') core = { ...core, owner, claim };
  }
  const identity = f.channel === 'slack' ? slackIdentity(f.thread) : null;
  return JSON.stringify({ channel: f.channel, thread: identity === null ? f.thread : { slackIdentity: identity }, ...core });
}

/** Fixed-width digest of the delta material; carried on notices, ledger
 * rows and sender idempotency ids. */
export function boardNotifyDeltaDigest(material: string): string {
  return createHash('sha256').update(material).digest('hex').slice(0, 24);
}

function snapshotDeltaMaterial(item: BoardSnapshotItem): string | null {
  return boardNotifyDeltaMaterial({
    state: item.state, channel: item.channel, thread: item.channelRef,
    owner: item.owner, claimReceipt: item.claimReceipt,
    dependency: item.blocker?.dependency ?? null,
    pr: item.verified?.pr,
    head: item.verified?.head ?? null, tests: item.verified?.tests ?? null, artifact: item.verified?.artifact ?? null,
  });
}

function transitionDeltaMaterial(t: BoardTransition): string | null {
  return boardNotifyDeltaMaterial({
    state: t.to, channel: t.sourceChannel, thread: t.sourceThread,
    owner: t.evidence.owner ?? null, claimReceipt: t.evidence.claimReceipt ?? null,
    dependency: t.evidence.dependency ?? null, pr: t.evidence.pr,
    head: t.evidence.head ?? null, tests: t.evidence.tests ?? null, artifact: t.evidence.artifact ?? null,
  });
}

/** Compose the single-line thread message; the whole line is scrubbed so
 * a secret-looking substring in untrusted evidence can never ride out. */
export function boardNoticeText(state: BoardNotifyState, itemId: string, asOf: string, detail: string, source: string,
  outcome?: Pick<BoardTransitionEvidence, 'evidenceAt' | 'evidenceSource'>): string {
  const evidenceAt = outcome?.evidenceAt;
  const date = typeof evidenceAt === 'string' ? evidenceAt.trim() : '';
  // Require an explicit ISO timestamp and reject impossible calendar dates.
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(date);
  const day = match?.[1];
  const validDay = day !== undefined && !Number.isNaN(Date.parse(`${day}T00:00:00Z`))
    && new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
  const validDate = validDay && !Number.isNaN(Date.parse(date));
  let provenance = '';
  if (state !== 'ASSIGNED' && outcome !== undefined) {
    const evidenceSource = typeof outcome.evidenceSource === 'string'
      ? field(scrubSecrets(outcome.evidenceSource), 120)
      : '';
    provenance = ` (evidence date: ${validDate ? field(date, 40) : 'unknown'}; evidence source: ${evidenceSource || 'unknown'})`;
  }
  return scrubSecrets(`${state} ${field(itemId, 80)} as of ${field(asOf, 40)} — ${detail}${provenance} (source: ${field(source, 120)})`);
}

/** VERIFIED detail budget: at most 1600 printable characters (three
 * 512-character fields, labels, separators and PR number). Snapshot-reader
 * evidence fits in full. Oversized direct inputs reserve space for an
 * explicit omission marker; scrub BEFORE bounding to avoid partial secrets. */
function proofField(value: string): string {
  const clean = field(scrubSecrets(value), Infinity);
  const omitted = ' [... omitted]';
  return clean.length <= 512 ? clean : `${clean.slice(0, 512 - omitted.length).replace(/[\uD800-\uDBFF]$/, '')}${omitted}`;
}

/** The bounded evidence a postable state cites: ASSIGNED names the owner
 * with its durable claim receipt labeled alongside, BLOCKED names the
 * dependency, and VERIFIED joins every supplied field with its label so
 * combined evidence stays parseable. A lone artifact already cites
 * itself, so it keeps the unlabeled single-field form. Every untrusted
 * value goes through `field` or `proofField`, keeping the line single and bounded. */
function detail(t: BoardTransition, state: BoardNotifyState): string | null {
  const e = t.evidence;
  if (state === 'ASSIGNED') {
    if (!e.owner || !e.claimReceipt) return null;
    return `${field(e.owner, 120)} (claim ${field(e.claimReceipt, 160)})`;
  }
  if (state === 'BLOCKED') return e.dependency ? proofField(e.dependency) : null;
  const parts: string[] = [];
  if (usablePr(e.pr)) parts.push(`PR #${e.pr}`);
  if (normDeltaField(e.head)) parts.push(`head ${proofField(e.head!)}`);
  if (normDeltaField(e.tests)) parts.push(`tests ${proofField(e.tests!)}`);
  if (normDeltaField(e.artifact)) parts.push(parts.length === 0 ? proofField(e.artifact!) : `artifact ${proofField(e.artifact!)}`);
  return parts.length === 0 ? null : parts.join(' ');
}

/** The evidence each postable state must cite; null means it may post. */
export function missingNoticeEvidence(t: BoardTransition, state: BoardNotifyState): string | null {
  const e = t.evidence;
  if (state === 'ASSIGNED') {
    if (!normDeltaField(e.owner)) return 'ASSIGNED dropped: no named owner';
    if (!normDeltaField(e.claimReceipt)) return 'ASSIGNED dropped: no durable claim receipt';
    return null;
  }
  if (state === 'BLOCKED') {
    return normDeltaField(e.dependency) ? null : 'BLOCKED dropped: no dependency named';
  }
  if (usablePr(e.pr) || normDeltaField(e.head) || normDeltaField(e.tests) || normDeltaField(e.artifact)) return null;
  return 'VERIFIED dropped: no PR, head or test artifact';
}

/** Keep only the transitions worth posting: a postable to-state with its
 * required evidence that the sent ledger has not already recorded.
 * Every drop is logged with its reason; nothing is invented to fill one. */
export function planNotifications(
  transitions: readonly BoardTransition[],
  sentLedger: ReadonlySet<string>,
  log?: (line: string) => void,
): BoardNotifyPlan {
  const notices: BoardNotice[] = [];
  const dropped: BoardPlanDrop[] = [];
  const planned = new Set<string>();
  for (const t of transitions) {
    if (!(BOARD_NOTIFY_STATES as readonly string[]).includes(t.to)) continue;
    const state = t.to as BoardNotifyState;
    const missing = missingNoticeEvidence(t, state);
    if (missing !== null) {
      dropped.push({ itemId: t.itemId, state, reason: missing, channel: t.sourceChannel, thread: t.sourceThread });
      try { log?.(`board-notify ${t.itemId}: ${missing}`); } catch { /* logging never breaks the plan */ }
      continue;
    }
    const material = transitionDeltaMaterial(t);
    if (material === null) continue; // unreachable: missingNoticeEvidence already proved the fields
    const delta = boardNotifyDeltaDigest(material);
    const deltaKey = boardNotifyLedgerKey(t.itemId, state, delta);
    // Old rows retain the raw thread and digest. Rebuild only that exact
    // material, after verifying its physical identity, to preserve receipts.
    const identity = t.sourceChannel === 'slack' ? slackIdentity(t.sourceThread) : null;
    const oldReceipt = identity !== null && (slackReceipts.get(sentLedger) ?? []).some(row => {
        if (row.item !== t.itemId || row.state !== state || slackIdentity(row.thread) !== identity) return false;
        const raw = JSON.parse(material) as Record<string, unknown>;
        raw.thread = row.thread;
        return boardNotifyDeltaDigest(JSON.stringify(raw)) === row.delta;
    });
    const entryKey = boardNotifyLedgerKey(t.itemId, state);
    // A bare state key supplied by an older Set caller is legacy proof.
    // Mixed ledgers retain the legacy fence even after modern deliveries.
    const legacy = sentLedger.has(provenanceKey(t.itemId, state, 'legacy'))
      || (sentLedger.has(entryKey) && !sentLedger.has(provenanceKey(t.itemId, state, 'modern')));
    const entered = t.from !== t.to;
    if (sentLedger.has(deltaKey) || oldReceipt || planned.has(deltaKey) || (entered && legacy)) {
      dropped.push({ itemId: t.itemId, state, reason: `${state} dropped: already notified`, channel: t.sourceChannel, thread: t.sourceThread });
      continue;
    }
    planned.add(deltaKey);
    const text = detail(t, state);
    if (text === null) continue; // unreachable: missingNoticeEvidence already proved a detail
    notices.push({
      itemId: t.itemId, state, asOf: t.evidence.asOf, delta, detail: text,
      source: t.evidence.source,
      text: boardNoticeText(state, t.itemId, t.evidence.asOf, text, t.evidence.source, t.evidence),
      sourceChannel: t.sourceChannel, sourceThread: t.sourceThread,
    });
  }
  return { notices, dropped };
}

export interface BoardSendReceipt {
  /** 'sent' and 'duplicate' are durable receipts; anything else is not ledgered. */
  status: 'sent' | 'duplicate' | 'refused' | 'unavailable';
  reason?: string;
  /** Sender-side receipt label (e.g. `bus-reply:<id>`); never a secret. */
  receipt?: string;
}

export type BoardNotifySender = (notice: BoardNotice) => Promise<BoardSendReceipt> | BoardSendReceipt;
export type BoardNotifySenders = Readonly<Partial<Record<string, BoardNotifySender>>>;

export interface BoardSendResult {
  notice: BoardNotice;
  /** 'no-sender' when no sender is injected for the source channel. */
  status: 'sent' | 'duplicate' | 'refused' | 'unavailable' | 'no-sender';
  reason?: string;
}

export interface BoardNotifyLedgerRow {
  v: 1;
  at: string;
  itemId: string;
  state: BoardNotifyState;
  channel: string;
  thread: string | null;
  receipt: string | null;
  /** Delta digest of the delivered meaningful change; absent on rows
   * written before delta dedupe existed (legacy rows). */
  delta?: string;
}

const LEDGER_FILE = 'sent.jsonl';
const SNAPSHOT_FILE = 'snapshot.json';
const LEDGER_MAX_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
const SNAPSHOT_MAX_ITEMS = 200;
const boundedString = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** `~/.ashlr-runs/work-board-notify` — alongside the other durable fleet state. */
export function boardNotifyDir(runsDir?: string): string {
  const base = runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  return join(base, 'work-board-notify');
}

export function boardNotifyLedgerPath(stateDir: string): string {
  return join(stateDir, LEDGER_FILE);
}

export function boardNotifySnapshotPath(stateDir: string): string {
  return join(stateDir, SNAPSHOT_FILE);
}

const ATTEMPTS_FILE = 'attempts.jsonl';

/** `<stateDir>/attempts.jsonl` — the per-pass outcome journal. sent.jsonl
 * records only durable receipts by design, so plan drops and failed send
 * attempts used to leave no trace outside the overwritten last-run
 * report; this append-only journal is that trace. */
export function boardNotifyAttemptsPath(stateDir: string): string {
  return join(stateDir, ATTEMPTS_FILE);
}

/** One non-delivered notify outcome. 'plan' rows are planner drops
 * (outcome 'drop', reason the planner's bounded drop text); 'send' rows
 * are send results that are not durable receipts (outcome the send
 * status — 'refused', 'unavailable' or 'no-sender'). Delivered
 * 'sent'/'duplicate' results are never journaled: sent.jsonl already
 * owns them. */
export interface BoardNotifyAttemptRow {
  v: 1;
  at: string;
  itemId: string;
  state: string;
  channel: string;
  thread: string | null;
  stage: 'plan' | 'send';
  outcome: string;
  reason: string;
}

/** Build one bounded, scrubbed attempt row; null when the inputs cannot
 * carry the contract (unparseable timestamp, empty identity fields). */
export function boardNotifyAttemptRow(input: {
  at: string;
  itemId: string;
  state: string;
  channel: string;
  thread: string | null;
  stage: 'plan' | 'send';
  outcome: string;
  reason: string;
}): BoardNotifyAttemptRow | null {
  const atMs = Date.parse(input.at);
  if (!Number.isFinite(atMs)) return null;
  const itemId = field(scrubSecrets(input.itemId), 128);
  const channel = field(scrubSecrets(input.channel), 64);
  const state = field(input.state, 32);
  const outcome = field(input.outcome, 32);
  if (itemId === '' || channel === '' || state === '' || outcome === '') return null;
  const thread = input.thread === null ? null : field(scrubSecrets(input.thread), 256);
  return {
    v: 1, at: new Date(atMs).toISOString(), itemId, state, channel,
    thread: thread === '' ? null : thread,
    stage: input.stage, outcome,
    reason: field(scrubSecrets(input.reason), 256),
  };
}

/** Fold one completed pass's plan drops and non-delivered send results
 * into attempt rows — the durable trace sent.jsonl deliberately lacks.
 * Rows the contract cannot carry are skipped, never guessed. */
export function boardNotifyAttemptRows(
  plan: BoardNotifyPlan,
  results: readonly BoardSendResult[],
  at: string,
): BoardNotifyAttemptRow[] {
  const rows: BoardNotifyAttemptRow[] = [];
  for (const drop of plan.dropped) {
    const row = boardNotifyAttemptRow({
      at, itemId: drop.itemId, state: drop.state, channel: drop.channel,
      thread: drop.thread, stage: 'plan', outcome: 'drop', reason: drop.reason,
    });
    if (row !== null) rows.push(row);
  }
  for (const result of results) {
    if (result.status === 'sent' || result.status === 'duplicate') continue;
    const row = boardNotifyAttemptRow({
      at, itemId: result.notice.itemId, state: result.notice.state,
      channel: result.notice.sourceChannel, thread: result.notice.sourceThread,
      stage: 'send', outcome: result.status, reason: result.reason ?? '',
    });
    if (row !== null) rows.push(row);
  }
  return rows;
}

/** Append this pass's attempt rows; creates the private state dir on
 * first use. Best-effort evidence capture — returns ok:false rather than
 * throwing so a journal failure can never change the notify pass. */
export function appendBoardNotifyAttempts(
  stateDir: string,
  rows: readonly BoardNotifyAttemptRow[],
): { ok: true } | { ok: false } {
  try {
    if (rows.length === 0) return { ok: true };
    ensurePrivateDirectory(stateDir);
    const path = boardNotifyAttemptsPath(stateDir);
    appendFileSync(path, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return { ok: true };
  } catch { return { ok: false }; }
}

/** The read contract pending-work surfaces (the unified comms inbox)
 * consume: a bounded newest tail of the attempt journal, validated
 * row-by-row against the writer's contract. The improve backlog fold
 * keeps its own 7-day recurrence read of the same file. */
export interface BoardNotifyAttemptsRead {
  state: 'ok' | 'missing' | 'degraded';
  /** Validated rows, newest first. */
  entries: BoardNotifyAttemptRow[];
  /** The bounded tail cut older bytes — retained rows are a proven floor. */
  truncated?: boolean;
  /** Valid stored rows omitted solely by the projection limit. */
  projectionOmitted?: boolean;
  /** Damaged stored rows skipped and counted — malformed JSON or rows
   * off the writer's contract. Absent only when no per-row count exists. */
  skipped?: number;
}

const ATTEMPTS_TAIL_BYTES = 512 * 1024;
const ATTEMPTS_PROJECTION_LIMIT = 4096;
/** The non-delivered send statuses the writer can journal — 'sent' and
 * 'duplicate' are durable receipts sent.jsonl owns and never appear. */
const ATTEMPT_SEND_OUTCOMES: ReadonlySet<string> = new Set(['refused', 'unavailable', 'no-sender']);

const attemptIsRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const attemptNonEmpty = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;
const attemptBounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

/** Structural validation of one persisted row against the contract
 * `boardNotifyAttemptRow` writes: v:1, a parseable bounded `at`, identity
 * fields inside the writer's caps, a postable state, the stage/outcome
 * pairing the writer can produce ('drop' for plan rows, one of the three
 * non-delivered send statuses for send rows) and a bounded reason.
 * Returns null for a corrupted row so the caller counts it skipped. */
function projectBoardNotifyAttemptRow(value: unknown): BoardNotifyAttemptRow | null {
  if (!attemptIsRecord(value) || value['v'] !== 1) return null;
  const at = value['at'];
  if (typeof at !== 'string' || at.length > 64 || !Number.isFinite(Date.parse(at))) return null;
  const itemId = value['itemId'];
  const state = value['state'];
  const channel = value['channel'];
  const thread = value['thread'];
  const stage = value['stage'];
  const outcome = value['outcome'];
  const reason = value['reason'];
  if (!attemptNonEmpty(itemId, 128)) return null;
  if (typeof state !== 'string' || !(BOARD_NOTIFY_STATES as readonly string[]).includes(state)) return null;
  if (!attemptNonEmpty(channel, 64)) return null;
  if (!(thread === null || attemptBounded(thread, 256))) return null;
  if (stage !== 'plan' && stage !== 'send') return null;
  if (typeof outcome !== 'string' || outcome.length > 32) return null;
  if (stage === 'plan' ? outcome !== 'drop' : !ATTEMPT_SEND_OUTCOMES.has(outcome)) return null;
  if (!attemptBounded(reason, 256)) return null;
  return { v: 1, at, itemId, state, channel, thread, stage, outcome, reason };
}

function parseBoardNotifyAttempts(text: string, limit: number, truncated: boolean): BoardNotifyAttemptsRead {
  const entries: BoardNotifyAttemptRow[] = [];
  let projectionOmitted = false;
  let skipped = 0;
  let degraded = truncated || (text.length > 0 && !text.endsWith('\n'));
  const lines = text.split('\n').filter((line) => line.length > 0);
  // Validate every bounded row even when the projection limit is reached;
  // a damaged row is skipped and counted, never silently dropped.
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = projectBoardNotifyAttemptRow(JSON.parse(lines[i]!));
      if (row === null) { degraded = true; skipped += 1; continue; }
      if (entries.length < limit) entries.push(row);
      else projectionOmitted = true;
    } catch { degraded = true; skipped += 1; }
  }
  return {
    state: degraded ? 'degraded' : 'ok', entries,
    ...(truncated ? { truncated: true } : {}),
    projectionOmitted, skipped,
  };
}

/** Bounded newest-tail read of the attempt journal under the writer's own
 * `boardNotifyDir` resolution — never throws, never locks or writes.
 * 'missing' is a verified-absent journal; a tail that cut older bytes, a
 * torn final line or any damaged row degrades the read, so retained
 * entries are always a proven floor, never the whole journal. */
export async function readBoardNotifyAttemptsJournal(
  options: { runsDir?: string; limit?: number } = {},
): Promise<BoardNotifyAttemptsRead> {
  const limit = Math.max(1, Math.min(options.limit ?? 500, ATTEMPTS_PROJECTION_LIMIT));
  try {
    const tail = await readLedgerTail(
      boardNotifyAttemptsPath(boardNotifyDir(options.runsDir)), ATTEMPTS_TAIL_BYTES);
    if (tail.state === 'missing') return { state: 'missing', entries: [] };
    if (tail.state !== 'read') return { state: 'degraded', entries: [] };
    return parseBoardNotifyAttempts(tail.text, limit, tail.truncated === true);
  } catch {
    return { state: 'degraded', entries: [] };
  }
}

/** Public state keys and exact delta keys, plus internal provenance markers.
 * State-only legacy rows fence reentry; modern rows fence only their exact
 * delta. Mixed history retains the legacy fence. Same-state changes can
 * still send because the snapshot proves a change since the last pass.
 * Unreadable or truncated ledgers fail closed; a missing ledger is empty. */
export function readBoardNotifySent(ledgerPath: string): Set<string> | null {
  const read = readPrivateFileCapped(ledgerPath, LEDGER_MAX_BYTES);
  if (read === null) {
    try { lstatSync(ledgerPath); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    }
    return null;
  }
  if (read.truncated) return null;
  const sent = new Set<string>();
  const receipts: Array<{ item: string; state: string; thread: string; delta: string }> = [];
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown> | null;
      const nonblank = (value: unknown, max: number): value is string =>
        boundedString(value, max) && value.trim().length > 0;
      if (row && !Array.isArray(row) && row.v === 1 && nonblank(row.itemId, 128)
        && typeof row.state === 'string' && (BOARD_NOTIFY_STATES as readonly string[]).includes(row.state)
        && nonblank(row.at, 64) && nonblank(row.channel, 64)
        && (row.thread === null || nonblank(row.thread, 1024))
        && (nonblank(row.receipt, 512) || (row.delta === undefined && row.receipt === null))
        && (row.delta === undefined || nonblank(row.delta, 64))) {
        const itemId = row.itemId, state = String(row.state);
        sent.add(boardNotifyLedgerKey(itemId, state));
        if (typeof row.delta === 'string') {
          sent.add(boardNotifyLedgerKey(itemId, state, row.delta));
          if (row.channel === 'slack' && typeof row.thread === 'string' && slackIdentity(row.thread) !== null) {
            receipts.push({ item: itemId, state, thread: row.thread, delta: row.delta });
          }
          sent.add(provenanceKey(itemId, state, 'modern'));
        } else {
          sent.add(provenanceKey(itemId, state, 'legacy'));
        }
      } else return null;
    } catch { return null; }
  }
  slackReceipts.set(sent, receipts);
  return sent;
}

/** Append one sent row; creates the private state dir on first use. */
export function appendBoardNotifyLedger(ledgerPath: string, row: BoardNotifyLedgerRow): void {
  ensurePrivateDirectory(dirname(ledgerPath));
  appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  chmodSync(ledgerPath, 0o600);
}

function validSnapshotItem(v: unknown): v is BoardSnapshotItem {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const item = v as Record<string, unknown>;
  const states: readonly string[] = ['RECEIVED', 'ASSIGNED', 'RUNNING', 'BLOCKED', 'VERIFIED'];
  const nullableString = (x: unknown, max: number) => x === null || boundedString(x, max);
  const optString = (x: unknown, max: number) => x === undefined || boundedString(x, max);
  const record = (x: unknown): x is Record<string, unknown> =>
    x !== null && typeof x === 'object' && !Array.isArray(x);
  const blockerField = item.blocker, verifiedField = item.verified;
  const blocker = blockerField === null || (record(blockerField)
    && optString(blockerField.dependency, 256) && optString(blockerField.source, 512) && optString(blockerField.at, 64));
  const verified = verifiedField === null || (record(verifiedField)
    && (verifiedField.pr === undefined || usablePr(verifiedField.pr))
    && ['head', 'tests', 'artifact', 'source', 'at'].every(key => optString(verifiedField[key], 512)));
  return boundedString(item.id, 128) && states.includes(String(item.state))
    && boundedString(item.asOf, 64) && boundedString(item.source, 512)
    && nullableString(item.owner, 256) && nullableString(item.claimReceipt, 512)
    && boundedString(item.channel, 64) && nullableString(item.channelRef, 1024)
    && blocker && verified;
}

/** The previous pass's board; null when absent or unreadable — the caller
 * baselines instead of replaying a corrupt past. */
export function readBoardNotifySnapshot(stateDir: string): BoardSnapshotItem[] | null {
  if (!isAbsolute(stateDir)) return null;
  const read = readPrivateFileCapped(boardNotifySnapshotPath(stateDir), SNAPSHOT_MAX_BYTES);
  if (read === null || read.truncated) return null;
  try {
    const parsed = JSON.parse(read.text) as { v?: unknown; items?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.items) || parsed.items.length > SNAPSHOT_MAX_ITEMS
      || !parsed.items.every(validSnapshotItem)) return null;
    return parsed.items;
  } catch { return null; }
}

/** Persist this pass's board for the next diff; never throws. */
export function writeBoardNotifySnapshot(stateDir: string, items: readonly BoardSnapshotItem[]): { ok: true } | { ok: false } {
  try {
    if (!items.every(validSnapshotItem)) return { ok: false };
    ensurePrivateDirectory(stateDir);
    writePrivateFileAtomic(boardNotifySnapshotPath(stateDir),
      JSON.stringify({ v: 1, at: new Date().toISOString(), items }));
    return { ok: true };
  } catch { return { ok: false }; }
}

/** What the next pass diffs against: delivered items advance; items whose
 * planned notice could not be sent keep their previous row (or stay
 * absent when new), so the transition re-fires and the send retries.
 * `preserveUnseen` marks `next` as a bounded projection of the board
 * (listWorkBoard `truncated`): absence from the page is not proof an
 * item vanished, so prior rows for unseen ids are carried forward
 * unchanged — pending baselines survive bounded reads and a later full
 * page still diffs against the real prior state. Carried rows are kept
 * within SNAPSHOT_MAX_ITEMS so the file stays readable; overflow drops
 * the tail, degrading only those items to first-appearance diffs. */
export function snapshotAfterSend(
  prev: readonly BoardSnapshotItem[],
  next: readonly BoardSnapshotItem[],
  pendingItemIds: ReadonlySet<string>,
  opts?: { preserveUnseen?: boolean },
): BoardSnapshotItem[] {
  const before = new Map(prev.map(item => [item.id, item]));
  const seen = new Set(next.map(item => item.id));
  const kept: BoardSnapshotItem[] = [];
  for (const item of next) {
    if (!pendingItemIds.has(item.id)) { kept.push(item); continue; }
    const prior = before.get(item.id);
    if (prior) kept.push(prior);
  }
  if (opts?.preserveUnseen === true) {
    for (const item of prev) {
      if (kept.length >= SNAPSHOT_MAX_ITEMS) break;
      if (!seen.has(item.id)) kept.push(item);
    }
  }
  return kept;
}

/** Send each planned notice in the thread it came from: the sender is
 * chosen by the item's source channel, never another channel. A row is
 * appended to the ledger only after a 'sent' or 'duplicate' receipt, so
 * a failed send retries next pass and a delivered one never repeats.
 * 'sent'/'duplicate' is returned to the caller only when the sender
 * supplied a nonblank receipt AND the durable ledger append succeeded:
 * with no ledger sink, a blank receipt or a throwing append the result
 * is 'unavailable' with a bounded reason, so the caller keeps the item
 * pending and the deterministic sender id makes the retry once-only. */
export async function sendNotifications(
  notices: readonly BoardNotice[],
  opts: {
    senders: BoardNotifySenders;
    ledgerPath?: string;
    appendLedger?: (row: BoardNotifyLedgerRow) => void;
    now?: () => number;
    log?: (line: string) => void;
    /** Per-sender deadline; timeout leaves delivery uncertain and pending. */
    senderTimeoutMs?: number;
  },
): Promise<BoardSendResult[]> {
  const results: BoardSendResult[] = [];
  const timeoutMs = Number.isFinite(opts.senderTimeoutMs) && opts.senderTimeoutMs! > 0
    ? Math.min(opts.senderTimeoutMs!, 2_147_483_647) : 30_000;
  const append = opts.appendLedger
    ?? (opts.ledgerPath ? (row: BoardNotifyLedgerRow) => appendBoardNotifyLedger(opts.ledgerPath!, row) : undefined);
  for (const notice of notices) {
    const sender = opts.senders[notice.sourceChannel];
    if (!sender) {
      results.push({ notice, status: 'no-sender', reason: `no sender for channel ${notice.sourceChannel}` });
      continue;
    }
    if (!append) {
      results.push({ notice, status: 'unavailable', reason: 'no-ledger-sink' });
      continue;
    }
    let receipt: BoardSendReceipt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      receipt = await Promise.race([
        Promise.resolve().then(() => sender(notice)),
        new Promise<BoardSendReceipt>(resolve => {
          timer = setTimeout(() => resolve({ status: 'unavailable', reason: 'sender-timeout' }), timeoutMs);
        }),
      ]);
    } catch { receipt = { status: 'unavailable', reason: 'sender threw' }; }
    finally { if (timer !== undefined) clearTimeout(timer); }
    if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)
      || !['sent', 'duplicate', 'refused', 'unavailable'].includes(receipt.status)) {
      results.push({ notice, status: 'unavailable', reason: 'invalid-sender-receipt' });
      continue;
    }
    if (receipt.status !== 'sent' && receipt.status !== 'duplicate') {
      // Scrub before the 256-code-unit, single-line cap so truncation cannot expose a partial secret.
      const reason = typeof receipt.reason === 'string' && receipt.reason.trim()
        ? field(scrubSecrets(receipt.reason), 256) : '';
      results.push({ notice, status: receipt.status, reason: reason || 'sender-reason-unavailable' });
      continue;
    }
    const senderReceipt = typeof receipt.receipt === 'string' ? receipt.receipt.trim().slice(0, 512) : '';
    if (senderReceipt === '') {
      results.push({ notice, status: 'unavailable', reason: 'missing-sender-receipt' });
      continue;
    }
    try {
      append({
        v: 1, at: new Date((opts.now ?? Date.now)()).toISOString(),
        itemId: notice.itemId, state: notice.state,
        channel: notice.sourceChannel, thread: notice.sourceThread,
        receipt: senderReceipt, delta: notice.delta,
      });
    } catch {
      try { opts.log?.(`board-notify ${notice.itemId}: ledger append failed`); } catch { /* keep going */ }
      results.push({ notice, status: 'unavailable', reason: 'ledger-append-failed' });
      continue;
    }
    results.push({ notice, status: receipt.status });
  }
  return results;
}
