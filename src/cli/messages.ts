/** `phm messages`: thin argv layer over core/fleet/agent-messages.ts. */
import type { BusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import type { BusInboxOptions } from '../core/fleet/bus-inbox.js';

export const MESSAGES_USAGE = `Usage: phm messages [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--agent <name|lane>] [--with <name|lane>] [--kind <ask|reply|handoff|status|blocker>] [--priority <P0|P1|P2|P3>] [--job <id>] [--thread <label>] [--channel <name>] [--topic <topic>] [--contains <text>] [--from <name|lane>] [--exclude-from <name|lane>] [--to <name|lane|label>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--limit <n>] [--frame <cli>] [--text]
Agent-to-agent messages on the local agent bus, newest first: id, ts, priority,
from, to, kind (ask, reply, handoff, status, blocker), a one-line scrubbed
summary, and the related job or PR when known. --before keeps only messages
received strictly before its cutoff on the same grammar --since takes — the
exclusive upper bound composing with --since into one [since, before) window
on the receipt time, the same rule every other bus read's --before applies,
so "what did agents say before time T" is one filtered read of the whole
fleet timeline; --agent with --with shows only
what those two said to each other; --kind keeps only one classified kind;
--priority keeps only one envelope band; --job keeps only the messages that
name one job — its job link, a live jobState citation or the job:<id>
conversation — so one job's whole bus traffic is a single filtered read;
--thread keeps only note/context bodies carrying that v2 thread label, the
same match agents bus inbox --thread and comms bus read --thread apply;
--channel keeps only the posts addressed to group:<name>:* — the room's
whole traffic under every topic, the same address prefix agents bus inbox
--channel and channel read match — so one room's classified traffic is a
single filtered read while agent mail and other rooms stay out; --topic
keeps only the posts addressed to a well-formed group:<room>:<topic>
address carrying that exact topic component — the same groupAddressTopicOf
match agents bus work feed --topic, work next --topic, inbox --topic,
channel read --topic and comms bus next --topic apply — so "every
release-topic post across every room" is one filtered read, composing with
--channel into one room AND one topic while an agent address, a bare
group:<room> or a malformed topic never matches;
--contains keeps only the messages whose scrubbed summary carries that text
(case-insensitive substring), the fleet-wide text search no other bus read
offers; --from keeps only the messages one sender wrote — a handle, alias
or agent: address of one registered identity matches every label of that
identity, an unresolvable ref keeps exact name/lane matching, deciding on
each row's from only so rows merely addressed to that agent stay out — the
same sender-inclusion rule comms bus read|watch --from, agents bus inbox
--from, agents bus channel read --from, agents bus wakes --from, fleet
bus-follow --from and fleet_agent_inbox's from apply, so "what did agent X
send" is one filtered read of the whole fleet timeline; --exclude-from drops
the messages one sender wrote — a handle, alias
or agent: address of one registered identity drops every label of that
identity, an unresolvable ref keeps exact name/lane matching — the same
sender-exclusion rule comms bus read|watch --exclude-from, fleet bus-follow
--exclude-from, fleet_bus_inbox's excludeFrom and agents bus inbox/channel
read's excludeFrom apply, deciding on each row's from only so rows merely
addressed to that agent still list; --to keeps only the messages addressed
to that routing label — a handle, agent: address, stable id or alias of one
registered identity matches every label of that identity, an unresolvable
ref keeps exact-label matching, deciding on each row's to only so mail sent
by that agent stays out — the same addressed-to rule comms bus read|watch
--to and fleet_bus_inbox's to apply, so "everything addressed to leaders" or
"everything addressed to agent X" is one filtered read of the whole fleet
timeline; --in-reply-to keeps only the envelopes
whose object body cites that envelope id through its own inReplyTo field —
the same own-property exact match comms bus read|watch --in-reply-to,
fleet bus-follow --in-reply-to and fleet_bus_inbox's inReplyTo apply, never
the replyTo alias or a substring — so "who answered envelope X" is one
filtered read of the whole fleet timeline, replies addressed to anyone;
--id keeps only the envelope whose own wire id is strictly equal to the
value — the same exact-envelope match comms bus read|watch --id, fleet
bus-follow --id and fleet_bus_inbox's id apply, never a substring — so
"where did envelope X go" is one filtered read of the whole fleet
timeline; --body-kind keeps only messages whose body carries that exact
kind discriminator — the same busBodyKind own-field exact match agents
bus inbox --body-kind, agents bus channel read --body-kind, agents bus
wakes --body-kind and agents conversations --body-kind apply, so "every
work.post on the bus" or "every wake hint" is one filtered read of the
whole fleet timeline; --result keeps only work.result receipts whose own
outcome strictly equals reserved, admitted, complete or failed — the same
outcome vocabulary the work feed's --result filter validates, so every
result receipt the fleet reported, including ones a job's newer status
has since superseded, is one filtered read of the whole fleet timeline;
--key keeps only the messages whose body declares a claim key overlapping
that v2 claim key — the same busBodyClaimKeyMatch/claimKeysOverlap verdict
comms bus read|watch --key, work statuses --key, claim list --key and the
work feed's --key joins apply: a work.post body's claimKeys entry or a
work.claim/work.release/work.result body's own claimKey, every other body
kind and a body declaring no key never matching — so "which of the fleet's
traffic touches this repo, path, queue or pull request" is one filtered
read of the whole fleet timeline; --repo keeps only the messages whose body
provably scopes to that one owner/name repo — a work.post body's own repo
slug equal case-insensitively, or any claim key the body declares
repo-scoped to it (a repo:, path: or pr: key; a queue: key names no repo
and never matches) — the same busBodyRepoMatch verdict and
busWorkFeedRepoKey normalization comms bus read|watch --repo, fleet
bus-follow --repo, fleet_bus_inbox's repo, agents bus inbox --repo, the
work feed's --repo and phm fleet edges --repo apply, so "which of the
fleet's traffic concerns this repo" is one filtered read of the whole
fleet timeline, bodies naming no repo never matching;
--frame <cli> prints the same read as one bounded block marked untrusted
under BEGIN/END UNTRUSTED AGENT BUS TIMELINE markers — the same frame the
agents bus reads produce, under its own markers so a timeline block can
never pass for an addressed inbox page — with --text printing the bare
block and the default JSON carrying it as framed beside the full
projection, the cut stated when the 32 KiB bound clips the page;
JSON by default; --text for
people. Read-only.
Damaged bus records are skipped and counted. Exit 0 read, 1 bus unreadable, 2 bad usage.`;

export async function cmdMessages(args: string[], out: (text: string) => void = console.log,
  err: (text: string) => void = console.error, options: BusInboxOptions = {}): Promise<number> {
  if (args.some(a => a === '--help' || a === '-h' || a === 'help')) { out(MESSAGES_USAGE); return 0; }
  let text = false, frame: string | undefined;
  const values: { since?: string; before?: string; agent?: string; with?: string; kind?: string; priority?: string; job?: string; thread?: string; contains?: string; from?: string; excludeFrom?: string; to?: string; inReplyTo?: string; id?: string; channel?: string; topic?: string; bodyKind?: string; result?: string; key?: string; repo?: string; limit?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--text') { text = true; continue; }
    if (arg === '--json') continue;
    if (arg === '--frame') {
      const value = args[i + 1];
      if (frame !== undefined || value === undefined || value.startsWith('--')) { err(MESSAGES_USAGE); return 2; }
      frame = value; i++; continue;
    }
    const key = arg === '--since' ? 'since' : arg === '--before' ? 'before' : arg === '--agent' ? 'agent' : arg === '--with' ? 'with'
      : arg === '--kind' ? 'kind' : arg === '--priority' ? 'priority' : arg === '--job' ? 'job'
      : arg === '--thread' ? 'thread' : arg === '--channel' ? 'channel' : arg === '--topic' ? 'topic' : arg === '--contains' ? 'contains'
      : arg === '--from' ? 'from' : arg === '--exclude-from' ? 'excludeFrom' : arg === '--to' ? 'to' : arg === '--in-reply-to' ? 'inReplyTo'
      : arg === '--id' ? 'id' : arg === '--body-kind' ? 'bodyKind' : arg === '--result' ? 'result' : arg === '--key' ? 'key' : arg === '--repo' ? 'repo' : arg === '--limit' ? 'limit' : null;
    const value = args[i + 1];
    if (!key || values[key] !== undefined || value === undefined || value.startsWith('--')) { err(MESSAGES_USAGE); return 2; }
    values[key] = value; i++;
  }
  const core = await import('../core/fleet/agent-messages.js');
  const parsed = core.parseAgentMessagesQuery(values);
  if (!parsed.ok) { err(text ? parsed.error : JSON.stringify({ error: parsed.error })); return 2; }
  let adapter: BusCliAdapter | undefined;
  if (frame !== undefined) {
    const { getBusCliAdapter } = await import('../core/agents/bus-cli-adapters.js');
    adapter = getBusCliAdapter(frame);
    if (adapter === undefined) { err(MESSAGES_USAGE); return 2; }
  }
  const result = core.readAgentMessages(parsed.query, options);
  if (adapter !== undefined) {
    const { frameAgentMessages } = await import('../core/agents/bus-cli-adapters.js');
    const framed = frameAgentMessages(adapter.cli, core.formatAgentMessagesText(result).split('\n'));
    out(text ? framed : JSON.stringify({ ...result, framed }, null, 2));
  } else {
    out(text ? core.formatAgentMessagesText(result) : JSON.stringify(result, null, 2));
  }
  return result.source === 'unavailable' ? 1 : 0;
}
