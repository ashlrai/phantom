/**
 * Read-only admitted peer-mail page — the same `readAgentBusPeerInbox`
 * projection the native gateway's `ashlr_agent_bus_peer_inbox` serves and
 * the session-free counterpart of `phm agentnet peers read`, where
 * `agents bus work mine --peers`, `agents bus status`'s peerInbox probe
 * and the unified inbox's peer-inbox source carry only digest slices. The
 * peer bindings whose lane or callsign the agent's resolved identity
 * labels denote select the live-enrolled callsigns; every retained bus
 * envelope the shared `peer-inbox-admission` proofs accept for one of
 * them lists — peer.message mail, work proposals and result citations
 * included — under the full `peers read` filter vocabulary, with
 * `admittedFor` naming which enrolled callsigns' sessions have each row
 * pending. `phm agentnet peers read` stays the sessioned read (it needs
 * the PHM_AGENTNET_* triple and answers that one session's page);
 * `fleet peer-ledger` stays the send-budget ledger these admission proofs
 * gate; this is the whole-agent page an agent confined to `ashlr fleet`
 * could not otherwise read without holding a peer session. <agent>
 * resolves through the identity registry under the same
 * handle/agent:/agt_/alias refs every bus read accepts — omitted it falls
 * back to PHM_AGENT_ID, and an unresolvable ref or unreadable registry
 * keeps exact-label matching, never a widened scope; an agent denoting no
 * live callsign answers a verified-empty page, never an unknown. --after
 * resumes strictly after a persisted cursor and nextCursor is the honest
 * resume point — the newest shown row's cursor while unshown matches
 * remain, the store high-water mark once exhausted; --matched reports the
 * true filtered total of admitted envelopes with omitted the matched rows
 * beyond the shown page — null, never an invented 0, when either
 * admission proof is unprovable (an unreadable dispatch journal leaves
 * work.result mail unproven) or the tolerant scan skipped damaged
 * retained rows. --root <absolute> retargets the registry and the whole
 * peer plane's stores (coordination ledger, dispatch journal, bus store)
 * exactly as every fleet bus read's --root does — the bindings file stays
 * host-enrolled under the process home, never relocated. Every filter
 * takes the value rule the matching `peers read` flag shares and validates
 * through the same `parseAgentBusPeerInboxArgs`/`parsePeerInboxFilters`
 * grammar the MCP tool runs, so the surfaces can never disagree about
 * what a filter means: from/excludeFrom/to/with sender and recipient
 * callsigns (with requires to — the same pairwise exchange rule every bus
 * read's --with enforces), since/before the shared [since, before) window
 * on receivedAt, contains the bounded case-insensitive needle, id/kind/
 * bodyKind/priority/peerKind/thread/replyTo/job/result/repo/key the
 * identical own-field and body grammars. The ok result also carries each
 * store's own coverage — coordination (the private send-ledger state),
 * workResults (the dispatch-journal state) and bus (missing a
 * verified-absent store) — so a degraded proof is named rather than
 * silently narrowing the page, and skipped counts damaged retained rows
 * the tolerant scan dropped so a partial page never passes as complete.
 * --frame <cli> (${BUS_CLIS.join(', ')}) prints the same admitted envelopes
 * as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENTNET
 * PEER MAIL markers — peer mail is remote-authored data, never execution
 * authority — with --json carrying it as framed beside the full page.
 * Read-only: no claims, no writes, no sends, no acks; peer labels are
 * routing data, never authenticated identity, and admitted mail grants no
 * execution, dispatch, claim, merge, push, spend or reply authority.
 * Exit 0 ok, 1 the read could not complete, 2 usage.
 */
import { isAbsolute } from 'node:path';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { framePeerMail } from '../core/agents/bus-cli-adapters.js';
import { busBodyKind } from '../core/agents/bus-v2-schema.js';
import { busBodyFallbackSummary, busBodySummary } from '../core/agents/bus-unified.js';
import {
  parseAgentBusPeerInboxArgs, readAgentBusPeerInbox,
  type AgentBusPeerInboxMessage,
} from '../core/agents/bus-peer-inbox-mcp.js';

const usage = `Usage: ashlr fleet peer-inbox [<agent>] [--root <absolute>] [--after <cursor>] [--limit <1-100>] [--matched] [--from <callsign>] [--exclude-from <callsign>] [--to <label>] [--with <peer>] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains <text>] [--id <id>] [--kind <kind>] [--body-kind <kind>] [--priority P0..P3] [--peer-kind <task|review|handoff|query|social>] [--thread <id>] [--reply-to <id>] [--job <id>] [--result <reserved|admitted|complete|failed>] [--repo <owner/name>] [--key <claimKey>] [--frame <cli>] [--json] [--help]
Read-only admitted peer-mail page — every retained bus envelope the shared
peer-inbox-admission proofs accept for the live-enrolled callsigns <agent>'s
identity denotes (its resolved labels plus the literal ref selecting bindings
by lane or callsign), the session-free counterpart of \`phm agentnet peers
read\`: peer.message mail, work proposals and work.result citations under the
full peers read filter set, each row naming admittedFor — which enrolled
callsigns' PHM_AGENTNET_* sessions have it pending. <agent> resolves through
the identity registry (handle/agent:/agt_/alias); omitted it falls back to
PHM_AGENT_ID, and an agent denoting no live callsign answers a verified-empty
page. --after resumes strictly after a persisted cursor, nextCursor is the
honest resume point and --matched reports the true filtered total (null when
unproven, never an invented 0) with omitted the matched rows beyond the page.
--root <absolute> retargets the registry and peer-plane stores; the bindings
file stays host-enrolled. --frame <cli> (${BUS_CLIS.join(', ')}) prints the
admitted envelopes as one bounded untrusted block under BEGIN/END UNTRUSTED
AGENTNET PEER MAIL markers. Read-only; peer labels are routing data, never
authenticated identity.`;

/** The value flags the read accepts — every other token is a usage error. The
 * filter names map onto the MCP argument keys `parseAgentBusPeerInboxArgs`
 * validates, so the CLI and `ashlr_agent_bus_peer_inbox` share one grammar. */
const VALUE_FLAGS = new Set([
  '--root', '--after', '--limit', '--frame',
  '--from', '--exclude-from', '--to', '--with',
  '--since', '--before', '--contains', '--id', '--kind', '--body-kind',
  '--priority', '--peer-kind', '--thread', '--reply-to', '--job', '--result',
  '--repo', '--key',
]);

/** CLI flag spelling to the camelCase argument key the shared parser takes. */
const ARG_KEY: Readonly<Record<string, string>> = {
  '--from': 'from', '--exclude-from': 'excludeFrom', '--to': 'to', '--with': 'with',
  '--since': 'since', '--before': 'before', '--contains': 'contains', '--id': 'id',
  '--kind': 'kind', '--body-kind': 'bodyKind', '--priority': 'priority',
  '--peer-kind': 'peerKind', '--thread': 'thread', '--reply-to': 'replyTo',
  '--job': 'job', '--result': 'result', '--repo': 'repo', '--key': 'key',
};

/** The ok page's human lines — one header naming the agent, its callsigns and
 * each store's coverage verdict (absent fields print `-`, never an invented
 * state), one row per admitted envelope, the honest matched/omitted pair under
 * --matched, the damaged-row note and the nextCursor resume point — the same
 * shape every paged bus read prints. Only ok pages reach this renderer. */
function peerInboxLines(result: Extract<Awaited<ReturnType<typeof readAgentBusPeerInbox>>, { status: 'ok' }>): string[] {
  const coverage = (value: string | undefined): string => value ?? '-';
  const lines = [
    `peer-inbox agent=${result.agent} callsigns=${result.callsigns.length === 0 ? '-' : result.callsigns.join(',')} ` +
      `coordination=${coverage(result.coordination)} workResults=${coverage(result.workResults)} ` +
      `bus=${coverage(result.bus)} skipped=${result.skipped ?? '-'}`,
    ...result.messages.map(message => peerInboxRow(message)),
  ];
  if ('matched' in result) {
    lines.push(`matched ${result.matched ?? 'unknown'} shown ${result.messages.length} omitted ${result.omitted ?? 'unknown'}`);
  }
  if ((result.skipped ?? 0) > 0) {
    lines.push(`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`);
  }
  lines.push(`nextCursor ${result.nextCursor}`);
  return lines;
}

/** One admitted peer envelope as a single scannable row: cursor, priority, the
 * body's own kind discriminator, wire id, raw from/to callsigns, the
 * admittedFor callsigns whose sessions have it pending and the shared
 * scrubbed one-line summary — peer labels are routing data, never identity. */
function peerInboxRow(message: AgentBusPeerInboxMessage): string {
  const { envelope } = message;
  const kind = busBodyKind(envelope.body) ?? '-';
  const summary = busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body);
  return `${message.cursor} ${envelope.priority} ${kind} ${envelope.id} from ${envelope.from} to ${envelope.to} ` +
    `admitted=${message.admittedFor.join(',')} ${summary}`;
}

export async function cmdFleetPeerInbox(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'peer-inbox', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet peer-inbox --help' } }));
    console.error(usage); return 2;
  };
  let json = false, matched = false, agent: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (token === '--matched') {
      if (matched) return invalid();
      matched = true;
      continue;
    }
    if (!token.startsWith('-')) {
      if (agent !== undefined) return invalid();
      agent = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const get = (flag: string): string | undefined => raw.get(flag);
  const root = get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  // The agent operand falls back to PHM_AGENT_ID — the same self-default
  // fleet agent-inbox applies; with neither, the read has no scope.
  const target = agent ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (target === undefined) return invalid();
  const frameRaw = get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  // Every value validates through the same parser the MCP tool runs —
  // agent/after/limit/matched bounds and the whole peers read filter
  // grammar in one place, so a malformed flag is a usage error here
  // exactly as it is over MCP. after/limit arrive as numbers only when the
  // token is all digits; anything else reaches the parser as its raw
  // string and fails the same type check.
  const record: Record<string, unknown> = { agent: target, matched };
  for (const flag of VALUE_FLAGS) {
    if (flag === '--root' || flag === '--frame') continue;
    const value = raw.get(flag);
    if (value === undefined) continue;
    if (flag === '--after' || flag === '--limit') {
      record[flag.slice(2)] = /^[0-9]+$/.test(value) ? Number(value) : value;
    } else {
      record[ARG_KEY[flag] ?? flag.slice(2)] = value;
    }
  }
  const parsed = parseAgentBusPeerInboxArgs(record);
  if (parsed === null) return invalid();
  const result = await readAgentBusPeerInbox(parsed,
    { ...(root === undefined ? {} : { root }) });
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return result.status === 'invalid' ? 2 : 1;
  }
  const lines = peerInboxLines(result);
  const framed = frameRaw === undefined ? undefined
    : framePeerMail(frameRaw as BusCli, result.messages.map(message => message.envelope));
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  return 0;
}
