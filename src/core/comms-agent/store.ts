/**
 * Private Comms records. The inbox, drafts and send log live under the runs
 * directory. Standing approvals do not: they are read only from the owner's
 * fixed file, never from `--dir` or ASHLR_RUNS_DIR.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { realHome } from '../real-home.js';
import { scrubSecrets } from '../util/scrub.js';
import { isCommsTransport, type CommsTransport, type StandingApproval } from './policy.js';
import { MAIL_CLASSES, parseInboxDocument, type InboxMessage, type TriageSummary } from './triage.js';

export interface CommsDraft {
  id: string;
  status: 'pending' | 'sent';
  transport: CommsTransport;
  recipient: string;
  subject: string;
  body: string;
  messageId: string;
  createdAt: string;
  /** ISO time the reply was delivered; set only on a 'sent' record. */
  resolvedAt?: string;
}

export interface SendLogEntry {
  at: string;
  transport: CommsTransport;
  recipient: string;
  credentialHandle: string | null;
  result: 'sent';
}

export interface OwnerThreadNotice {
  at: string;
  kind: 'draft';
  draftId: string;
  transport: CommsTransport;
  recipient: string;
}

/** One send outcome a completed pass reported, kept verbatim for the run journal. */
export interface CommsRunSend {
  transport: CommsTransport;
  recipient: string;
  status: 'sent' | 'drafted' | 'refused';
  reason: string;
}

/**
 * One completed Comms pass, appended to `runs.jsonl`. The record is the
 * pass's own report plus its completion time — triage depth and per-send
 * outcomes — so `status` can say when the role last ran and what it did
 * without re-deriving it from the draft and send logs. A pass that fails
 * mid-flight appends nothing: `lastRun` then still names the last pass
 * that completed, which is the honest answer.
 */
export interface CommsRunRecord {
  /** ISO time the pass completed. */
  at: string;
  schema: 'comms-agent.run.v1';
  lane: string | null;
  laneReason: string;
  /** The pass's triage depth, verbatim from its report. */
  triage: { kept: number; archived: number; drafted: number; deleted: number };
  sends: CommsRunSend[];
  /** The pass's per-message triage decisions — one `{id, class, summary}`
   * per inbox message, verbatim from its report — so the journal says which
   * mail was kept, archived or drafted, not only how many. Absent on records
   * written before the field existed: those passes recorded counts only, so
   * a reader reports the decisions as unknown rather than empty. */
  summaries?: TriageSummary[];
}

/** The run journal read: `missing` is a verified-empty store (no pass ever
 * completed); `ok` carries the last readable record, or null when the file
 * exists but holds none — a pass may have run, the record cannot be
 * verified. Unreadable stores throw like every other private read.
 * `skipped` counts the non-blank lines the tolerant fold could not use on
 * both variants — 0 on a verified-absent journal, the verified damaged-row
 * count otherwise, so a journal with torn rows never reads as a complete
 * pass history. */
export type CommsRunJournal =
  | { status: 'missing'; skipped: number }
  | { status: 'ok'; record: CommsRunRecord | null; skipped: number };

export interface InboxRead {
  messages: InboxMessage[];
  rows: Record<string, unknown>[];
}

/** The drafts log read: the verified records plus the damaged-line count —
 * the same coverage honesty every bus journal read keeps. `skipped` is the
 * verified count of non-blank `drafts.jsonl` lines the tolerant fold could
 * not use (unparseable JSON or a row failing the draft contract), so a
 * partial read never passes as the complete store; 0 on a clean or absent
 * log. */
export interface CommsDraftsRead {
  drafts: CommsDraft[];
  skipped: number;
}

/** The send-log read on the same contract: verified entries plus the
 * damaged-line count, 0 on a clean or absent log. */
export interface CommsSendLogRead {
  entries: SendLogEntry[];
  skipped: number;
}

/** The archive dedupe read on the same contract: verified ids plus the
 * damaged-line count — a skipped row could hide an archived id, so intake
 * reports the partial coverage rather than pass dedupe off as complete. */
export interface CommsArchiveIdsRead {
  ids: Set<string>;
  skipped: number;
}

/** The archive content read on the same contract: every verified row as the
 * inbox message it holds, in append order, plus the damaged-line count.
 * Each line is validated by the same strict parser intake applies per
 * document — a row that fails it is skipped and counted, never passed off
 * as resolved mail. An absent archive is a verified-empty read, never an
 * error; an unreadable one throws like every other private store read. */
export interface CommsArchiveRead {
  messages: InboxMessage[];
  skipped: number;
}

/** The owner-notice journal read on the same contract: verified records plus
 * the damaged-line count — a skipped row could be the notice a draft's owner
 * attention record needs, so partial coverage is reported, never passed off
 * as the complete journal; 0 on a clean or absent log. */
export interface CommsOwnerNoticesRead {
  notices: OwnerThreadNotice[];
  skipped: number;
}

export type ApprovalsReason = 'missing' | 'ok' | 'malformed' | 'symlink' | 'mode' | 'owner' | 'not-file';

export interface OwnerApprovals {
  approvals: StandingApproval[];
  owners: string[];
  accepted: boolean;
  reason: ApprovalsReason;
}

export interface FileTrustStat {
  isFile: boolean;
  isSymbolicLink: boolean;
  uid: number;
  mode: number;
  nlink: number;
}

const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

export function commsRunsRoot(override?: string): string {
  if (override && override.trim()) return override;
  return process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
}

export function commsDir(runsDir: string): string {
  return join(runsDir, 'comms-agent');
}

/** Owner-only. Callers cannot point this at another directory, and `$HOME` is ignored. */
export function ownerApprovalsPath(home?: string): string {
  const root = home ?? realHome();
  if (!root) throw new Error('Account home is unavailable.');
  return join(root, '.ashlr', 'comms-agent', 'standing-approvals.json');
}

/** A private regular file owned by this user. Mode 0600 is required where the platform records it. */
export function privateOwnerFile(stat: FileTrustStat, uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null): ApprovalsReason | 'ok' {
  if (stat.isSymbolicLink) return 'symlink';
  if (!stat.isFile || stat.nlink !== 1) return 'not-file';
  if (uid !== null && stat.uid !== uid) return 'owner';
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) return 'mode';
  return 'ok';
}

async function ensureDir(runsDir: string): Promise<string> {
  const dir = commsDir(runsDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Comms agent directory must be a regular directory.');
  await chmod(dir, 0o700);
  return dir;
}

async function assertNoSymlink(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('Refusing a symlink.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function readRegular(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Comms record must be a regular file.');
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

async function readPrivate(runsDir: string, name: string): Promise<string | null> {
  const file = join(commsDir(runsDir), name);
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) throw new Error('Refusing a symlink.');
    if (!info.isFile()) throw new Error('Comms record must be a regular file.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return readRegular(file);
}

async function appendPrivate(runsDir: string, name: string, line: string): Promise<void> {
  const dir = await ensureDir(runsDir);
  const file = join(dir, name);
  await assertNoSymlink(file);
  const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Comms record must be a regular file.');
    await handle.appendFile(`${line}\n`);
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}

export async function readInbox(runsDir: string): Promise<InboxRead> {
  const text = await readPrivate(runsDir, 'inbox.json');
  if (text === null || text.trim() === '') return { messages: [], rows: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; }
  catch { throw new Error('Inbox file is not valid JSON.'); }
  const inbox = parseInboxDocument(parsed);
  if (!inbox) throw new Error('Inbox file is not a Comms inbox document.');
  return inbox;
}

export async function writeInbox(runsDir: string, messages: readonly InboxMessage[], rows: readonly Record<string, unknown>[] = []): Promise<void> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (typeof row.id === 'string') byId.set(row.id, row);
  }
  const kept = messages.map(message => byId.get(message.id) ?? { ...message });
  const dir = await ensureDir(runsDir);
  const target = join(dir, 'inbox.json');
  await assertNoSymlink(target);
  const temporary = join(dir, `.inbox.${randomUUID()}.tmp`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ messages: kept }, null, 2)}\n`);
    await handle.chmod(0o600);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await assertNoSymlink(target);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function appendArchive(runsDir: string, message: Record<string, unknown>): Promise<void> {
  await appendPrivate(runsDir, 'archive.jsonl', JSON.stringify(message));
}

/** Every id the archive already holds, plus the damaged-line count.
 * Intake dedupes against it so a re-delivered message can never resurrect
 * a resolved or bulk-archived row into the pending inbox. Bad lines are
 * skipped like every append-only log and counted in `skipped` — a skipped
 * row could hide an archived id, so partial coverage is reported, never
 * passed off as complete; an absent archive is a verified-empty set, never
 * an error. */
export async function readArchiveIds(runsDir: string): Promise<CommsArchiveIdsRead> {
  const text = await readPrivate(runsDir, 'archive.jsonl');
  const ids = new Set<string>();
  if (text === null) return { ids, skipped: 0 };
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const id = (parsed as Record<string, unknown>).id;
        if (typeof id === 'string' && id !== '') { ids.add(id); continue; }
      }
      skipped += 1;
    } catch { skipped += 1; }
  }
  return { ids, skipped };
}

/** Every verified archive row as its parsed inbox message, in append order,
 * plus the damaged-line count — the content half of the archive the id-only
 * `readArchiveIds` dedupe read cannot serve. `archive.jsonl` is the resolved
 * half of the mail lifecycle: bulk and bot mail triage files away and every
 * message a delivered reply answered. A skipped row could be resolved mail
 * the page never shows, so partial coverage is reported, never passed off
 * as the complete archive; 0 on a clean or absent log. */
export async function readArchive(runsDir: string): Promise<CommsArchiveRead> {
  const text = await readPrivate(runsDir, 'archive.jsonl');
  if (text === null) return { messages: [], skipped: 0 };
  const messages: InboxMessage[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed = parseInboxDocument({ messages: [JSON.parse(line)] });
      const message = parsed?.messages[0];
      if (message !== undefined) messages.push(message);
      else skipped += 1;
    } catch { skipped += 1; }
  }
  return { messages, skipped };
}

function isDraft(value: unknown): value is CommsDraft {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const draft = value as Record<string, unknown>;
  return (draft.status === 'pending' || (draft.status === 'sent' && typeof draft.resolvedAt === 'string'))
    && typeof draft.id === 'string'
    && typeof draft.transport === 'string' && isCommsTransport(draft.transport)
    && typeof draft.recipient === 'string'
    && typeof draft.subject === 'string'
    && typeof draft.body === 'string'
    && typeof draft.messageId === 'string'
    && typeof draft.createdAt === 'string'
    && (draft.resolvedAt === undefined || typeof draft.resolvedAt === 'string')
    && scrubSecrets(JSON.stringify({ recipient: draft.recipient, subject: draft.subject, body: draft.body })) === JSON.stringify({ recipient: draft.recipient, subject: draft.subject, body: draft.body });
}

export async function appendDraft(runsDir: string, draft: CommsDraft): Promise<void> {
  if (!isDraft(draft)) throw new Error('Draft is not storable.');
  await appendPrivate(runsDir, 'drafts.jsonl', JSON.stringify(draft));
}

export async function listDrafts(runsDir: string): Promise<CommsDraftsRead> {
  const text = await readPrivate(runsDir, 'drafts.jsonl');
  if (text === null) return { drafts: [], skipped: 0 };
  // Append-only store: the last record per id wins, so a 'sent' resolution
  // supersedes its 'pending' line and repeated passes cannot duplicate one.
  // Damaged lines are skipped like every append-only log and counted in
  // `skipped` — a torn row could be the pending approval or the 'sent'
  // mark a dedupe relies on, so partial coverage is reported, never
  // passed off as the complete store.
  const byId = new Map<string, CommsDraft>();
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isDraft(parsed)) byId.set(parsed.id, parsed);
      else skipped += 1;
    } catch { skipped += 1; }
  }
  return { drafts: [...byId.values()], skipped };
}

export async function appendSendLog(runsDir: string, entry: SendLogEntry): Promise<void> {
  if (entry.result !== 'sent') throw new Error('Only completed sends are logged.');
  if (entry.credentialHandle !== null && !/^phm_[A-Za-z0-9_-]+$/.test(entry.credentialHandle)) {
    throw new Error('Send log credentials must be Phantom Secrets handles.');
  }
  await appendPrivate(runsDir, 'send-log.jsonl', JSON.stringify(entry));
}

export async function readSendLog(runsDir: string): Promise<CommsSendLogRead> {
  const text = await readPrivate(runsDir, 'send-log.jsonl');
  if (text === null) return { entries: [], skipped: 0 };
  const entries: SendLogEntry[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entry = parsed as Partial<SendLogEntry>;
        if (entry.result === 'sent' && typeof entry.transport === 'string' && isCommsTransport(entry.transport) && typeof entry.recipient === 'string') {
          entries.push(entry as SendLogEntry);
          continue;
        }
      }
      skipped += 1;
    } catch { skipped += 1; }
  }
  return { entries, skipped };
}

function isRunSend(value: unknown): value is CommsRunSend {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  return typeof send.transport === 'string' && isCommsTransport(send.transport)
    && typeof send.recipient === 'string'
    && (send.status === 'sent' || send.status === 'drafted' || send.status === 'refused')
    && typeof send.reason === 'string';
}

function isRunTriage(value: unknown): value is CommsRunRecord['triage'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const triage = value as Record<string, unknown>;
  return typeof triage.kept === 'number' && typeof triage.archived === 'number'
    && typeof triage.drafted === 'number' && typeof triage.deleted === 'number';
}

function isTriageSummary(value: unknown): value is TriageSummary {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const summary = value as Record<string, unknown>;
  return typeof summary.id === 'string' && summary.id.length > 0 && summary.id.length <= 128
    && typeof summary.class === 'string' && (MAIL_CLASSES as readonly string[]).includes(summary.class)
    && typeof summary.summary === 'string';
}

function isRunRecord(value: unknown): value is CommsRunRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schema === 'comms-agent.run.v1'
    && typeof record.at === 'string'
    && (record.lane === null || typeof record.lane === 'string')
    && typeof record.laneReason === 'string'
    && isRunTriage(record.triage)
    && Array.isArray(record.sends) && record.sends.every(isRunSend)
    && (record.summaries === undefined
      || (Array.isArray(record.summaries) && record.summaries.every(isTriageSummary)));
}

/** Append one completed pass to the run journal. The record is the pass's
 * own report plus its completion time; malformed records are refused before
 * they can poison the journal `status` reads. */
export async function appendRunRecord(runsDir: string, record: CommsRunRecord): Promise<void> {
  if (!isRunRecord(record)) throw new Error('Run record is not storable.');
  await appendPrivate(runsDir, 'runs.jsonl', JSON.stringify(record));
}

/** The tolerant fold every run-journal read shares: verified records in
 * append order plus the damaged-line count. Bad lines are skipped like every
 * other append-only log and counted in `skipped` — a torn row could be a
 * completed pass, so partial coverage is reported rather than folded into a
 * complete pass history. */
function foldRunRecords(text: string): { records: CommsRunRecord[]; skipped: number } {
  const records: CommsRunRecord[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRunRecord(parsed)) records.push(parsed);
      else skipped += 1;
    } catch { skipped += 1; }
  }
  return { records, skipped };
}

/** The last readable run record. A file with no valid record returns
 * `record: null`. */
export async function readRunJournal(runsDir: string): Promise<CommsRunJournal> {
  const text = await readPrivate(runsDir, 'runs.jsonl');
  if (text === null) return { status: 'missing', skipped: 0 };
  const { records, skipped } = foldRunRecords(text);
  return { status: 'ok', record: records.at(-1) ?? null, skipped };
}

/** The run-journal history read on the same contract as `readOwnerNotices`:
 * every verified record in append order (oldest first) plus the damaged-line
 * count, so a history page's coverage is reported rather than passed off as
 * the complete journal. An absent journal is a verified-empty read, never an
 * error; an unreadable one throws like every other private store read. */
export interface CommsRunHistoryRead {
  records: CommsRunRecord[];
  skipped: number;
}

export async function readRunHistory(runsDir: string): Promise<CommsRunHistoryRead> {
  const text = await readPrivate(runsDir, 'runs.jsonl');
  if (text === null) return { records: [], skipped: 0 };
  return foldRunRecords(text);
}

function isOwnerNotice(value: unknown): value is OwnerThreadNotice {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const notice = value as Record<string, unknown>;
  return typeof notice.at === 'string'
    && notice.kind === 'draft'
    && typeof notice.draftId === 'string'
    && typeof notice.transport === 'string' && isCommsTransport(notice.transport)
    && typeof notice.recipient === 'string';
}

export async function appendOwnerNotice(runsDir: string, notice: OwnerThreadNotice): Promise<void> {
  if (!isOwnerNotice(notice)) throw new Error('Owner notice is not storable.');
  await appendPrivate(runsDir, 'owner-thread.jsonl', JSON.stringify(notice));
}

/** Every verified owner-thread notice, plus the damaged-line count. The
 * journal is append-only creation events — one per unique drafted reply —
 * with no resolution rows, so the read reports records verbatim rather than
 * folding like the drafts log. Bad lines are skipped like every append-only
 * log and counted in `skipped`; an absent journal is a verified-empty read,
 * never an error. */
export async function readOwnerNotices(runsDir: string): Promise<CommsOwnerNoticesRead> {
  const text = await readPrivate(runsDir, 'owner-thread.jsonl');
  if (text === null) return { notices: [], skipped: 0 };
  const notices: OwnerThreadNotice[] = [];
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isOwnerNotice(parsed)) notices.push(parsed);
      else skipped += 1;
    } catch { skipped += 1; }
  }
  return { notices, skipped };
}

function parseApprovals(text: string): OwnerApprovals {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { approvals: [], owners: [], accepted: false, reason: 'malformed' };
    }
    const record = parsed as { approvals?: unknown; owners?: unknown };
    const approvals: StandingApproval[] = [];
    if (Array.isArray(record.approvals)) {
      for (const row of record.approvals) {
        if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
        const approval = row as { transport?: unknown; recipient?: unknown };
        if (typeof approval.transport === 'string' && isCommsTransport(approval.transport)
          && typeof approval.recipient === 'string' && approval.recipient.trim() && approval.recipient.length <= 256) {
          approvals.push({ transport: approval.transport, recipient: approval.recipient.trim() });
        }
      }
    }
    const owners = Array.isArray(record.owners)
      ? record.owners.filter((owner): owner is string => typeof owner === 'string' && owner.trim().length > 0).map(owner => owner.trim())
      : [];
    return { approvals, owners, accepted: true, reason: 'ok' };
  } catch {
    return { approvals: [], owners: [], accepted: false, reason: 'malformed' };
  }
}

const emptyApprovals = (reason: ApprovalsReason, accepted: boolean): OwnerApprovals =>
  ({ approvals: [], owners: [], accepted, reason });

/**
 * Open `path` with O_NOFOLLOW and judge that handle. A separate lstat is not
 * the trust decision: the inode that was opened is.
 */
export async function readApprovalsFile(path: string): Promise<OwnerApprovals> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return emptyApprovals('missing', true);
    if (code === 'ELOOP') return emptyApprovals('symlink', false);
    throw error;
  }
  try {
    const info = await handle.stat();
    const trust = privateOwnerFile({
      isFile: info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
      uid: info.uid,
      mode: info.mode,
      nlink: info.nlink,
    });
    if (trust !== 'ok') return emptyApprovals(trust, false);
    const text = await handle.readFile({ encoding: 'utf8' });
    if (!text.trim()) return emptyApprovals('missing', true);
    return parseApprovals(text);
  } finally {
    await handle.close();
  }
}

/** Read the fixed owner file. A missing file grants nothing. An unsafe file is refused. */
export async function readOwnerApprovals(): Promise<OwnerApprovals> {
  return readApprovalsFile(ownerApprovalsPath());
}
