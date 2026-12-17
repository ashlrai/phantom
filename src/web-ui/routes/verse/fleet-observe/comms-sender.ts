export interface CommsSender { from: string | null; mine: boolean; priority: number | null }

// Matches the text built in fleet-events/bus-feed-items.ts: "<from> -> <to> [P<n>] <body>".
// Anchored at the start so a sender, "mason" or "[P0]" inside the body never counts.
const HEAD = /^(\S+) -> (\S+)(?: \[P(\d{1,3})\])?(?: |$)/;
const MAX_SCAN = 512;

export function matchCommsHeader(text: string): RegExpExecArray | null {
  return typeof text === 'string' ? HEAD.exec(text.slice(0, MAX_SCAN)) : null;
}

/** Sender and priority of a bus comms row, read only from its header. Never throws. */
export function commsSender(text: string): CommsSender {
  const m = matchCommsHeader(text);
  if (!m) return { from: null, mine: false, priority: null };
  return { from: m[1]!, mine: m[1]!.toLowerCase() === 'mason', priority: m[3] === undefined ? null : Number(m[3]) };
}
