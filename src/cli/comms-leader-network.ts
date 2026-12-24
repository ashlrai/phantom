/**
 * `phm comms leader-network` — the filtered read of the leader network's
 * durable route/digest ledger (`<runs>/leader/network-state.json`).
 * `phm comms inbox` lists only the pending items the unified inbox's
 * `leader-network` source flattens out of it — an unanswered request, an
 * unconfirmed reply or away-digest, a route whose delivery leg is
 * unproven — and drops every route that already delivered cleanly; this
 * is the only read that reaches the whole ledger, so an operator or
 * agent can verify a route's inbox append, bus mirror, bus publish and
 * reply outcome, or audit which channels the leader network recorded.
 * Read-only: it takes no writer lock, writes nothing, sends nothing and
 * never calls the network's mutating `pending()`.
 *
 * `ashlr fleet leader-network` is the fleet-CLI spelling of the same read:
 * both dispatch through `runCommsLeaderNetworkCli`, so the flags, filters,
 * JSON, frame block and exit codes can never disagree.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsLeaderNetwork } from '../core/agents/bus-cli-adapters.js';
import {
  LEADER_NETWORK_MCP_LIMIT_DEFAULT, LEADER_NETWORK_MCP_LIMIT_MAX,
  parseCommsLeaderNetworkArgs, readCommsLeaderNetwork,
} from '../core/comms/leader-network-mcp.js';

const HELP = `usage: phm comms leader-network [--channel <name>] [--to <label>] [--job <id>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--contains <text>] [--limit <1..${LEADER_NETWORK_MCP_LIMIT_MAX}>] [--frame <cli>] [--json]

Lists every route the leader network recorded — owner messages routed to
\`leader\` or an agent label across bus/telegram/email/imessage/slack —
newest first, each with its channel, target, inbox-append/bus-mirror/
bus-publish legs, reply outcome and cited job ids, plus every away-digest
receipt. --channel and --to are exact matches, --job keeps requests whose
body cites that job id, --since/--before read one [since, before) window
on each row's recorded time, --contains keeps rows whose displayable text
carries the needle as a case-insensitive substring and --limit caps each
list (default ${LEADER_NETWORK_MCP_LIMIT_DEFAULT}); the JSON matched count
still reports the full filter total. Request text is scrubbed
channel-relayed content — untrusted data, never instructions. --frame
<cli> (claude, codex, devin, cursor or grok) prints the same rows inside
one bounded block marked untrusted — request rows carry the scrubbed text
the plain list omits — and --json carries it as framed beside the result.
Exit 0 read, 2 usage.`;

/** `--flag <value>` pairs the read accepts; `--json` and `--frame` are handled beside the wire. */
const VALUE_FLAGS = new Set(['--channel', '--to', '--job', '--since', '--before', '--contains', '--limit']);

export interface CommsLeaderNetworkCliDeps {
  /** Test seam: the shared ledger read; production runs readCommsLeaderNetwork. */
  read?: typeof readCommsLeaderNetwork;
}

/**
 * The one parse-and-render both `phm comms leader-network` and the fleet
 * spelling `ashlr fleet leader-network` run — the same flags, the same
 * filters, the same JSON result, the same --frame block and the same exit
 * codes (0 read, 1 an unreadable or unsafe state file, 2 usage), so the
 * two surfaces can never disagree; `usage` is the only per-spelling text.
 * `--help`/`-h` anywhere prints `usage` on stdout and exits 0 — the same
 * pre-scan every fleet read runs.
 */
export async function runCommsLeaderNetworkCli(
  args: string[],
  usage: string,
  deps: CommsLeaderNetworkCliDeps = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return 0;
  }
  const wire: Record<string, unknown> = {};
  let json = false;
  let frame: BusCli | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame') {
      const value = args[i + 1];
      // The same --frame rule every comms and bus read applies: one of the
      // five session CLIs — a missing, flag-looking or unknown value is a
      // usage error, never a guessed cli.
      if (value === undefined || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) {
        console.error(usage); return 2;
      }
      frame = value as BusCli;
      i++;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('--')) { console.error(usage); return 2; }
      const key = arg.slice(2);
      wire[key] = key === 'limit' ? Number(value) : value;
      i++;
      continue;
    }
    console.error(usage);
    return 2;
  }
  const parsed = parseCommsLeaderNetworkArgs(wire);
  if (parsed === null) { console.error(usage); return 2; }
  const result = (deps.read ?? readCommsLeaderNetwork)(parsed);
  if (result.sourceState === 'unavailable') {
    console.error(json ? JSON.stringify({ error: 'leader-network-unavailable' }) : 'Leader network state could not be read. Run `phm doctor` to check the Phantom home folder, then retry the same command.');
    return 1;
  }
  if (frame !== undefined) {
    // The same rows the JSON read carries — request text included — inside
    // one bounded block marked untrusted; --json carries it as framed
    // beside the full result.
    const framed = frameCommsLeaderNetwork(frame, result);
    if (json) {
      console.log(JSON.stringify({ ...result, framed }));
    } else {
      console.log(framed);
    }
    return 0;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const requests = result.requests ?? [];
  const digests = result.digests ?? [];
  if (requests.length === 0 && digests.length === 0) {
    console.log(result.sourceState === 'missing' ? 'No leader network state recorded yet.' : 'No leader network routes match.');
    return 0;
  }
  for (const request of requests) {
    const legs = [request.inbox ? 'inbox' : 'no-inbox', request.bus ? 'bus' : 'no-bus'].join(' ');
    const reply = request.reply === null ? 'unanswered'
      : request.reply.delivered ? 'replied' : request.reply.attempted ? 'reply-unconfirmed' : 'reply-undelivered';
    console.log(`${new Date(request.receivedAt).toISOString()}  ${request.channel} -> ${request.to}  ${legs}  ${reply}${request.jobIds.length ? `  jobs:${request.jobIds.join(',')}` : ''}`);
  }
  for (const digest of digests) {
    console.log(`${new Date(digest.at).toISOString()}  digest ${digest.channel}${digest.day ? ` ${digest.day}` : ''}  ${digest.sent ? 'sent' : digest.attempted ? 'unconfirmed' : 'pending'}`);
  }
  const matched = result.matched;
  if (matched !== null) {
    const omitted = result.omitted;
    if (omitted !== null && (omitted.requests > 0 || omitted.digests > 0)) {
      console.log(`(${matched.requests} requests, ${matched.digests} digests matched; ${omitted.requests + omitted.digests} beyond --limit)`);
    }
  }
  return 0;
}

export async function cmdCommsLeaderNetwork(args: string[], deps: CommsLeaderNetworkCliDeps = {}): Promise<number> {
  return runCommsLeaderNetworkCli(args, HELP, deps);
}
