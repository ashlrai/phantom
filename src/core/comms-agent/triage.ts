/**
 * Inbox triage for the Comms role. Classification is label and identity
 * based. Bulk and bot mail is archived. Nothing is deleted.
 */
import { scrubSecrets } from '../util/scrub.js';
import { isCommsTransport, type CommsTransport } from './policy.js';

export const MAIL_CLASSES = ['owner', 'person', 'bulk', 'bot', 'unknown'] as const;
export type MailClass = (typeof MAIL_CLASSES)[number];

export interface InboxMessage {
  id: string;
  transport: CommsTransport;
  from: string;
  subject: string;
  body: string;
  labels?: readonly string[];
  /** The feeder's optional arrival-time claim — an ISO-8601 or otherwise
   * date-parseable stamp when one was dropped with the message. It is
   * untrusted metadata like `from`: a value that does not parse as a date
   * is no timestamp at all, so time-window reads treat it as unknown and
   * the stored row keeps whatever the feeder wrote either way. */
  receivedAt?: string;
}

export interface ReplyDraft {
  messageId: string;
  transport: CommsTransport;
  recipient: string;
  subject: string;
  body: string;
}

export interface TriageSummary {
  id: string;
  class: MailClass;
  summary: string;
}

export interface TriageResult {
  kept: InboxMessage[];
  archived: InboxMessage[];
  drafts: ReplyDraft[];
  summaries: TriageSummary[];
  /** Always zero. Archive keeps the message; this role has no delete path. */
  deleted: 0;
}

const BULK = new Set(['bulk', 'newsletter', 'list-unsubscribe']);
const BOT = new Set(['bot', 'automated']);

export function classifyMessage(message: InboxMessage, ownerIds: readonly string[]): MailClass {
  const labels = (message.labels ?? []).map(label => label.toLowerCase());
  if (labels.some(label => BULK.has(label))) return 'bulk';
  if (labels.some(label => BOT.has(label))) return 'bot';
  // The sender and each configured owner id canonicalize the same way —
  // trimmed — so an owner id carrying stray whitespace still classifies its
  // sender as owner rather than silently dropping to person. Exact match,
  // never case-folded: a different-case id is a different label on the
  // transports that keep case, so unknown identity state never widens the
  // owner class.
  const from = message.from.trim();
  if (from !== '' && ownerIds.some(owner => owner.trim() === from)) return 'owner';
  if (from !== '') return 'person';
  return 'unknown';
}

export function summarizeMessage(message: InboxMessage, mailClass: MailClass): string {
  const text = `${mailClass}: ${message.subject}`.replace(/\s+/g, ' ').trim().slice(0, 160);
  return scrubSecrets(text) === text ? text : `${mailClass}: [redacted]`;
}

/**
 * The deliverable reply stub names the subject being answered — scrubbed
 * like every summary — and never the internal mail class. That label is
 * triage metadata for the owner-facing `summaries` record; it must not
 * reach a recipient through `draft.body`, which becomes the sent text.
 */
function replyStub(message: InboxMessage): string {
  const subject = message.subject.replace(/\s+/g, ' ').trim().slice(0, 160);
  if (subject === '') return 'Draft reply.';
  return `Draft reply.\n\n${scrubSecrets(subject) === subject ? subject : '[redacted]'}`;
}

export function triageInbox(messages: readonly InboxMessage[], ownerIds: readonly string[]): TriageResult {
  const kept: InboxMessage[] = [];
  const archived: InboxMessage[] = [];
  const drafts: ReplyDraft[] = [];
  const summaries: TriageSummary[] = [];
  for (const message of messages) {
    const mailClass = classifyMessage(message, ownerIds);
    const summary = summarizeMessage(message, mailClass);
    summaries.push({ id: message.id, class: mailClass, summary });
    switch (mailClass) {
      case 'bulk':
      case 'bot':
        archived.push(message);
        break;
      case 'person':
      case 'owner':
        kept.push(message);
        drafts.push({
          messageId: message.id,
          transport: message.transport,
          recipient: message.from.trim(),
          subject: `Re: ${message.subject}`.replace(/\s+/g, ' ').trim().slice(0, 300),
          body: replyStub(message),
        });
        break;
      case 'unknown':
        kept.push(message);
        break;
      default: {
        const unexpected: never = mailClass;
        throw new Error(`Unhandled mail class ${String(unexpected)}`);
      }
    }
  }
  return { kept, archived, drafts, summaries, deleted: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

export interface ParsedInbox {
  messages: InboxMessage[];
  /** Original rows, including fields triage does not use; `id` and `from`
   * carry the same canonical trimmed form `messages` reports, so a stored
   * row and its message can never disagree about identity — the sender
   * label every classification and `--from` read consults. */
  rows: Record<string, unknown>[];
}

/** Strict inbox document. A bad document is refused so a run cannot rewrite it. */
export function parseInboxDocument(value: unknown): ParsedInbox | null {
  if (!isRecord(value) || !Array.isArray(value.messages)) return null;
  const messages: InboxMessage[] = [];
  const rows: Record<string, unknown>[] = [];
  for (const row of value.messages) {
    if (!isRecord(row) || !bounded(row.id, 128) || !row.id.trim()) return null;
    if (typeof row.transport !== 'string' || !isCommsTransport(row.transport)) return null;
    if (!bounded(row.from, 256) || !bounded(row.subject, 300) || typeof row.body !== 'string' || row.body.length > 64 * 1024) return null;
    let labels: string[] | undefined;
    if (row.labels !== undefined) {
      if (!Array.isArray(row.labels) || row.labels.length > 16 || row.labels.some(label => !bounded(label, 64))) return null;
      labels = row.labels;
    }
    // `receivedAt` is an optional read hint, not load-bearing mail data like
    // labels: a value that is not a bounded string degrades to absent —
    // unknown stays unknown — rather than refusing the whole document over
    // a stamp no triage decision consults. The stored row keeps the raw
    // field regardless, so nothing the feeder wrote is lost.
    const receivedAt = row.receivedAt !== undefined && bounded(row.receivedAt, 64) ? row.receivedAt : undefined;
    messages.push({
      id: row.id.trim(),
      transport: row.transport,
      // `from` canonicalizes like `id`: the sender label is the identity
      // every classification, draft recipient and `--from` read consults,
      // so a feeder's padding never reaches the stored row or a consumer
      // that forgot the defensive trim. An empty result stays empty —
      // unknown mail keeps its class either way.
      from: row.from.trim(),
      subject: row.subject,
      body: row.body,
      ...(labels ? { labels } : {}),
      ...(receivedAt !== undefined ? { receivedAt } : {}),
    });
    rows.push({ ...row, id: row.id.trim(), from: row.from.trim() });
  }
  return { messages, rows };
}
