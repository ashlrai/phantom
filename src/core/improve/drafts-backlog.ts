/**
 * Drafts store → self-improvement backlog items.
 *
 * ~/.ashlr-runs/drafts/drafts.jsonl is the drafts-then-approve ledger for
 * outbound mail (RQ-COS-DRAFTS-1, src/core/cos/drafts.ts): createDraft
 * appends one full Draft snapshot per line (mode 0600), every state change
 * appends a newer snapshot for the same id, and readAll keeps the last
 * line per id. Pending drafts surface to the owner as needs-you items with
 * Approve / Reject; `approved` only records the decision — sending is a
 * separate security-reviewed step, so a healthy store's pending and
 * approved rows are owner-gated by design and never become work here.
 *
 * The gap this feed covers is the store's silent-drop path. readAll
 * validates every retained line and DROPS what fails — unparseable JSON,
 * rows off the Draft contract (id/status/channel/field shapes, the
 * content digest, the createdAt stamp), and rows the secret-shape gate
 * (assertMetadata over the text fields) refuses — then keeps the rest.
 * A dropped record leaves no trace anywhere: it never reaches
 * listDrafts, the unified inbox, pending-approvals-read or the needs-you
 * cache, so a writer emitting off-contract rows, a torn append, or a
 * corrupted tail makes drafts vanish with no signal. Until now the
 * store's only readers were those same point-in-time surfaces — each
 * answering what the store says now, never that it is losing records.
 *
 * draftsBacklogItems carries the bounded read into discoverBacklog: when
 * the retained tail already holds DRAFTS_MIN_DROPPED contract-violating
 * lines, the store is discarding records and becomes a priority-3 item —
 * either a createDraft caller is emitting rows the contract refuses
 * (gmail-bridge.ts, email-outbox.ts) or the file itself is damaged.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The ledger is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no lock, process or network
 *    is touched. A missing, unreadable, oversized or non-regular file
 *    yields no items — unknown stays unknown, never a guessed tally —
 *    and a truncated tail is stated as a lower bound in the prompt.
 *  - "Dropped" is measured against the writer's own contract, mirrored
 *    locally: JSON.parse, the Draft field shapes and vocabularies, the
 *    /^d-[0-9a-f]{16}$/ id shape, the string digest field AND the
 *    recomputed content digest (sha256 of `to\nsubject\nbody`, the same
 *    recipe drafts.ts's draftDigest uses — mirrored rather than imported
 *    so the fold's Tier-1 closure stays small; if the recipe moves, move
 *    this with it), the parseable createdAt, and assertMetadata over the
 *    same {to, subject, body, source} text fields readAll gates. Every
 *    failure class lands in the same dropped count the reader applies —
 *    the fold never invents a stricter or looser contract.
 *  - No time window is claimed. Dropped lines carry no usable contract —
 *    that is the point — so the cell counts what the retained tail holds
 *    and the prompt says so; a truncated read is a lower bound, not a
 *    window.
 *  - Dedup is downstream. The item id embeds a stable hash of the cell
 *    identity (the single 'dropped' kind plus the repo — never counts or
 *    offsets), so a refresh re-derives the same id and
 *    appendUserBacklogItems adds only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, the failure-class breakdown is bounded, example
 *    line numbers are capped, and the brief carries the usual no-change
 *    escape when the tail has rolled forward clean.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { assertMetadata } from '../connectors/profile.js';
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the cell space is one kind. */
export const DRAFTS_BACKLOG_MAX_ITEMS = 2;
const DRAFTS_ITEM_HARD_MAX = 25;
/**
 * Retained-tail bound for drafts.jsonl. The store is low-volume (one
 * snapshot per draft state change, drafts are rare), so 1 MiB covers a
 * long history; a larger file folds only its newest slice and the prompt
 * states the counts as a lower bound.
 */
export const DRAFTS_READ_MAX = 1024 * 1024;
/** Dropped lines the cell needs inside the retained tail before the store reads as degraded. */
export const DRAFTS_MIN_DROPPED = 3;
/** Example offending line numbers quoted per failure class. */
const DRAFTS_EXAMPLE_LINES_MAX = 5;
/** The fleet's own repository label: the ledger describes this install's drafts machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface DraftsItemsOptions {
  /** Backlog target in owner/name form; the ledger describes the fleet install only. */
  repo: string;
  /** Ledger override (default: join(runsDir, 'drafts', 'drafts.jsonl')). */
  journalPath?: string;
  /** Runs dir for the ledger default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default DRAFTS_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Contract mirror (cos/drafts.ts isDraft + draftDigest + the readAll gates)
// ---------------------------------------------------------------------------

const DRAFT_ID = /^d-[0-9a-f]{16}$/;
const DRAFT_STATUSES = new Set(['pending', 'approved', 'rejected']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Mirrored from drafts.ts draftDigest: sha256 of `to\nsubject\nbody`. */
function draftDigestOf(to: string, subject: string, body: string): string {
  return createHash('sha256').update(`${to}\n${subject}\n${body}`).digest('hex');
}

/**
 * The failure classes readAll can drop a line for, in the order it checks
 * them. 'unparseable' is a JSON.parse failure; 'off-contract' is a parsed
 * row that fails the Draft shape (fields, vocabularies, id shape,
 * createdAt); 'digest-mismatch' is a shape-valid row whose recomputed
 * content digest disagrees — isDraft's only digest gate, so every
 * digest failure lands here, tampering or a writer bug; 'secret-shape' is
 * a row assertMetadata refuses over its text fields.
 */
type DropClass = 'unparseable' | 'off-contract' | 'digest-mismatch' | 'secret-shape';

interface DroppedTally {
  total: number;
  byClass: Record<DropClass, number>;
  /** First offending 1-based line numbers per class, bounded. */
  examples: Partial<Record<DropClass, number[]>>;
}

function noteExample(tally: DroppedTally, cls: DropClass, lineNo: number): void {
  const list = (tally.examples[cls] ??= []);
  if (list.length < DRAFTS_EXAMPLE_LINES_MAX) list.push(lineNo);
}

/**
 * Classify one raw ledger line exactly as readAll's gates would. Returns
 * void; every failure increments the tally. Mirrors isDraft field-by-field
 * — the only digest gate isDraft applies is the recompute, so every
 * digest failure lands in 'digest-mismatch' — then the same
 * assertMetadata call readAll runs on the text fields. The fold never
 * invents a stricter or looser contract.
 */
function classifyDraftLine(raw: string, lineNo: number, tally: DroppedTally): void {
  const drop = (cls: DropClass): void => {
    tally.total += 1;
    tally.byClass[cls] += 1;
    noteExample(tally, cls, lineNo);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    drop('unparseable');
    return;
  }
  if (!isRecord(parsed)) {
    drop('off-contract');
    return;
  }
  const d = parsed;
  const shapeOk =
    typeof d['id'] === 'string' && DRAFT_ID.test(d['id']) &&
    typeof d['status'] === 'string' && DRAFT_STATUSES.has(d['status']) &&
    d['channel'] === 'email' &&
    typeof d['to'] === 'string' && typeof d['subject'] === 'string' &&
    typeof d['body'] === 'string' && typeof d['source'] === 'string' &&
    typeof d['digest'] === 'string' &&
    typeof d['createdAt'] === 'string' && !Number.isNaN(Date.parse(d['createdAt'])) &&
    (d['decidedAt'] === undefined || typeof d['decidedAt'] === 'string');
  if (!shapeOk) {
    drop('off-contract');
    return;
  }
  const to = d['to'] as string;
  const subject = d['subject'] as string;
  const body = d['body'] as string;
  const source = d['source'] as string;
  if (draftDigestOf(to, subject, body) !== d['digest']) {
    drop('digest-mismatch');
    return;
  }
  try {
    assertMetadata(JSON.stringify({ to, subject, body, source }));
  } catch {
    drop('secret-shape');
  }
}

/**
 * Fold the retained ledger text into the dropped-record tally. Blank
 * lines carry no record and are skipped like readAll's `if (!line)
 * continue`; every other line is classified. Pure — no I/O.
 */
export function foldDraftsRows(text: string): DroppedTally {
  const tally: DroppedTally = {
    total: 0,
    byClass: { unparseable: 0, 'off-contract': 0, 'digest-mismatch': 0, 'secret-shape': 0 },
    examples: {},
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === '') continue;
    classifyDraftLine(line, i + 1, tally);
  }
  return tally;
}

// ---------------------------------------------------------------------------
// Item builder
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/drafts/drafts.jsonl — the draftsDir(runsDir)/drafts.jsonl store resolveDrafts-style readers share, where the runs dir resolves as $ASHLR_RUNS_DIR then ~/.ashlr-runs. createDraft (src/core/cos/drafts.ts, callers src/core/comms/gmail-bridge.ts and src/core/comms/email-outbox.ts) appends one full Draft snapshot per line; readAll keeps the last line per id after dropping every line that fails JSON.parse, the Draft contract (id /^d-[0-9a-f]{16}$/, status pending|approved|rejected, channel email, string to/subject/body/source/digest/createdAt, optional string decidedAt), the recomputed content digest (sha256 of to\\nsubject\\nbody) and the assertMetadata secret-shape gate over {to, subject, body, source} — a dropped record leaves no trace in listDrafts, the unified inbox, pending-approvals-read or the needs-you cache. This feed mirrors those gates line-by-line; its only prior readers were the same point-in-time surfaces.';

const REPRO = 'Reproduce the fold by reading <runs dir>/drafts/drafts.jsonl directly, splitting on newlines, skipping blanks, and classifying each line exactly as readAll does: JSON.parse, then the Draft field contract including the /^d-[0-9a-f]{16}$/ id, the pending|approved|rejected status, channel \'email\', the string fields and parseable createdAt, then sha256(`${to}\\n${subject}\\n${body}`) === digest, then assertMetadata over JSON.stringify({to, subject, body, source}). Count the failures per class; the writer contract is src/core/cos/drafts.ts (isDraft, draftDigest, readAll) and the producers are createDraft callers src/core/comms/gmail-bridge.ts and src/core/comms/email-outbox.ts.';

const NO_CHANGE = 'If the retained tail has rolled forward clean — the offending lines were a one-off torn append or a since-fixed writer — the newest slice holds fewer than the emit bar of dropped records, report no-change and name the evidence. If the dropped lines are all secret-shape refusals, the gate is working as designed: producers are attempting credential-bearing drafts and being refused is the intended outcome, not a defect — report no-change and name the evidence.';

function classText(tally: DroppedTally): string {
  const parts: string[] = [];
  const labels: Array<[DropClass, string]> = [
    ['unparseable', 'unparseable JSON'],
    ['off-contract', 'off-contract rows'],
    ['digest-mismatch', 'digest mismatches'],
    ['secret-shape', 'secret-shape refusals'],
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

function droppedRecordsPrompt(tally: DroppedTally, truncated: boolean, totalLines: number): string {
  const bound = truncated
    ? ' The file exceeded the 1 MiB retained bound, so these counts cover only the newest slice — a lower bound, not the whole store.'
    : '';
  return [
    `Phantom's drafts store is silently discarding records — ${tally.total} of ${totalLines} retained line(s) in <runs dir>/drafts/drafts.jsonl fail the Draft contract its own reader enforces (${classText(tally)}), the self-improvement work this backlog exists for.`,
    '',
    `Every dropped line is a draft record readAll can never return: it stays out of listDrafts, the unified inbox, pending-approvals-read and the needs-you cache, so the owner is never asked to approve it and no surface reports its existence. The store is append-only with last-line-per-id semantics, so damage accumulates rather than heals — each new off-contract append joins the silent pile. ${bound}`,
    '',
    EVIDENCE,
    '',
    'Find why the store keeps accumulating refused records: check the createDraft callers — src/core/comms/gmail-bridge.ts builds drafts from inbound mail fields and src/core/comms/email-outbox.ts from reply outbox entries — for inputs that can produce off-contract rows (empty or oversized fields, addresses the writer accepts but the contract shape rejects, non-ISO timestamps), whether a torn append or external edit is damaging the file tail, and whether digest mismatches concentrate on one producer (a writer composing the digest over different fields than draftDigest reads). The drafts module, its callers and this feed are this repository\'s own; the needs-you approval flow itself is owner-gated by design — name owner state rather than working around it. Run the affected suite.',
    '',
    `If the window has rolled forward, the offending lines were a one-off torn write the writer has since recovered from, or every drop is a designed secret-shape refusal — report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

function draftsItem(tally: DroppedTally, truncated: boolean, totalLines: number, repo: string): CloudBacklogItem {
  const id = `drafts-dropped-${createHash('sha256').update(`drafts:${repo.trim().toLowerCase()}:dropped`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: 'Drafts store is silently dropping records'.slice(0, MAX_TITLE_CHARS),
    prompt: droppedRecordsPrompt(tally, truncated, totalLines),
    area: 'drafts-store-dropped',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for the drafts store's silent-drop evidence. Total: any
 * read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function draftsBacklogItems(opts: DraftsItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    // The ledger describes this install's drafts machinery and carries no
    // repository column — like the custody, self-tick, launch-cost and
    // leader-replies feeds, only the fleet's own repository inherits it.
    if (fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(opts.homeDir ?? homedir(), '.ashlr-runs');
    const journalPath = opts.journalPath ?? join(runsDir, 'drafts', 'drafts.jsonl');
    const read = await readLedgerTail(journalPath, DRAFTS_READ_MAX);
    if (read.state !== 'read') return [];
    const tally = foldDraftsRows(read.text);
    if (tally.total < DRAFTS_MIN_DROPPED) return [];
    const totalLines = read.text.split('\n').filter((l) => l !== '').length;
    const limit = Math.max(1, Math.min(opts.limit ?? DRAFTS_BACKLOG_MAX_ITEMS, DRAFTS_ITEM_HARD_MAX));
    return [draftsItem(tally, read.truncated, totalLines, repo)].slice(0, limit).slice(0, DRAFTS_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
