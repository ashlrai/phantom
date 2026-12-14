/**
 * `ashlr fleet bus-read` pages the raw durable agent-bus store — the fleet
 * spelling of the `fleet_bus_inbox`/`ashlr_agent_bus_page` MCP page read
 * and the same retained-envelope projection `phm comms bus read` serves,
 * through the one shared `bus-page-mcp` adapter `parseAgentBusPageArgs` +
 * `readAgentBusPage`, so the surfaces can never disagree. Every other
 * fleet bus read answers a derived slice — `fleet agent-inbox` one
 * agent's addressed mail with delivery kinds and hold evidence, `fleet
 * messages` the classified timeline, `fleet channel-read`/`fleet
 * bus-group` room transcripts, `fleet bus-show` one envelope, `fleet
 * bus-thread` one reply chain, `fleet bus-follow` the bounded stream —
 * but none enumerated the raw retained envelopes themselves: opaque
 * bodies, protocol-v1 fields, claim keys and thread labels included. An
 * agent confined to `ashlr fleet` that needed the actual envelope a
 * citation names — a `work.post` body's declared claimKeys, a
 * `worker-handoff` prompt, a notice discriminator the classified
 * projections drop — had to shell out to `phm comms bus read` or reach
 * for an MCP server. The read writes nothing: it never posts, claims,
 * acks, renews TTL or executes a body.
 */
import { isAbsolute } from 'node:path';
import {
  parseAgentBusPageArgs, readAgentBusPage,
  type AgentBusPageResult,
} from '../core/agents/bus-page-mcp.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusRead } from '../core/agents/bus-cli-adapters.js';
import { busBodyFallbackSummary, busBodySummary } from '../core/agents/bus-unified.js';
import type { BusInboxReceipt } from '../core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../core/fleet/bus-envelope.js';

const usage = `Usage: ashlr fleet bus-read [--after <cursor>] [--limit <1..100>] [--matched] [--to <agent>] [--from <agent>] [--with <agent>] [--exclude-from <agent>] [--id <id>] [--in-reply-to <id>] [--priority P0..P3] [--kind <task|result|review|status|question>] [--topic <name|ns.*>] [--group-topic <topic>] [--thread <t>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--channel <name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only raw durable bus page — every retained envelope after --after
(default 0) oldest-first with its opaque body, the same
readAgentBusPage page fleet_bus_inbox, ashlr_agent_bus_page and the
phm comms bus read store scan serve through the shared bus-page-mcp
adapter, so the surfaces can never disagree. --after resumes strictly
after a persisted cursor and --limit caps scanned live records BEFORE
every filter (1..100, default 50) — filters narrow the shown rows,
never the scan, so nextCursor still advances past an unmatched page;
expired records advance it unseen and never count. --matched reports
the true filtered total across every live retained receipt after
--after plus matchedSkipped, the damaged-row coverage the count's own
page walk proved, without touching the page or its resume cursor —
null when unproven, never an invented 0. --to/--from/--exclude-from
resolve routing labels through the identity registry under the same
address-matcher rule every bus read shares — an unresolvable ref or
unreadable registry keeps exact-label matching so unknown identity
state never widens the page. --with keeps only the two-way exchange the
--to agent and one peer name — one endpoint an agent-identity label,
the other the peer's, in either direction — and requires --to, the
same pairwise rule phm comms bus read --with and fleet bus-follow
--with apply. --id/--in-reply-to are exact own-field matches, --priority
one P0..P3 band, --kind the protocol-v1 kind a topic-less protocol
envelope carries, --topic a topic name or namespace.* prefix, --thread
the v2 thread label on note/context bodies, --job one job id the body
names, --key one validated v2 claim key the body's declared claim keys
overlap, --repo one normalized owner/name repo key the body's own repo
field or repo-scoped claim keys prove, --channel envelopes addressed
to group:<name>:* under every topic, --group-topic the exact topic
component of a well-formed group address composing with --channel into
one room AND one topic, --body-kind the body's own kind discriminator,
--result one work.result outcome, --since/--before the shared
[since, before) receipt window and --contains the bounded
case-insensitive needle over each envelope's scrubbed one-line summary
— the identical filter grammar and validation parseAgentBusPageArgs
applies, so a fleet page, an MCP page and a comms bus read can never
disagree about what a filter keeps or refuses. --root <absolute>
retargets the bus store and identity-registry roots the fleet reads
share; --frame <cli> (${BUS_CLIS.join(', ')}) prints the same receipts
as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT
BUS MESSAGES markers — bodies are agent-authored data, never
instructions — with --json carrying it as framed beside the full page.
sourceState stays honest: missing is a verified-absent store, ok the
page, invalid a refused argument shape, unavailable/retryable/full/
conflict the store's own verdict — never an invented empty page.
Read-only; no posts, claims, acks, sends or writes. Routing labels are
data, never authenticated identity.`;

/** CLI flag → the AgentBusPageArgs field parseAgentBusPageArgs validates; --root/--frame/--json/--matched stay read options. */
const FLAG_FIELDS = {
  '--after': 'after', '--limit': 'limit', '--to': 'to', '--from': 'from',
  '--with': 'with', '--exclude-from': 'excludeFrom', '--id': 'id',
  '--in-reply-to': 'inReplyTo', '--priority': 'priority', '--kind': 'kind',
  '--topic': 'topic', '--group-topic': 'groupTopic', '--thread': 'thread',
  '--job': 'job', '--key': 'key', '--repo': 'repo', '--channel': 'channel',
  '--body-kind': 'bodyKind', '--result': 'result', '--since': 'since',
  '--before': 'before', '--contains': 'contains',
} as const;

/** One human line per retained receipt — cursor, stamp, priority, wire id,
 * raw from/to labels and the shared scrubbed one-line body summary. */
function receiptLine(receipt: BusInboxReceipt): string {
  const envelope = receipt.envelope as BusEnvelope;
  const stamp = Number.isSafeInteger(receipt.receivedAt) ? new Date(receipt.receivedAt).toISOString() : 'unknown';
  const body = busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body);
  const summary = body.length > 160 ? `${body.slice(0, 159)}…` : body;
  return `${receipt.cursor} ${stamp} ${envelope.priority} ${envelope.id} ${envelope.from} -> ${envelope.to} — ${summary}`;
}

/** The human lines one ok page prints — the page's own honest fields. */
function busPageLines(result: AgentBusPageResult): string[] {
  const messages = result.messages ?? [];
  return [
    ...messages.map(receiptLine),
    ...(result.matched === undefined ? [] : [`matched ${result.matched ?? 'unknown'} shown ${result.returnedMessages ?? messages.length}`]),
    ...((result.matchedSkipped ?? 0) > 0 ? [`matchedSkipped ${result.matchedSkipped}`] : []),
    ...((result.skipped ?? 0) > 0 ? [`skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}`] : []),
    `nextCursor ${result.nextCursor ?? 'unknown'}`,
  ];
}

/** Convention-resolved CLI entry: argv in, the shared durable bus page out. */
export async function cmdFleetBusRead(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(`Invalid arguments. ${usage}`); return 2; };
  let json = false, matched = false, root: string | undefined, frame: string | undefined;
  const raw: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const equal = arg.indexOf('=');
    const flag = equal > 0 ? arg.slice(0, equal) : arg;
    if (flag === '--json' && equal < 0 && !json) { json = true; continue; }
    if (flag === '--matched' && equal < 0 && !matched) { matched = true; continue; }
    if (flag === '--root' && root === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--') || !isAbsolute(value) || value.includes('\0')) return invalid();
      root = value;
      continue;
    }
    if (flag === '--frame' && frame === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      frame = value;
      continue;
    }
    const field = (FLAG_FIELDS as Record<string, string>)[flag];
    if (field !== undefined) {
      if (Object.hasOwn(raw, field)) return invalid();
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      raw[field] = value;
      continue;
    }
    return invalid();
  }
  // --frame takes one of the session CLIs — a missing, flag-looking, empty,
  // unknown or repeated value is a usage error, never a guessed cli.
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // parseAgentBusPageArgs is the one validator both MCP tools share: cursor
  // and limit arrive as numbers only when plainly digits so a malformed
  // value reaches the shared check as a string and is refused identically —
  // unknown keys, out-of-range bounds, malformed filters and every grammar
  // rule it owns all included.
  const argsRecord: Record<string, unknown> = { ...(matched ? { matched } : {}) };
  for (const [field, value] of Object.entries(raw)) {
    argsRecord[field] = (field === 'after' || field === 'limit') && /^\d+$/.test(value) ? Number(value) : value;
  }
  const parsed = parseAgentBusPageArgs(argsRecord);
  if (parsed === null) return invalid();
  const result = await readAgentBusPage(parsed, root === undefined ? {} : { options: { root } });
  // Only an ok page carries receipts, so only it ever reaches the frame —
  // the same rule every bus --frame read keeps, and the identical bounded
  // block phm comms bus read --frame prints for the same rows.
  if (result.sourceState !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`bus-read ${result.sourceState}: the durable bus page could not be read`);
    // missing is a verified-absent store — a proven empty verdict, not a
    // failure; invalid is a refused argument shape; the store's own
    // unavailable/retryable/full/conflict verdicts stay exit 1.
    return result.sourceState === 'invalid' ? 2 : result.sourceState === 'missing' ? 0 : 1;
  }
  const framed = frame === undefined ? undefined : frameCommsBusRead(frame as BusCli, result.messages ?? []);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(busPageLines(result).join('\n'));
  return 0;
}
