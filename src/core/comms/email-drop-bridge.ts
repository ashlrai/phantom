/**
 * RQ-PHX-EMAILDROPCHANNEL31: drop-folder email → MASON-INBOX.md bridge.
 *
 * Mason's Oct 31 order is channel-agnostic input: any verified channel lands in
 * the shared inbox and the agent bus, dedupes, attributes its source, and acks
 * on the same channel. Email joins through a drop folder, not IMAP: any mail
 * path (Mail.app rule, fetchmail, a forwarder script) saves raw RFC 822
 * messages as `*.eml` into an inbound directory. Phantom parses them, verifies
 * the sender against an explicit allowlist, receipt-writes the body into
 * MASON-INBOX.md under channel `email`, mirrors to the durable agent bus, and
 * writes the acknowledgement as a reply `.eml` into an outbound directory the
 * same mail path can send. Transport stays outside Phantom; verification,
 * dedupe, attribution and ack live inside it. No new dependency, no
 * credentials, no network.
 *
 *   parseEmlMessage(raw)              — pure RFC 822 subset parse; null without
 *     a parseable From. Headers unfold continuation lines and are
 *     case-insensitive; the body is the first text/plain part (or the raw body
 *     when not multipart) with `>` quote lines and the `-- ` signature cut,
 *     capped at 8 KB.
 *   emailChannelMessage(parsed, set)  — first gate: null unless the From
 *     address is in the allowlist. Maps to channel `email`, canonical sender
 *     `email:<address>`; the receiver's allowedSenderIds is the second gate —
 *     same split as telegramChannelMessage + configuredOwnerIds.
 *   recordEmailToInbox(raw, opts)     — runs the shared channel receiver for
 *     one raw message; the acknowledge callback writes a reply `.eml` (To the
 *     sender, `Re:` subject, In-Reply-To/References the original Message-ID)
 *     carrying formatChannelAck() plus an `Inbox:` preview line. Message-IDs
 *     of accepted mails persist in <runsDir>/queue/email-drop-seen.jsonl and
 *     are skipped as duplicates on sight — the journal self-compacts to its
 *     newest ids once oversized, and the receiver's body-hash window is the
 *     other dedupe layer. When the parsed subject or body is an exact,
 *     short owner status ask (isOwnerStatusRequest — the two fields are
 *     checked separately because the channel message body joins them as
 *     "subject\n\nbody", so the ask can sit in either), the mail is journaled
 *     like any other order and a non-duplicate ack carries the
 *     composeOwnerStatusReply() digest as its whole reply body instead of the
 *     generic ack text; a duplicate keeps the generic receipt.
 *   runEmailDropOnce(opts)            — one pass over `*.eml` in inboxDir in
 *     name order; every handled file is renamed into processedDir (never
 *     deleted) and one bad file never throws or stops the pass.
 *
 * Like Telegram's `sender-not-allowed`, a sender not on the From allowlist gets no reply and
 * no inbox write. A failed outbox write never unwrites an accepted entry.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createChannelReceiver, OPERATOR_SENDER_ID, type ChannelAck, type ChannelEnvelope, type ChannelMessage, type ChannelReceiveResult } from '../fleet/channel-envelope.js';
import { formatChannelAck } from '../fleet/channel-ack-text.js';
import { allowOperatorMessage } from '../fleet/operator-glance.js';
import { emailPaired, rememberEmailPair } from '../fleet/operator-glance-read.js';
import { composeOwnerStatusReply, isOwnerStatusRequest, OWNER_STATUS_FALLBACK } from '../agents/owner-status-reply.js';
import { dkimPasses, readOperatorSecret, stripPairingSecret } from '../fleet/operator-proof.js';
import { isOtherWritable } from './email-drop-config.js';
import { emailFleetStatus, type EmailFleetStatusReaders } from './email-fleet-status.js';
import { isEmailNeedsCommand, runEmailNeedsCommand } from './email-needs-command.js';
import { listNeedsMason } from '../fleet/needs-mason-resolve.js';
import { resolveNeedsMasonWithInbox } from '../fleet/needs-mason-relay.js';
import { renderNeedsCommandReply } from './telegram-needs-command.js';
import { deliverCosResult } from '../cos/intake.js';

/** Place an explicitly approved result in the existing mail transport outbox. */
export async function deliverEmailCosResult(id: string, approvedDigest: string,
  opts: Pick<EmailDropRecordOptions, 'runsDir' | 'outboxDir'>): Promise<void> {
  await deliverCosResult(id, approvedDigest, async draft => {
    const address = draft.origin.senderId.replace(/^email:/, '');
    if (draft.origin.channel !== 'email' || !draft.origin.senderId.startsWith('email:') ||
        !/^[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+$/.test(address) || !opts.outboxDir ||
        !SAFE_MESSAGE_ID.test(draft.origin.threadId ?? '')) throw new Error('No verified email origin');
    mkdirSync(opts.outboxDir, { recursive: true, mode: 0o700 });
    const headers = [`To: ${address}`, 'Subject: Phantom result',
      `In-Reply-To: <${draft.origin.threadId}>`, `References: <${draft.origin.threadId}>`,
      'Content-Type: text/plain; charset=utf-8'];
    writeFileSync(join(opts.outboxDir, `${id}.result.eml`), `${headers.join('\r\n')}\r\n\r\n${draft.text}\r\n`, { flag: 'wx', mode: 0o600 });
  }, opts.runsDir);
}

export interface ParsedEml {
  from: string;
  messageId: string | null;
  subject: string;
  body: string;
  inReplyTo: string | null;
  authenticationResults: string | null;
}

export interface EmailDropRecordOptions {
  /** Bare lowercase sender addresses admitted through the adapter gate. */
  allowedSenders: ReadonlySet<string>;
  /** Shared runs context (inbox + receipt + seen-id stores). Default ~/.ashlr-runs. */
  runsDir?: string;
  /** Clock seam for tests. */
  now?: () => Date;
  /** Directory reply `.eml` files are written to; no replies without it. */
  outboxDir?: string;
  /** Store root for the default bus publish sink (test seam). */
  busRoot?: string;
  /** Trusted test seams for the local status readers. */
  statusReaders?: EmailFleetStatusReaders;
  /** Composer seam for the "Phantom status" digest reply; a throw degrades to
   * the fixed OWNER_STATUS_FALLBACK (test seam). */
  ownerStatusComposer?: (runsDir: string, now: Date) => Promise<string>;
}

// `ok` retains its meaning as inbox-receiver success. Status replies are not
// inbox receipts, so they have an explicit outcome instead of a fabricated ack.
export type EmailDropResult = ChannelReceiveResult | {
  ok: false; kind: 'status'; reason: 'status-queued' | 'status-duplicate';
};

export interface EmailDropRunOptions extends EmailDropRecordOptions {
  inboxDir: string;
  outboxDir: string;
  processedDir: string;
}

export interface EmailDropCounts {
  accepted: number;
  duplicate: number;
  refused: number;
  failed: number;
  /** Present when the pass handled status messages; accepted counts include queued replies. */
  status?: { queued: number; duplicate: number };
  /** Set when the pass did nothing because this folder is writable by other users. */
  unsafeFolder?: 'inbox' | 'processed' | 'outbox';
}

const BODY_CAP_BYTES = 8 * 1024;
const SEEN_LIMIT = 5_000;
/** Seen-journal compaction trigger: past this size the append rewrites the
 * file to its last SEEN_LIMIT rows, so the journal self-bounds instead of
 * growing forever. */
const SEEN_MAX_BYTES = 2 * 1024 * 1024;
/** Tail window both seen-journal reads use. A row is `{"id":"<id>"}` with the
 * id capped at 998 chars by messageIdToken — under ~1.1 KiB — so SEEN_LIMIT
 * rows need under 5.5 MiB; 6 MiB always covers the whole kept window, which
 * means the dedupe read consults exactly the last SEEN_LIMIT ids at any file
 * size rather than answering "nothing seen" past a cliff. */
const SEEN_READ_BYTES = 6 * 1024 * 1024;
export const EMAIL_DROP_MAX_BYTES = 2 * 1024 * 1024;

/** Read only a bounded regular file, without following a final-component symlink. */
function readDropMessage(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > EMAIL_DROP_MAX_BYTES) throw new Error('invalid drop file');
    const buffer = Buffer.alloc(EMAIL_DROP_MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, null);
      if (read === 0) break;
      size += read;
    }
    if (size > EMAIL_DROP_MAX_BYTES) throw new Error('oversized drop file');
    return buffer.subarray(0, size).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
const ADDRESS = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*/;

/** A header value that can never inject extra headers into a reply. */
function safeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** Bare lowercase address from a From value, or null when nothing parses. */
function extractAddress(header: string | undefined): string | null {
  if (!header) return null;
  const bracketed = /<([^<>]+)>/.exec(header);
  const match = (bracketed ? bracketed[1]! : header).match(ADDRESS);
  return match ? match[0].toLowerCase() : null;
}

/** Message-ID / In-Reply-To inner token, without angle brackets. */
function messageIdToken(header: string | undefined): string | null {
  if (!header) return null;
  const bracketed = /<([^<>]+)>/.exec(header);
  const token = (bracketed ? bracketed[1]! : header).trim().split(/\s+/)[0];
  return token && token.length <= 998 ? token : null;
}

/** Unfolded header lines → lowercase-name map (first occurrence wins). */
function parseHeaders(section: string): Map<string, string> {
  const headers = new Map<string, string>();
  let name: string | null = null;
  for (const line of section.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (name !== null) headers.set(name, `${headers.get(name)} ${line.trim()}`);
      continue;
    }
    const match = /^([!-9;-~]+):\s*(.*)$/.exec(line);
    name = match ? match[1]!.toLowerCase() : null;
    if (name !== null && !headers.has(name)) headers.set(name, match![2]!.trim());
  }
  return headers;
}

/** Split headers and body at the first blank line. */
function splitMessage(raw: string): { headerSection: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw);
  return match
    ? { headerSection: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) }
    : { headerSection: raw, body: '' };
}

/** Match the actual text part, before quote/signature stripping or truncation. */
function isFleetStatusRequest(raw: string): boolean {
  const { headerSection, body } = splitMessage(raw);
  const contentType = parseHeaders(headerSection).get('content-type');
  const text = /^multipart\//i.test(contentType ?? '')
    ? firstTextPlain(contentType, body)
    : !contentType || /^text\/plain(?:\s*;|$)/i.test(contentType) ? body : null;
  return text !== null && text.trim() === '/fleet-status';
}

/**
 * First text/plain body in a multipart tree; unlabelled parts are text/plain.
 * The walk is line-based so preamble and `--boundary--` epilogue never count
 * as parts, and nested multipart sections recurse.
 */
function firstTextPlain(contentType: string | undefined, body: string): string | null {
  if (!/^multipart\//i.test(contentType ?? '')) return null;
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType ?? '')?.[1]?.trim();
  if (!boundary) return null;
  const marker = `--${boundary}`;
  const segments: string[] = [];
  let current: string[] | null = null;
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trimEnd();
    if (trimmed === marker) {
      if (current !== null) segments.push(current.join('\n'));
      current = [];
    } else if (trimmed === `${marker}--`) {
      if (current !== null) segments.push(current.join('\n'));
      break;
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) segments.push(current.join('\n')); // truncated tail part still counts
  for (const segment of segments) {
    const normalized = segment.replace(/\r\n/g, '\n');
    if (!normalized.trim()) continue;
    // A part always opens with its header lines or with one empty line meaning
    // "no headers" — a leading empty line is never body text itself.
    const part = normalized.startsWith('\n')
      ? { headerSection: '', body: normalized.slice(1) }
      : splitMessage(normalized);
    const partType = parseHeaders(part.headerSection).get('content-type');
    if (partType && /^multipart\//i.test(partType)) {
      const nested = firstTextPlain(partType, part.body);
      if (nested !== null) return nested;
    } else if (!partType || /^text\/plain(?:\s*;|$)/i.test(partType)) {
      return part.body;
    }
  }
  return null;
}

/** Longest UTF-8 prefix within `maxBytes` — the body cap is a byte cap. */
function capUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

/**
 * Parse one raw RFC 822 message. Returns null without a parseable From — the
 * adapter's only identity evidence is that header, so an absent or unreadable
 * one fails closed.
 */
export function parseEmlMessage(raw: string): ParsedEml | null {
  if (typeof raw !== 'string' || !raw) return null;
  const { headerSection, body } = splitMessage(raw);
  const headers = parseHeaders(headerSection);
  const from = extractAddress(headers.get('from'));
  if (!from) return null;
  const text = firstTextPlain(headers.get('content-type'), body) ?? body;
  const kept: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (/^--\s*$/.test(line)) break; // signature separator ends the message text
    if (!line.startsWith('>')) kept.push(line);
  }
  return {
    from,
    messageId: messageIdToken(headers.get('message-id')),
    subject: headers.get('subject') ?? '',
    body: capUtf8Bytes(kept.join('\n'), BODY_CAP_BYTES).trim(),
    inReplyTo: messageIdToken(headers.get('in-reply-to')),
    authenticationResults: headers.get('authentication-results') ?? null,
  };
}

/**
 * First gate: map a parsed message to a canonical channel message only when
 * its From is on the allowlist; the receiver allowlist is the second gate.
 * The body carries the subject line first so attribution and search see it.
 */
export function emailChannelMessage(parsed: ParsedEml, allowedSenders: ReadonlySet<string>): ChannelMessage | null {
  if (!parsed || !allowedSenders.has(parsed.from)) return null;
  const subject = parsed.subject.trim();
  return {
    channel: 'email',
    verifiedSenderId: `email:${parsed.from}`,
    body: subject ? `${subject}\n\n${parsed.body}` : parsed.body,
  };
}

/** Runs dir for both the receiver stores and the seen file (same default). */
function runsRoot(runsDir: string | undefined): string {
  return runsDir ?? join(homedir(), '.ashlr-runs');
}

function seenFilePath(runsDir: string | undefined): string {
  return join(runsRoot(runsDir), 'queue', 'email-drop-seen.jsonl');
}

const SAFE_MESSAGE_ID = /^[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[A-Za-z0-9.-]+$/;

// Status and needs requests use permanent exclusive claims rather than the bounded,
// best-effort inbox journal: a replay must not read or queue a second reply.
function statusClaimPath(runsDir: string | undefined, id: string): string {
  const hash = createHash('sha256').update(id).digest('hex');
  return join(runsRoot(runsDir), 'queue', 'email-status-seen', hash);
}

function statusWasClaimed(path: string): boolean {
  try { statSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** The last `maxBytes` of a file as text; null when it cannot be read as a
 * regular file. `truncated` means the window started inside the file, so the
 * first returned line may be torn — callers drop through the first newline.
 * O_NONBLOCK keeps a FIFO planted at the name from blocking the open; regular
 * files ignore the flag, and the fstat check refuses it before any read. */
function readFileTail(file: string, maxBytes: number): { text: string; truncated: boolean } | null {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const want = Math.min(stat.size, maxBytes);
    const start = stat.size - want;
    const buffer = Buffer.alloc(want);
    let offset = 0;
    while (offset < want) {
      const read = readSync(fd, buffer, offset, want - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    return { text: buffer.subarray(0, offset).toString('utf8'), truncated: stat.size > maxBytes };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The kept window of a seen-journal tail read: whole text, or text past the
 * first newline when the window cut mid-file — the same torn-first-line rule
 * every bounded tail reader applies. */
function seenTailText(tail: { text: string; truncated: boolean }): string {
  if (!tail.truncated) return tail.text;
  const firstBreak = tail.text.indexOf('\n');
  return firstBreak < 0 ? '' : tail.text.slice(firstBreak + 1);
}

/** Message-IDs recorded for accepted receipts — the last SEEN_LIMIT lines win.
 * The journal is append-only, but the read takes the bounded tail rather than
 * the whole file: a file grown past SEEN_MAX_BYTES by an older build or an
 * external append still answers with its newest ids instead of an empty set —
 * the old whole-file size cliff silently disabled this dedupe layer forever,
 * and redelivered mail outside the receiver's window re-acked. */
function readSeenMessageIds(runsDir: string | undefined): Set<string> {
  const ids = new Set<string>();
  try {
    const tail = readFileTail(seenFilePath(runsDir), SEEN_READ_BYTES);
    if (tail === null) return ids;
    const lines = seenTailText(tail).split('\n').filter((line) => line.trim());
    for (const line of lines.slice(-SEEN_LIMIT)) {
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof (row as { id?: unknown }).id === 'string') ids.add((row as { id: string }).id);
      } catch { /* a torn line is ignored, never fatal */ }
    }
  } catch { /* an unreadable seen file degrades to receiver dedupe only */ }
  return ids;
}

/** Compact the append-only seen journal to its last SEEN_LIMIT lines once it
 * passes SEEN_MAX_BYTES — the read consults only that window anyway, so the
 * rewrite drops nothing dedupe uses and the file stops growing without bound.
 * Temp+rename keeps a torn write from truncating the journal; an append that
 * lands between the tail read and the rename is the only row the rewrite can
 * lose — the same best-effort trade every row in this journal already makes —
 * and a failed compaction simply retries on the next accepted mail. */
function compactSeenFile(file: string): void {
  try {
    if (statSync(file).size <= SEEN_MAX_BYTES) return;
    const tail = readFileTail(file, SEEN_READ_BYTES);
    if (tail === null) return;
    const lines = seenTailText(tail).split('\n').filter((line) => line.trim()).slice(-SEEN_LIMIT);
    if (lines.length === 0) return;
    const temp = `${file}.compact-${process.pid}`;
    writeFileSync(temp, `${lines.join('\n')}\n`, 'utf8');
    renameSync(temp, file);
  } catch { /* best effort: the journal stays oversized until a later pass compacts it */ }
}

/** Append-only journal of accepted Message-IDs; compacted to its kept window
 * once oversized, never fatal. */
function recordSeenMessageId(runsDir: string | undefined, id: string): void {
  try {
    const file = seenFilePath(runsDir);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ id })}\n`, 'utf8');
    compactSeenFile(file);
  } catch { /* a lost seen row only means a future redelivery re-acks */ }
}

function sanitizeFileStem(id: string): string {
  const stem = id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 120);
  return stem || 'message';
}

/**
 * The same-channel acknowledgement: a reply `.eml` any mail path can send.
 * Header values are sanitized against injection. Best effort — callers catch,
 * and a transport failure never unwrites a receipt.
 */
function writeReplyEml(outboxDir: string, parsed: ParsedEml, text: string, stem: string): void {
  const headers = [
    `To: ${parsed.from}`,
    `Subject: Re: ${safeHeaderValue(parsed.subject) || '(no subject)'}`,
  ];
  if (parsed.messageId) {
    headers.push(`In-Reply-To: <${parsed.messageId}>`);
    headers.push(`References: <${parsed.messageId}>`);
  }
  headers.push('Content-Type: text/plain; charset=utf-8');
  mkdirSync(outboxDir, { recursive: true });
  writeFileSync(join(outboxDir, `${stem}.reply.eml`), `${headers.join('\r\n')}\r\n\r\n${text}\r\n`, 'utf8');
}

/** The "Phantom status" answer: the owner digest, or the fixed fallback when a composer fails. */
async function ownerStatusAckText(opts: EmailDropRecordOptions): Promise<string> {
  const compose = opts.ownerStatusComposer ?? composeOwnerStatusReply;
  try { return await compose(runsRoot(opts.runsDir), (opts.now ?? (() => new Date()))()); }
  catch { return OWNER_STATUS_FALLBACK; }
}

/**
 * Record one raw `.eml` into the shared channel receiver. Unparseable input is
 * `invalid`; an unlisted sender is `sender-not-allowed` (silent, like
 * Telegram); a Message-ID already journaled returns a duplicate ack without a
 * second inbox write and still leaves a reply for the mail path to send.
 */
export async function recordEmailToInbox(
  raw: string,
  opts: EmailDropRecordOptions,
): Promise<EmailDropResult> {
  const received = parseEmlMessage(raw);
  if (!received) return { ok: false, reason: 'invalid' };
  if (!opts.allowedSenders.has(received.from)) return { ok: false, reason: 'sender-not-allowed' };
  const secret = readOperatorSecret();
  if (secret.state === 'invalid') return { ok: false, reason: 'sender-not-allowed' };
  let parsed = received;
  if (secret.state === 'ready' && secret.secret) {
    if (!dkimPasses(parsed.authenticationResults, parsed.from)) return { ok: false, reason: 'sender-not-allowed' };
    const stripped = stripPairingSecret(parsed.body, secret.secret);
    const paired = emailPaired(parsed.from, runsRoot(opts.runsDir));
    if (!stripped.presented && !paired) return { ok: false, reason: 'sender-not-allowed' };
    if (stripped.presented) rememberEmailPair(parsed.from, runsRoot(opts.runsDir));
    parsed = { ...parsed, body: stripped.body };
    if (!parsed.body && stripped.presented) {
      if (!opts.outboxDir || !parsed.messageId) return { ok: false, reason: 'invalid' };
      try {
        mkdirSync(opts.outboxDir, { recursive: true });
        writeFileSync(join(opts.outboxDir, `paired-${createHash('sha256').update(parsed.messageId).digest('hex')}.reply.eml`),
          `To: ${parsed.from}\r\nSubject: Re: Phantom\r\nIn-Reply-To: <${parsed.messageId}>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPaired.\r\n`,
          { mode: 0o600, flag: 'wx' });
      } catch { return { ok: false, reason: 'write-failed' }; }
      return { ok: false, kind: 'status', reason: 'status-queued' };
    }
  } else if (!emailPaired(parsed.from, runsRoot(opts.runsDir)) || !dkimPasses(parsed.authenticationResults, parsed.from)) {
    return { ok: false, reason: 'sender-not-allowed' };
  }
  if (!allowOperatorMessage(`email:${parsed.from}`, (opts.now ?? (() => new Date()))().getTime())) {
    if (opts.outboxDir && parsed.messageId) {
      try {
        mkdirSync(opts.outboxDir, { recursive: true });
        writeFileSync(join(opts.outboxDir, `slow-${createHash('sha256').update(parsed.messageId).digest('hex')}.reply.eml`),
          `To: ${parsed.from}\r\nSubject: Re: Phantom\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSlow down.\r\n`,
          { mode: 0o600, flag: 'wx' });
      } catch { /* best-effort */ }
    }
    return { ok: false, reason: 'full' };
  }
  const message = emailChannelMessage(parsed, opts.allowedSenders);
  if (!message) return { ok: false, reason: 'sender-not-allowed' };
  // An exact, short owner status ask is journaled like any other order below
  // and its ack carries the status digest — the /fleet-status command arm
  // must not claim it first. The parsed subject and body are each tested (the
  // channel message body joins them as "subject\n\nbody"), so an ask works
  // from a subject-only mail as well as a body-only one.
  const ownerStatusAsk = isOwnerStatusRequest(parsed.body) || isOwnerStatusRequest(parsed.subject);
  // Allowlist, exact-domain DKIM and prior pairing are mandatory. A configured
  // secret can establish the pairing on the first authenticated mail. The secret
  // line is removed before the order is logged. Inbound text is never a command.
  try {
    const status = isFleetStatusRequest(raw);
    const claim = parsed.messageId ? statusClaimPath(opts.runsDir, parsed.messageId) : null;
    if (claim && statusWasClaimed(claim)) return { ok: false, kind: 'status', reason: 'status-duplicate' };
    const commandText = parsed.body.trim() || parsed.subject.trim();
    if (isEmailNeedsCommand(commandText)) {
      // Same replay protection as status: one permanent claim per Message-ID, so a
      // redelivered mail never resolves or replies twice.
      if (!parsed.messageId || !SAFE_MESSAGE_ID.test(parsed.messageId) || !claim || !opts.outboxDir) return { ok: false, reason: 'invalid' };
      mkdirSync(dirname(claim), { recursive: true });
      try { writeFileSync(claim, '', { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, kind: 'status', reason: 'status-duplicate' };
        throw error;
      }
      const reply = await runEmailNeedsCommand(commandText, {
        list: listNeedsMason,
        resolve: (request, options) => resolveNeedsMasonWithInbox(request, { ...options, ...(opts.busRoot ? { bus: { root: opts.busRoot } } : {}) }),
        runsDir: runsRoot(opts.runsDir),
      });
      mkdirSync(opts.outboxDir, { recursive: true });
      const headers = [`To: ${parsed.from}`, 'Subject: Re: Phantom needs', `In-Reply-To: <${parsed.messageId}>`,
        `References: <${parsed.messageId}>`, 'Content-Type: text/plain; charset=utf-8'];
      writeFileSync(join(opts.outboxDir, `needs-${createHash('sha256').update(parsed.messageId).digest('hex')}.reply.eml`),
        `${headers.join('\r\n')}\r\n\r\n${renderNeedsCommandReply(reply)}\r\n`, { flag: 'wx', mode: 0o600 });
      return { ok: false, kind: 'status', reason: 'status-queued' };
    }
    if (status) {
      // A safe Message-ID is required for threading and durable replay protection.
      if (!parsed.messageId || !SAFE_MESSAGE_ID.test(parsed.messageId) || !claim || !opts.outboxDir) {
        return { ok: false, reason: 'invalid' };
      }
      if (readSeenMessageIds(opts.runsDir).has(parsed.messageId)) return { ok: false, kind: 'status', reason: 'status-duplicate' };
      mkdirSync(dirname(claim), { recursive: true });
      try { writeFileSync(claim, '', { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, kind: 'status', reason: 'status-duplicate' };
        throw error;
      }
      const body = await emailFleetStatus(opts.runsDir, opts.now ?? (() => new Date()), opts.statusReaders);
      mkdirSync(opts.outboxDir, { recursive: true });
      const headers = [`To: ${parsed.from}`, 'Subject: Re: Phantom fleet status',
        `In-Reply-To: <${parsed.messageId}>`, `References: <${parsed.messageId}>`,
        'Content-Type: text/plain; charset=utf-8'];
      writeFileSync(join(opts.outboxDir, `status-${createHash('sha256').update(parsed.messageId).digest('hex')}.reply.eml`),
        `${headers.join('\r\n')}\r\n\r\n${body}\r\n`, { flag: 'wx', mode: 0o600 });
      return { ok: false, kind: 'status', reason: 'status-queued' };
    }
  } catch { return { ok: false, reason: 'write-failed' }; }
  // Same normalization the receiver applies, so the preview matches the entry.
  const normalized = message.body.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  const preview = normalized.slice(0, 60);
  const stem = parsed.messageId
    ? sanitizeFileStem(parsed.messageId)
    : `no-id-${createHash('sha256').update(normalized).digest('hex').slice(0, 24)}`;
  const reply = async (ack: ChannelAck): Promise<void> => {
    if (!opts.outboxDir) return;
    // A "Phantom status" ask earns the five-line digest on first acceptance;
    // a duplicate keeps the generic receipt so a replay never re-sends status.
    const text = ownerStatusAsk && ack.status !== 'duplicate'
      ? await ownerStatusAckText(opts)
      : `${formatChannelAck(ack)}\nInbox: ${preview}`;
    try { writeReplyEml(opts.outboxDir, parsed, text, stem); } catch { /* best-effort transport */ }
  };
  try {
    // The seen journal dedupes whole files across passes — including deliveries
    // after the body-hash window has expired or with a fresh receiver.
    if (parsed.messageId && readSeenMessageIds(opts.runsDir).has(parsed.messageId)) {
      const dedupeKey = createHash('sha256').update(JSON.stringify(['email-message-id', parsed.messageId])).digest('hex');
      const at = (opts.now ?? (() => new Date()))();
      const envelope: ChannelEnvelope = {
        channel: 'email', verifiedSenderId: message.verifiedSenderId,
        receivedAt: at.toISOString(), body: normalized, dedupeKey,
      };
      const ack: ChannelAck = { channel: 'email', dedupeKey, status: 'duplicate' };
      await reply(ack);
      return { ok: true, envelope, ack };
    }
    const receive = createChannelReceiver({
      allowedSenderIds: new Set([message.verifiedSenderId]),
      runsDir: opts.runsDir,
      now: opts.now,
      busRoot: opts.busRoot,
      acknowledge: reply,
    });
    const result = await receive({ ...message, canonicalSenderId: OPERATOR_SENDER_ID,
      ...(parsed.messageId && SAFE_MESSAGE_ID.test(parsed.messageId) ? { threadId: parsed.messageId } : {}) });
    if (result.ok && parsed.messageId) {
      recordSeenMessageId(opts.runsDir, parsed.messageId);
    }
    return result;
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
}

/**
 * One pass over `*.eml` in inboxDir, in name order. Each handled file is
 * renamed into processedDir (never deleted; a colliding name gains a suffix)
 * and one bad file never throws or stops the pass. A drop folder that is
 * other-writable (inbox, processed or outbox) refuses the whole pass: the From
 * header is the only identity evidence, and such a folder lets any local user
 * plant a file with an allowlisted From.
 */
export async function runEmailDropOnce(opts: EmailDropRunOptions): Promise<EmailDropCounts> {
  const counts: EmailDropCounts = { accepted: 0, duplicate: 0, refused: 0, failed: 0 };
  for (const [kind, path] of [['inbox', opts.inboxDir], ['processed', opts.processedDir], ['outbox', opts.outboxDir]] as const) {
    if (path && isOtherWritable(path)) return { ...counts, unsafeFolder: kind };
  }
  let names: string[];
  try {
    mkdirSync(opts.processedDir, { recursive: true });
    names = readdirSync(opts.inboxDir)
      .filter((name) => name.toLowerCase().endsWith('.eml'))
      .sort();
  } catch {
    return counts; // a missing/unreadable inbox dir is an empty pass, not a crash
  }
  const move = (name: string): boolean => {
    const source = join(opts.inboxDir, name);
    try {
      let target = join(opts.processedDir, name);
      for (let suffix = 1; existsSync(target); suffix++) {
        target = join(opts.processedDir, `${name}.${suffix}`);
      }
      try {
        renameSync(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        copyFileSync(source, target); // cross-device drop folders still move
        rmSync(source);
      }
      return true;
    } catch {
      return false;
    }
  };
  for (const name of names) {
    let result: EmailDropResult = { ok: false, reason: 'invalid' };
    try {
      const raw = readDropMessage(join(opts.inboxDir, name));
      result = await recordEmailToInbox(raw, opts);
    } catch {
      counts.failed += 1;
      continue; // Leave unsafe or unreadable entries in place; never copy their targets.
    }
    if (!move(name)) {
      counts.failed += 1;
      continue;
    }
    if (result.ok) counts[result.ack.status === 'accepted' ? 'accepted' : 'duplicate'] += 1;
    else if (result.reason === 'status-queued' || result.reason === 'status-duplicate') {
      counts.status ??= { queued: 0, duplicate: 0 };
      if (result.reason === 'status-queued') { counts.accepted += 1; counts.status.queued += 1; }
      else { counts.duplicate += 1; counts.status.duplicate += 1; }
    }
    else if (result.reason === 'sender-not-allowed') counts.refused += 1;
    else counts.failed += 1;
  }
  return counts;
}
