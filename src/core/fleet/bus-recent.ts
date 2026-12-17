/**
 * `phm bus recent`: who messaged whom lately, as one small typed list.
 *
 * Not a second read: `phm agents messages` (agents-messages.ts) already
 * projects the durable bus inbox into scrubbed one-line summaries, with the
 * same filter vocabulary `phm messages` parses. This keeps its rows, names the
 * agents by their routing labels (what an agent knows), and cuts each summary
 * to 100 characters. No message body leaves this read.
 */
import { readAgentsMessages, type AgentsMessages, type AgentsMessagesFlags } from './agents-messages.js';
import type { BusInboxOptions } from './bus-inbox.js';
import type { AgentMessageKind } from './agent-messages.js';

export const BUS_RECENT_SCHEMA = 'bus.recent.v1';
const BUS_RECENT_DEFAULT_SINCE = '5m';
const BUS_RECENT_SUMMARY_MAX = 100;

/** Key order is the JSON contract. */
export interface BusRecentMessage { at: string; from: string; to: string; kind: AgentMessageKind; summary: string }
export interface BusRecent {
  schema: typeof BUS_RECENT_SCHEMA;
  as_of: string;
  /** Newest first. Null when the bus could not be read (unknown, not zero). */
  messages: BusRecentMessage[] | null;
  /** Messages the filters kept before the page bound; null when the bus could not be read (unknown, not zero). */
  matched: number | null;
  /** Matched messages beyond the shown page; null when `matched` is null. */
  omitted: number | null;
  /** Damaged bus rows skipped while reading. */
  skipped: number;
}

const short = (text: string): string => text.length <= BUS_RECENT_SUMMARY_MAX ? text : `${text.slice(0, BUS_RECENT_SUMMARY_MAX - 1).trimEnd()}…`;

/** Pure: the agents-messages read in, the typed list out — matched, omitted
 * and skipped pass through so the digest never hides the true filtered total,
 * the rows beyond the page or damaged rows the shared pipeline already counted. */
export function buildBusRecent(asOf: string, agents: AgentsMessages): BusRecent {
  return { schema: BUS_RECENT_SCHEMA, as_of: asOf,
    messages: agents.messages && agents.messages.map(m => ({ at: m.at, from: m.fromName, to: m.toName, kind: m.kind, summary: short(m.summary) })),
    matched: agents.matched, omitted: agents.omitted, skipped: agents.skipped };
}

/** `since`/`before` take 10m, 2h, 1d, epoch ms or ISO (`before` exclusive); `limit` takes 1..1024 and defaults to the whole bounded window — the same page bound every read of this timeline carries; every other filter is the `phm messages` vocabulary `phm agents messages` forwards. exit-code hint: ok false is a bad flag. */
export function readBusRecent(input: AgentsMessagesFlags = {}, options: BusInboxOptions = {}): { ok: true; result: BusRecent } | { ok: false; error: string } {
  const read = readAgentsMessages({ ...input, since: input.since ?? BUS_RECENT_DEFAULT_SINCE, limit: input.limit ?? '1024' }, options);
  return read.ok ? { ok: true, result: buildBusRecent(read.result.generatedAt, read.result) } : read;
}

export function formatBusRecentText(result: BusRecent): string {
  if (!result.messages || result.matched === null) return 'Agent messages: unknown (the agent bus could not be read).';
  if (!result.messages.length) return 'No messages yet.';
  const tail = result.skipped > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : [];
  return [`${result.messages.length} of ${result.matched} messages, newest first.`,
    ...result.messages.map(m => `${m.at.slice(11, 19)}Z ${m.kind.padEnd(7)} ${m.from} -> ${m.to}: ${m.summary}`),
    ...tail].join('\n');
}
