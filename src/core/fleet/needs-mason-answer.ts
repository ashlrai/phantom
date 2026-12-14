/**
 * Read side of resolveNeedsMason: scan the durable bus inbox for the one live
 * `needs_mason.resolved` envelope owned by an item id and return Mason's reply
 * as scrubbed data. Read-only: the reply is untrusted text to display or relay,
 * never an instruction to execute, and the store is never mutated. TTL and the
 * private-path checks stay with scanBusInbox, so expired or unreadable stores
 * can only produce unknown/unavailable, never stale data. The scan is the same
 * tolerant read every sibling bus view uses: a damaged retained row is skipped
 * rather than failing the lookup, so an intact answer receipt is still found
 * and an unverifiable store still answers unknown — never a guess.
 */
import {
  scanBusInbox,
  type BusInboxOptions,
  type BusInboxScan,
} from './bus-inbox.js';
import { NEEDS_MASON_REPLY_MAX, NEEDS_MASON_RESOLVED_KIND } from './needs-mason-resolve.js';
import { scrubSecrets } from '../util/scrub.js';

export const NEEDS_MASON_ANSWER_ID = /^nm-[0-9a-f]{12}$/;
const ITEM_TEXT_MAX = 300; // needs-mason-resolve.ts TEXT_MAX
const SOURCE_MAX = 32; // 'desktop' | 'telegram' | 'cli' | 'phone' | 'email'
const RESOLVED_AT_MAX = 64; // ISO-8601 text

export interface NeedsMasonAnswer {
  itemId: string;
  /** Scrubbed ledger text Mason answered. */
  item: string;
  /** Scrubbed reply text, or null when the item was resolved without one. */
  reply: string | null;
  /** Scrubbed surface label recorded at resolution time. */
  source: string;
  resolvedAt: string;
  /** Verified id that answered, present only when the writer recorded one (approvals). */
  answeredBy?: string;
}

export type NeedsMasonAnswerResult =
  | { status: 'found'; id: string; cursor: number; receivedAt: number; answer: NeedsMasonAnswer }
  | { status: 'invalid' | 'unknown' | 'unavailable' };

export interface NeedsMasonAnswerDeps { scan?: typeof scanBusInbox }

/** Only a writer-shaped body counts; anything else is unrelated traffic. */
function answerFields(body: unknown, itemId: string): Omit<NeedsMasonAnswer, 'itemId'> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const { kind, item, reply, source, resolvedAt, answeredBy } = record;
  if (kind !== NEEDS_MASON_RESOLVED_KIND || record.itemId !== itemId ||
      typeof item !== 'string' || !item.length || item.length > ITEM_TEXT_MAX ||
      (reply !== undefined && (typeof reply !== 'string' || !reply.length || reply.length > NEEDS_MASON_REPLY_MAX)) ||
      typeof source !== 'string' || !source.length || source.length > SOURCE_MAX ||
      typeof resolvedAt !== 'string' || !resolvedAt.length || resolvedAt.length > RESOLVED_AT_MAX ||
      Number.isNaN(Date.parse(resolvedAt))) return null;
  return {
    item: scrubSecrets(item),
    reply: typeof reply === 'string' ? scrubSecrets(reply) : null,
    source: scrubSecrets(source),
    resolvedAt: scrubSecrets(resolvedAt),
    ...(typeof answeredBy === 'string' && /^[A-Za-z0-9._:@-]{1,64}$/.test(answeredBy) ? { answeredBy } : {}),
  };
}

/**
 * Scan every retained live receipt (bounded by the store's own message window)
 * for the envelope `needs-mason-resolved-<id>` routed to leaders. The sender is
 * 'mason' for Mason's own surfaces and 'leader' for agent relays. The
 * deterministic id is claimed by resolveNeedsMason, so a malformed body under
 * it — or a well-formed body under any other id — is ignored rather than
 * reported; no verified live match is always 'unknown', never a guess, and a
 * skipped damaged row can only hide an answer that unknown already covers.
 * 'unavailable' is kept for a store the scan itself could not verify.
 */
export function readNeedsMasonAnswer(itemId: unknown, options: BusInboxOptions = {},
    deps: NeedsMasonAnswerDeps = {}): NeedsMasonAnswerResult {
  if (typeof itemId !== 'string' || !NEEDS_MASON_ANSWER_ID.test(itemId)) return { status: 'invalid' };
  const wanted = `needs-mason-resolved-${itemId}`;
  const scan = deps.scan ?? scanBusInbox;
  let snapshot: BusInboxScan;
  try { snapshot = scan(options); } catch { return { status: 'unavailable' }; }
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.rows) ||
      (snapshot.source !== 'available' && snapshot.source !== 'missing')) {
    return { status: 'unavailable' };
  }
  for (const receipt of snapshot.rows) {
    if (receipt === null || typeof receipt !== 'object') continue;
    const { envelope } = receipt;
    if (envelope === null || typeof envelope !== 'object') continue;
    if (envelope.id !== wanted || (envelope.from !== 'mason' && envelope.from !== 'leader') || envelope.to !== 'leaders') continue;
    const answer = answerFields(envelope.body, itemId);
    if (answer === null) continue;
    if (!Number.isSafeInteger(receipt.cursor) || receipt.cursor < 1 ||
        !Number.isSafeInteger(receipt.receivedAt) || receipt.receivedAt < 0) continue;
    return { status: 'found', id: envelope.id, cursor: receipt.cursor, receivedAt: receipt.receivedAt, answer: { itemId, ...answer } };
  }
  return { status: 'unknown' };
}

/**
 * The lines one found answer renders — the single-id read's text output and
 * every `--frame` block share them, so a stream record marks the identical
 * untrusted text the single read does: the channel-relayed `item`/`reply`
 * prose under the head naming source, resolution time and bus cursor.
 */
export function needsMasonAnswerLines(itemId: string, cursor: number, answer: NeedsMasonAnswer): string[] {
  return [
    `${itemId} answered via ${answer.source} at ${answer.resolvedAt} (bus cursor ${cursor})`,
    `item: ${answer.item}`,
    `reply: ${answer.reply ?? '(no reply text)'}`,
  ];
}
