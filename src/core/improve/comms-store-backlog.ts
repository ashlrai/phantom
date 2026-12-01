/**
 * Comms-agent store ledgers → self-improvement backlog items.
 *
 * <runsDir>/comms-agent/ holds the Comms role's private append-only
 * ledgers (src/core/comms-agent/store.ts): drafts.jsonl (one CommsDraft
 * snapshot per line via appendDraft, last-line-per-id via listDrafts),
 * send-log.jsonl (one SendLogEntry per completed send via
 * appendSendLog, read by readSendLog), archive.jsonl (one archived
 * message row per line via appendArchive, ids read by readArchiveIds
 * for intake dedupe) and owner-thread.jsonl (one OwnerThreadNotice per
 * newly recorded draft via appendOwnerNotice in run.ts rememberDraft —
 * a ledger nothing reads). inbox.json is an atomically rewritten
 * document and runs.jsonl is already folded by comms-run-backlog.ts,
 * so neither is covered here.
 *
 * The gap this feed covers is the same silent-drop shape the drafts
 * store feed covers one directory over: every reader validates each
 * retained line and DROPS what fails — unparseable JSON or a row off
 * the contract — then reports only a point-in-time `skipped` count on
 * the status read that nobody trends. A dropped drafts line is a reply
 * draft listDrafts can never return: a pending record that fails the
 * gate never reaches `phm comms-agent drafts` or the pass's pending
 * count, so the owner is never asked to approve the reply, and a
 * dropped 'sent' resolution leaves the pending record standing so a
 * later pass can draft or deliver the same reply again. A dropped
 * archive line can hide an archived id, letting a re-delivered message
 * resurrect into the pending inbox — the failure readArchiveIds'
 * skipped count exists to report. owner-thread.jsonl is worse: no code
 * path reads it, so off-contract or torn lines accumulate with zero
 * consumers and zero signal, and a valid notice can name a draftId the
 * drafts store can no longer produce.
 *
 * commsStoreBacklogItems carries the bounded reads into discoverBacklog:
 * each ledger whose retained tail already holds COMMS_STORE_MIN_RECURRING
 * damaged lines becomes one priority-3 item, and a fifth cell counts
 * owner notices whose draftId is absent from a verified-complete drafts
 * read — the owner was told a reply draft exists that the store cannot
 * return.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. Each ledger is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no lock, process
 *    or network is touched. A missing, unreadable, oversized or
 *    non-regular file yields no items for that ledger — unknown stays
 *    unknown, never a guessed tally — and a truncated tail is stated
 *    as a lower bound in the prompt.
 *  - "Dropped" is measured against each reader's own gates, mirrored
 *    locally rather than imported so the fold's Tier-1 closure stays
 *    small: drafts.jsonl mirrors isDraft field-by-field (status
 *    pending or sent-with-resolvedAt, the string field shapes, the
 *    transport vocabulary, optional-string resolvedAt, and the
 *    scrubSecrets equality check over {recipient, subject, body});
 *    send-log.jsonl mirrors readSendLog (result 'sent', transport
 *    vocabulary, recipient string — `at` and `credentialHandle` are
 *    unchecked there and stay unchecked here); archive.jsonl mirrors
 *    readArchiveIds (a parsed object carrying a non-empty string id).
 *    owner-thread.jsonl has no reader, so its gate mirrors the
 *    OwnerThreadNotice producer contract appendOwnerNotice's only
 *    caller emits ({at, kind:'draft', draftId, transport, recipient}
 *    string shapes with the transport vocabulary). If a gate moves,
 *    move this with it.
 *  - The orphan cell fires only on proven absence: the drafts tail must
 *    be a complete read — or a verified-absent store, since a notice
 *    implies a prior appendDraft, so a missing drafts file orphans
 *    every notice — before a notice's draftId counts as orphaned. A
 *    truncated or unreadable drafts tail leaves orphaning unknown and
 *    the cell silent.
 *  - No time window is claimed: damaged lines carry no usable contract,
 *    so each cell counts what the retained tail holds and the prompt
 *    says so; a truncated read is a lower bound, not a window.
 *  - Dedup is downstream: item ids embed a stable hash of the cell
 *    identity (ledger + kind + repo — never counts or offsets), so a
 *    refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, example line numbers are capped, and the
 *    brief carries the usual no-change escape when the tail has rolled
 *    forward clean.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is four ledgers plus the orphan cross-check. */
export const COMMS_STORE_MAX_ITEMS = 5;
const COMMS_STORE_ITEM_HARD_MAX = 25;
/**
 * Retained-tail bound per ledger. The store is low-volume (one line per
 * draft state change, completed send, archived message or recorded
 * draft), so 1 MiB covers a long history; a larger file folds only its
 * newest slice and the prompt states the counts as a lower bound.
 */
export const COMMS_STORE_READ_MAX = 1024 * 1024;
/** Damaged lines a ledger's retained tail needs before it reads as degraded. */
export const COMMS_STORE_MIN_RECURRING = 3;
/** Example offending line numbers quoted per failure class. */
const COMMS_STORE_EXAMPLE_LINES_MAX = 5;
/** The fleet's own repository label: the ledgers describe this install's comms machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

/**
 * The producer's transport vocabulary, mirrored from COMMS_TRANSPORTS in
 * src/core/comms-agent/policy.ts and inlined for the same reason
 * comms-run-backlog inlines it: importing the policy module would pull
 * the comms pause state and sandbox kill-switch readers into the
 * improve bundle for seven string literals.
 */
const COMMS_TRANSPORTS: ReadonlySet<string> = new Set([
  'email', 'imessage', 'linkedin', 'bus', 'slack', 'telegram', 'handoff',
]);

export interface CommsStoreItemsOptions {
  /** Backlog target in owner/name form; the ledgers describe the fleet install only. */
  repo: string;
  /** Store dir override (default: join(runsDir, 'comms-agent')). */
  storeDir?: string;
  /** Runs dir for the store default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default COMMS_STORE_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Contract mirrors (comms-agent/store.ts readers + the notice producer)
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** isDraft in store.ts, field-for-field — the only digest gate is the scrubSecrets equality check, evaluated last like the original. */
function isCommsDraftRow(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const d = value;
  const shapeOk =
    (d['status'] === 'pending' || (d['status'] === 'sent' && typeof d['resolvedAt'] === 'string'))
    && typeof d['id'] === 'string'
    && typeof d['transport'] === 'string' && COMMS_TRANSPORTS.has(d['transport'])
    && typeof d['recipient'] === 'string'
    && typeof d['subject'] === 'string'
    && typeof d['body'] === 'string'
    && typeof d['messageId'] === 'string'
    && typeof d['createdAt'] === 'string'
    && (d['resolvedAt'] === undefined || typeof d['resolvedAt'] === 'string');
  if (!shapeOk) return false;
  const text = JSON.stringify({ recipient: d['recipient'], subject: d['subject'], body: d['body'] });
  return scrubSecrets(text) === text;
}

/** readSendLog's acceptance gate, field-for-field — `at` and `credentialHandle` are unchecked there. */
function isSendLogRow(value: unknown): boolean {
  return isRecord(value)
    && value['result'] === 'sent'
    && typeof value['transport'] === 'string' && COMMS_TRANSPORTS.has(value['transport'])
    && typeof value['recipient'] === 'string';
}

/** readArchiveIds' acceptance gate: a parsed object carrying a non-empty string id. */
function isArchiveRow(value: unknown): boolean {
  return isRecord(value) && typeof value['id'] === 'string' && value['id'] !== '';
}

/**
 * The OwnerThreadNotice producer contract (store.ts) — the ledger has no
 * reader, so this mirrors what appendOwnerNotice's only caller
 * (rememberDraft in run.ts) emits: {at, kind:'draft', draftId, transport,
 * recipient} with the transport vocabulary. draftId must be non-empty —
 * the producer's draftId() always yields 'c-' plus hex, so an empty id
 * is off-contract, not merely unmatched.
 */
function isOwnerNoticeRow(value: unknown): boolean {
  return isRecord(value)
    && typeof value['at'] === 'string'
    && value['kind'] === 'draft'
    && typeof value['draftId'] === 'string' && value['draftId'] !== ''
    && typeof value['transport'] === 'string' && COMMS_TRANSPORTS.has(value['transport'])
    && typeof value['recipient'] === 'string';
}

// ---------------------------------------------------------------------------
// Folds (pure — no I/O)
// ---------------------------------------------------------------------------

type DropClass = 'unparseable' | 'off-contract';

export interface CommsStoreTally {
  /** Non-blank retained lines the ledger's own reader gates would drop. */
  total: number;
  byClass: Record<DropClass, number>;
  /** First offending 1-based line numbers per class, bounded. */
  examples: Partial<Record<DropClass, number[]>>;
}

function newTally(): CommsStoreTally {
  return { total: 0, byClass: { unparseable: 0, 'off-contract': 0 }, examples: {} };
}

function bump(tally: CommsStoreTally, cls: DropClass, lineNo: number): void {
  tally.total += 1;
  tally.byClass[cls] += 1;
  const list = (tally.examples[cls] ??= []);
  if (list.length < COMMS_STORE_EXAMPLE_LINES_MAX) list.push(lineNo);
}

/**
 * Classify every non-blank line exactly as the ledger's tolerant reader
 * would: JSON.parse failure is 'unparseable', a parsed row the gate
 * refuses is 'off-contract'. Blank lines carry no record and are
 * skipped like every reader's `if (!line) continue`. `onValid` sees
 * each accepted row for id collection. Pure — no I/O.
 */
function foldRows(
  text: string,
  gate: (value: unknown) => boolean,
  tally: CommsStoreTally,
  onValid?: (value: Record<string, unknown>) => void,
): void {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      bump(tally, 'unparseable', i + 1);
      continue;
    }
    if (gate(parsed)) {
      if (isRecord(parsed)) onValid?.(parsed);
      continue;
    }
    bump(tally, 'off-contract', i + 1);
  }
}

/** drafts.jsonl fold: the dropped tally plus the ids of contract-valid rows (any status — a 'sent' record still proves the store knows the draft). */
export function foldCommsDraftsRows(text: string): { tally: CommsStoreTally; draftIds: Set<string> } {
  const tally = newTally();
  const draftIds = new Set<string>();
  foldRows(text, isCommsDraftRow, tally, (v) => { draftIds.add(v['id'] as string); });
  return { tally, draftIds };
}

/** send-log.jsonl fold against readSendLog's gate. */
export function foldCommsSendLogRows(text: string): CommsStoreTally {
  const tally = newTally();
  foldRows(text, isSendLogRow, tally);
  return tally;
}

/** archive.jsonl fold against readArchiveIds' gate. */
export function foldCommsArchiveRows(text: string): CommsStoreTally {
  const tally = newTally();
  foldRows(text, isArchiveRow, tally);
  return tally;
}

/** owner-thread.jsonl fold: the dropped tally plus the draftIds of contract-valid notices. */
export function foldCommsOwnerThreadRows(text: string): { tally: CommsStoreTally; draftIds: Set<string> } {
  const tally = newTally();
  const draftIds = new Set<string>();
  foldRows(text, isOwnerNoticeRow, tally, (v) => { draftIds.add(v['draftId'] as string); });
  return { tally, draftIds };
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the retained tail has rolled forward clean — the offending lines were a one-off torn append or a since-fixed writer — the newest slice holds fewer than the emit bar of damaged records, report no-change and name the evidence.';

function boundText(truncated: boolean): string {
  return truncated
    ? ' The file exceeded the 1 MiB retained bound, so these counts cover only the newest slice — a lower bound, not the whole store.'
    : '';
}

function classText(tally: CommsStoreTally): string {
  const parts: string[] = [];
  const labels: Array<[DropClass, string]> = [
    ['unparseable', 'unparseable JSON'],
    ['off-contract', 'off-contract rows'],
  ];
  for (const [cls, label] of labels) {
    const n = tally.byClass[cls];
    if (n > 0) {
      const ex = tally.examples[cls];
      parts.push(`${n} ${label}${ex && ex.length > 0 ? ` (first at line${ex.length === 1 ? '' : 's'} ${ex.join(', ')})` : ''}`);
    }
  }
  return parts.join(', ');
}

function lineCount(text: string): number {
  return text.split('\n').filter((l) => l !== '').length;
}

interface DropCell {
  /** Cell key for the item id and area suffix. */
  key: string;
  /** Ledger file name under <runs dir>/comms-agent/. */
  file: string;
  title: string;
  /** What a dropped record costs, in the reader's own terms. */
  impact: string;
  evidence: string;
  investigate: string;
  repro: string;
}

const DROP_CELLS: Record<'drafts' | 'send-log' | 'archive' | 'owner-thread', DropCell> = {
  drafts: {
    key: 'drafts-dropped',
    file: 'drafts.jsonl',
    title: 'Comms-agent drafts ledger is silently dropping records',
    impact: 'a reply draft listDrafts can never return — a pending record that fails the gate never reaches `phm comms-agent drafts` or the pass pending count, so the owner is never asked to approve the reply; a dropped sent-resolution leaves the pending record standing so a later pass can draft or deliver the same reply again',
    evidence: 'The evidence is <runs dir>/comms-agent/drafts.jsonl — the commsDir(runsDir)/drafts.jsonl store the comms-agent readers share, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs. appendDraft (src/core/comms-agent/store.ts) appends one CommsDraft snapshot per line and refuses off-contract rows before they land; listDrafts keeps the last line per id after dropping every line that fails JSON.parse or isDraft — status pending or sent-with-resolvedAt, string id/transport/recipient/subject/body/messageId/createdAt, the COMMS_TRANSPORTS vocabulary, optional-string resolvedAt, and the scrubSecrets equality check over {recipient, subject, body}. Surfaces: `phm comms-agent drafts`, `phm comms-agent status` pending count and skipped tally, and the rememberDraft/resolveSentDraft dedupe in src/core/comms-agent/run.ts. Its only prior readers were those same point-in-time surfaces, each reporting a point-in-time skipped count nobody trends.',
    investigate: 'Find why the store keeps accumulating refused records: check the appendDraft callers in src/core/comms-agent/run.ts — rememberDraft builds drafts from SendAttempt fields (transport, recipient, subject slice, text, messageId, timestamp) and resolveSentDraft re-appends sent resolutions — for inputs that can produce off-contract rows, whether a torn append or external edit is damaging the file tail, and whether the secret-shape gate is refusing legitimate reply bodies (a refusal there is designed — name it rather than working around it). The comms-agent module and this feed are this repository\'s own; the owner-approval flow itself is owner-gated by design — name owner state rather than working around it. Run the affected suite.',
    repro: 'Reproduce the fold by reading <runs dir>/comms-agent/drafts.jsonl directly, splitting on newlines, skipping blanks, and classifying each line exactly as listDrafts does: JSON.parse, then isDraft field-by-field — the status/resolvedAt rule, the string fields, the transport vocabulary, and scrubSecrets(JSON.stringify({recipient, subject, body})) equality. Count the failures per class; the writer contract is src/core/comms-agent/store.ts (isDraft, appendDraft, listDrafts) and the producers are rememberDraft and resolveSentDraft in src/core/comms-agent/run.ts.',
  },
  'send-log': {
    key: 'send-log-dropped',
    file: 'send-log.jsonl',
    title: 'Comms-agent send log is silently dropping records',
    impact: 'a completed-send record readSendLog can never return — `phm comms-agent status` sendsLogged silently shrinks and the send audit trail loses entries with no signal',
    evidence: 'The evidence is <runs dir>/comms-agent/send-log.jsonl — the commsDir(runsDir)/send-log.jsonl store, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs. appendSendLog (src/core/comms-agent/store.ts) appends one SendLogEntry per completed send — {at, transport, recipient, credentialHandle-or-null, result:\'sent\'} — refusing non-\'sent\' results and malformed credential handles before they land; readSendLog keeps lines passing result===\'sent\', the COMMS_TRANSPORTS vocabulary and a string recipient, skipping the rest into `skipped` (`at` and `credentialHandle` are unchecked there). The only prior reader was commsAgentStatus\'s sendsLogged count in src/core/comms-agent/run.ts — a point-in-time skipped tally nobody trends.',
    investigate: 'Find why the store keeps accumulating refused records: check the appendSendLog call site in src/core/comms-agent/run.ts executeSend for entries that can fail the gate (a transport outside the vocabulary, a missing recipient, a result other than \'sent\' reaching the log), whether a torn append or external edit is damaging the file tail, and whether credentialHandle values outside the phm_ handle shape are being written by a path that bypasses appendSendLog\'s own refusal. The comms-agent module and this feed are this repository\'s own. Run the affected suite.',
    repro: 'Reproduce the fold by reading <runs dir>/comms-agent/send-log.jsonl directly, splitting on newlines, skipping blanks, and classifying each line exactly as readSendLog does: JSON.parse, then a parsed object with result===\'sent\', a COMMS_TRANSPORTS transport and a string recipient. Count the failures per class; the writer contract is src/core/comms-agent/store.ts (appendSendLog, readSendLog) and the producer is executeSend in src/core/comms-agent/run.ts.',
  },
  archive: {
    key: 'archive-dropped',
    file: 'archive.jsonl',
    title: 'Comms-agent archive ledger is silently dropping records',
    impact: 'a dropped line can hide an archived message id, so readArchiveIds cannot dedupe it and a re-delivered message can resurrect into the pending inbox — the failure its skipped count exists to report',
    evidence: 'The evidence is <runs dir>/comms-agent/archive.jsonl — the commsDir(runsDir)/archive.jsonl store, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs. appendArchive (src/core/comms-agent/store.ts) appends the archived message row verbatim — called from intake in src/core/comms-agent/intake.ts once triage resolves a message; readArchiveIds keeps every parsed object carrying a non-empty string id and skips the rest into `skipped`, because a skipped row could hide an archived id. The only prior reader was that same intake dedupe — a point-in-time skipped tally nobody trends.',
    investigate: 'Find why the store keeps accumulating refused records: check the appendArchive call site in src/core/comms-agent/intake.ts for archived rows that can lack a usable id (a message shape without the field the dedupe keys on, an id that serializes empty), whether a torn append or external edit is damaging the file tail, and whether bulk-archive passes write rows the id gate cannot read. The comms-agent module and this feed are this repository\'s own. Run the affected suite.',
    repro: 'Reproduce the fold by reading <runs dir>/comms-agent/archive.jsonl directly, splitting on newlines, skipping blanks, and classifying each line exactly as readArchiveIds does: JSON.parse, then a parsed object with a non-empty string id. Count the failures per class; the writer contract is src/core/comms-agent/store.ts (appendArchive, readArchiveIds) and the producer is the intake archive path in src/core/comms-agent/intake.ts.',
  },
  'owner-thread': {
    key: 'owner-thread-damaged',
    file: 'owner-thread.jsonl',
    title: 'Comms-agent owner-thread ledger is accumulating off-contract records',
    impact: 'off-contract or torn lines pile up in a ledger nothing reads — the owner-notice trail the writer appends per recorded draft degrades with zero consumers and zero signal, and valid notices can name drafts the store no longer holds',
    evidence: 'The evidence is <runs dir>/comms-agent/owner-thread.jsonl — the commsDir(runsDir)/owner-thread.jsonl store, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs. appendOwnerNotice (src/core/comms-agent/store.ts) appends one OwnerThreadNotice per newly recorded pending draft — {at, kind:\'draft\', draftId, transport, recipient} — from rememberDraft in src/core/comms-agent/run.ts, which runs it only after appendDraft succeeds. No code path reads this ledger: this fold mirrors the OwnerThreadNotice producer contract ({at, kind:\'draft\', draftId, transport, recipient} string shapes with the COMMS_TRANSPORTS vocabulary) as its first consumer, so every retained line is write-only evidence.',
    investigate: 'Find why the store keeps accumulating refused records: check rememberDraft in src/core/comms-agent/run.ts for notice fields that can leave the contract (a draftId or recipient shape the writer never intended, a transport outside the vocabulary), whether a torn append or external edit is damaging the file tail, and whether the ledger should gain the reader its skipped-count convention implies — or whether the notices belong folded into an existing owner surface. The comms-agent module and this feed are this repository\'s own. Run the affected suite.',
    repro: 'Reproduce the fold by reading <runs dir>/comms-agent/owner-thread.jsonl directly, splitting on newlines, skipping blanks, and classifying each line against the OwnerThreadNotice producer contract: JSON.parse, then an object with string at, kind===\'draft\', a non-empty string draftId, a COMMS_TRANSPORTS transport and a string recipient. Count the failures per class; the writer contract is src/core/comms-agent/store.ts (OwnerThreadNotice, appendOwnerNotice) and the producer is rememberDraft in src/core/comms-agent/run.ts.',
  },
};

function dropPrompt(cell: DropCell, tally: CommsStoreTally, truncated: boolean, totalLines: number): string {
  return [
    `Phantom's comms-agent ${cell.file} ledger is silently discarding records — ${tally.total} of ${totalLines} retained line(s) in <runs dir>/comms-agent/${cell.file} fail the contract its own reader enforces (${classText(tally)}), the self-improvement work this backlog exists for.`,
    '',
    `Every dropped line is a record the ledger's reader can never return: ${cell.impact}. The store is append-only, so damage accumulates rather than heals — each new off-contract append joins the silent pile. ${boundText(truncated)}`,
    '',
    cell.evidence,
    '',
    cell.investigate,
    '',
    `If the window has rolled forward, the offending lines were a one-off torn write the writer has since recovered from — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    cell.repro,
  ].join('\n');
}

function dropItem(cell: DropCell, tally: CommsStoreTally, truncated: boolean, totalLines: number, repo: string): CloudBacklogItem {
  const id = `comms-store-${cell.key}-${createHash('sha256').update(`comms-store:${repo.trim().toLowerCase()}:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: dropPrompt(cell, tally, truncated, totalLines),
    area: `comms-store-${cell.key}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const ORPHAN_KEY = 'owner-thread-orphan';
const ORPHAN_TITLE = 'Comms-agent owner notices reference drafts the store cannot produce';

function orphanPrompt(orphans: number, notices: number, draftsState: string, truncated: boolean): string {
  const bound = truncated
    ? ' The notices file exceeded the 1 MiB retained bound, so these counts cover only its newest slice — a lower bound, not the whole ledger.'
    : '';
  return [
    `Phantom's comms-agent owner-thread ledger records ${orphans} owner notice(s) naming reply drafts the verified drafts store cannot produce — ${notices} distinct draftId(s) appear across the retained notices and none of the orphaned ids survive in drafts.jsonl, the self-improvement work this backlog exists for.`,
    '',
    'Every orphan is a draft the owner was told exists — rememberDraft appends the notice only after appendDraft succeeds — that listDrafts can never return: the pending approval it announced is invisible to `phm comms-agent drafts`, the pass pending count and the owner-approval flow, so the reply the owner was asked to approve can never be seen or sent. The drafts store is append-only with last-line-per-id semantics, so a lost record does not heal — each orphan is permanent until the draft is re-recorded. The orphan cell fired only because the drafts read was verified complete (or the store verified absent — a notice implies a prior appendDraft, so a missing drafts file orphans every notice); a truncated or unreadable drafts tail would have left this unknown and the cell silent.',
    '',
    `The evidence is <runs dir>/comms-agent/owner-thread.jsonl cross-checked against <runs dir>/comms-agent/drafts.jsonl — the commsDir(runsDir) private store, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs (drafts read state: ${draftsState}). appendOwnerNotice (src/core/comms-agent/store.ts) appends {at, kind:'draft', draftId, transport, recipient} from rememberDraft in src/core/comms-agent/run.ts only after appendDraft succeeds; listDrafts keeps the last contract-valid line per id. This feed is the first reader of owner-thread.jsonl and the first surface to cross-check the two ledgers. ${bound}`,
    '',
    'Find why the drafts store lost records the owner-thread ledger still names: check whether the drafts-dropped cell fired alongside this one (damaged draft lines whose ids the notices still carry), whether drafts.jsonl was truncated, replaced or rewritten by a path that bypasses appendDraft, and whether rememberDraft\'s dedupe — which reads listDrafts before appending — can append a notice for a draft whose record later fails the isDraft gate on re-read. The comms-agent module and this feed are this repository\'s own; the owner-approval flow itself is owner-gated by design — name owner state rather than working around it. Run the affected suite.',
    '',
    'Reproduce the check by reading both ledgers under <runs dir>/comms-agent/, collecting every contract-valid notice\'s draftId from owner-thread.jsonl and every contract-valid draft\'s id from drafts.jsonl (isDraft field-by-field per src/core/comms-agent/store.ts), and diffing the sets — an orphan is a notice draftId with no surviving draft record. The writer contract is src/core/comms-agent/store.ts (isDraft, appendDraft, listDrafts, appendOwnerNotice) and the producer is rememberDraft in src/core/comms-agent/run.ts.',
    '',
    NO_CHANGE,
  ].join('\n');
}

function orphanItem(orphans: number, notices: number, draftsState: string, truncated: boolean, repo: string): CloudBacklogItem {
  const id = `comms-store-${ORPHAN_KEY}-${createHash('sha256').update(`comms-store:${repo.trim().toLowerCase()}:${ORPHAN_KEY}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: ORPHAN_TITLE.slice(0, MAX_TITLE_CHARS),
    prompt: orphanPrompt(orphans, notices, draftsState, truncated),
    area: `comms-store-${ORPHAN_KEY}`,
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the comms-agent store ledgers' silent-drop and
 * orphan evidence. Total: any read or fold failure yields no items for
 * that ledger rather than throwing into discovery.
 */
export async function commsStoreBacklogItems(opts: CommsStoreItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    // The ledgers describe this install's comms machinery and carry no
    // repository column — like the sibling fleet-evidence feeds, only
    // the fleet's own repository inherits them.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(opts.homeDir ?? homedir(), '.ashlr-runs');
    const storeDir = opts.storeDir ?? join(runsDir, 'comms-agent');
    const readLedger = (name: string) => readLedgerTail(join(storeDir, name), COMMS_STORE_READ_MAX);
    const [draftsRead, sendLogRead, archiveRead, noticesRead] = await Promise.all([
      readLedger('drafts.jsonl'),
      readLedger('send-log.jsonl'),
      readLedger('archive.jsonl'),
      readLedger('owner-thread.jsonl'),
    ]);

    const items: CloudBacklogItem[] = [];
    let draftIds: Set<string> | null = null;
    let draftsComplete = false;
    let draftsState = 'unreadable';

    if (draftsRead.state === 'read') {
      draftsState = draftsRead.truncated ? 'truncated' : 'complete';
      const folded = foldCommsDraftsRows(draftsRead.text);
      draftIds = folded.draftIds;
      draftsComplete = !draftsRead.truncated;
      if (folded.tally.total >= COMMS_STORE_MIN_RECURRING) {
        items.push(dropItem(DROP_CELLS['drafts'], folded.tally, draftsRead.truncated, lineCount(draftsRead.text), repo));
      }
    } else if (draftsRead.state === 'missing') {
      // A verified-absent drafts store still orphans every notice: a
      // notice implies a prior appendDraft, so the record is gone.
      draftsState = 'missing';
      draftIds = new Set<string>();
      draftsComplete = true;
    }

    if (sendLogRead.state === 'read') {
      const tally = foldCommsSendLogRows(sendLogRead.text);
      if (tally.total >= COMMS_STORE_MIN_RECURRING) {
        items.push(dropItem(DROP_CELLS['send-log'], tally, sendLogRead.truncated, lineCount(sendLogRead.text), repo));
      }
    }

    if (archiveRead.state === 'read') {
      const tally = foldCommsArchiveRows(archiveRead.text);
      if (tally.total >= COMMS_STORE_MIN_RECURRING) {
        items.push(dropItem(DROP_CELLS.archive, tally, archiveRead.truncated, lineCount(archiveRead.text), repo));
      }
    }

    if (noticesRead.state === 'read') {
      const folded = foldCommsOwnerThreadRows(noticesRead.text);
      if (folded.tally.total >= COMMS_STORE_MIN_RECURRING) {
        items.push(dropItem(DROP_CELLS['owner-thread'], folded.tally, noticesRead.truncated, lineCount(noticesRead.text), repo));
      }
      if (draftsComplete && draftIds !== null) {
        const orphanIds = [...folded.draftIds].filter((id) => !draftIds.has(id));
        if (orphanIds.length >= COMMS_STORE_MIN_RECURRING) {
          items.push(orphanItem(orphanIds.length, folded.draftIds.size, draftsState, noticesRead.truncated, repo));
        }
      }
    }

    const limit = Math.max(1, Math.min(opts.limit ?? COMMS_STORE_MAX_ITEMS, COMMS_STORE_ITEM_HARD_MAX));
    return items.slice(0, limit).slice(0, COMMS_STORE_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
