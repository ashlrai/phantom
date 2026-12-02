/**
 * routes/verse/leader-thread/thread-merge-model.ts — the Leaders dock pane's
 * ONE conversation: the leaders' thread posts interleaved in time with the
 * entries of MASON-INBOX.md, whatever channel they arrived on, and the
 * leader's own MASON-OUTBOX.md answers, so an answer sits under the words it
 * answered. Pure; the tests feed the shapes.
 */
import { isPairingInviteEcho } from './pairing-echo.js';
import { isFlagOnlyText, isStatusAskText } from './thread-noise-model.js';
import { classifyOutboxText, type OutboxKind } from '../../../../core/fleet/outbox-kind.js';
import type { FleetRunsV1 } from '../../../../core/verse/fleet-runs-types.js';
import { annotateAck } from '../fleet-inbox/inbox-ack-model.js';
import { parseInboxAt, sourceChip } from '../fleet/interject-ack-model.js';
import { CHANNEL_LABEL, displayThreadText } from '../leader/thread-model.js';
import { LEADER_THREAD_CHANNELS, type LeaderThreadChannel, type LeaderThreadMessage } from '../leader/thread-types.js';

/** What the merge needs of a thread post; the wire message covers it. */
export type ThreadPostShape = Pick<LeaderThreadMessage, 'id' | 'at' | 'from' | 'channel' | 'kind' | 'text'>;

export interface MergedLine {
  /** Epoch ms, or NaN when the timestamp could not be read. */
  at: number;
  who: 'mason' | 'leader';
  kind?: OutboxKind;
  quiet?: 'status-ask';
  /** The post's channel, or the inbox entry's declared source. */
  source: string;
  text: string;
  id: string;
  ack: { state: 'seen' | 'waiting'; text: string } | null;
}

export interface MergedThread {
  /** Dated lines, oldest first; an inbox entry wins a tie with a thread post. */
  lines: MergedLine[];
  /** Entries whose timestamps could not be read (`at` is NaN); the pane renders them after `lines`. */
  undated: MergedLine[];
  hiddenNoise: number;
}

/** MASON-INBOX.md writes "YYYY-MM-DD HH:MM" ET wall times (parseInboxAt); anything else, e.g. ISO, falls back to Date.parse. */
function inboxMs(at: string, nowMs: number): number {
  return parseInboxAt(at, nowMs) ?? Date.parse(at);
}

export function mergeThread(thread: readonly ThreadPostShape[], inbox: FleetRunsV1['inbox'], nowMs: number, runs?: unknown, outbox: readonly { at: string; text: string }[] = [], laneLines: readonly MergedLine[] = []): MergedThread {
  // An interjection relayed into the thread lands there verbatim; the inbox
  // copy is dropped so the message shows once, still attributed to Mason.
  const relayed = new Set(thread.filter(m => m.from === 'mason').map(m => m.text.trim()));
  const annotated = annotateAck(inbox.map(entry => ({ ...entry, priority: '—' })), runs, nowMs);
  const ackFor = (index: number): MergedLine['ack'] => {
    const entry = annotated[index];
    return entry && entry.ack !== 'unknown' ? { state: entry.ack, text: entry.ackLabel } : null;
  };
  // All inbox entries sort before all thread posts at a shared timestamp —
  // Mason's words, then the answer to them.
  const dated: { line: MergedLine; order: number }[] = [];
  const undated: MergedLine[] = [];
  let order = 0;
  let hiddenNoise = 0;
  const push = (line: MergedLine) => {
    if (Number.isFinite(line.at)) dated.push({ line, order: order++ });
    else undated.push(line);
  };
  inbox.forEach((entry, index) => {
    if (isFlagOnlyText(entry.text)) { hiddenNoise++; return; }
    if (relayed.has(entry.text.trim())) return;
    if (isPairingInviteEcho(entry.text, entry.source)) return;
    push({ at: inboxMs(entry.at, nowMs), who: 'mason', source: entry.source, text: entry.text, id: `inbox-${index}`, quiet: isStatusAskText(entry.text) ? 'status-ask' : undefined, ack: entry.source === 'system' ? null : ackFor(index) });
  });
  // The leader's file answers read like its posts: same clock parsing, and on
  // a shared timestamp they still land after Mason's own words.
  outbox.forEach((entry, index) => {
    push({ at: inboxMs(entry.at, nowMs), who: 'leader', source: 'outbox', text: entry.text, id: `outbox-${index}`, ack: null, kind: classifyOutboxText(entry.text) });
  });
  // A file answer and its thread copy show once. The server's `leader-file-*`
  // projection reads the same journals, so its text alone matches; a posted
  // copy also needs the same UTC day (a "22:55 ET" wall time is the next UTC
  // day, so the outbox time is compared as an instant, not a string prefix).
  const outboxTexts = new Set(outbox.map(entry => entry.text.trim()));
  const fileTexts = new Set(outbox.map(entry => {
    const ms = inboxMs(entry.at, nowMs);
    return `${Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : entry.at.slice(0, 10)}:${entry.text.trim()}`;
  }));
  for (const message of thread) {
    if (message.from === 'leader' && (message.id.startsWith('leader-file-')
      ? outboxTexts.has(message.text.trim())
      : fileTexts.has(`${message.at.slice(0, 10)}:${message.text.trim()}`))) continue;
    // Only attribute a relayed entry when its text identifies exactly one inbox row.
    const matches = message.from === 'mason' && message.channel !== 'system'
      ? inbox.flatMap((entry, index) => entry.text.trim() === message.text.trim() ? [index] : []) : [];
    push({ at: Date.parse(message.at), who: message.from, source: message.id.startsWith('leader-file-') ? 'outbox' : message.channel, text: displayThreadText(message), id: message.id,
      ack: matches.length === 1 ? ackFor(matches[0]!) : null });
  }
  // Lane held/resumed system lines land last on an exact tie.
  for (const line of laneLines) push(line);
  dated.sort((a, b) => a.line.at - b.line.at || a.order - b.order);
  return { lines: dated.map(d => d.line), undated, hiddenNoise };
}

/** The thread channel this source names, or null for a free-form inbox source. */
export function lineChannel(source: string): LeaderThreadChannel | null {
  const lower = source.trim().toLowerCase();
  return (LEADER_THREAD_CHANNELS as readonly string[]).includes(lower) ? (lower as LeaderThreadChannel) : null;
}

/** What the source chip says: the channel's own label when there is one, else the inbox's normalised source. */
export function lineSourceLabel(source: string): string {
  if (source === 'outbox') return 'Leader outbox';
  const channel = lineChannel(source);
  return channel ? CHANNEL_LABEL[channel] : sourceChip(source);
}

/** The inbox array inside a /api/verse/fleet/runs read — [] when the read has none. */
export function fleetInbox(data: unknown): FleetRunsV1['inbox'] {
  const rows = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as FleetRunsV1).inbox : undefined;
  return Array.isArray(rows) && rows.every(row => row && typeof row.at === 'string' && typeof row.source === 'string' && typeof row.text === 'string') ? rows : [];
}

/** The outbox array inside the same read — [] when the build served none. */
export function fleetOutbox(data: unknown): NonNullable<FleetRunsV1['outbox']> {
  const rows = data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as FleetRunsV1).outbox : undefined;
  return Array.isArray(rows) && rows.every(row => row && typeof row.at === 'string' && typeof row.text === 'string') ? rows : [];
}
