/** Read-only agent-bus identity roster; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import {
  agentIdentityContainsMatch, agentIdentityRunsOnCli, agentIdentityRunsOnProvider,
  agentParticipantContainsMatch, readAgentRegistry,
  BUS_CLIS, type AgentRegistryOptions, type BusCli, type BusProvider,
} from '../core/agents/bus-identity.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { seatParticipants } from '../core/bots/seats.js';
import { PROVIDERS, providerSchema } from '../core/agents/bus-v2-schema.js';
import { frameBusIdentities } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet identities [--provider <provider>] [--cli <cli>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-bus identity roster — the same readAgentRegistry +
seatParticipants join phm agents bus id list serves and both identities
MCP tools (fleet_agent_identities, ashlr_agent_bus_identities) return over
MCP, so the surfaces can never disagree: every registered identity's
stable agt_ id, handle, display name, aliases, runtimes and creation time,
the registry channels with their member handles, and the bot-seat
participant projection — the directory an agent reads before it addresses
anyone, since every other bus read's --agent/--from/--to/--owner ref
resolves through this same registry. --provider keeps the identities
whose recorded runtimes include that provider and the seat participants
reporting it (one of ${PROVIDERS.join(', ')}); --cli keeps the identities whose
runtimes include that CLI (one of ${BUS_CLIS.join(', ')}) while
participants, which carry no cli, and channels stay whole context — the
two compose conjunctively on identities; --contains keeps only the roster
entries whose names carry the bounded case-insensitive needle every bus
read's --contains applies — an identity's labels and display name, a
participant's participantId and displayName, a channel's name — composing
conjunctively with the enum filters, and a needle the shared
busReadContains rule rejects answers an invalid verdict before either
store is read. A filter nothing matches is an honest empty roster, never
an error; the JSON result echoes the applied provider/cli/contains beside
the filtered identities, channels and participants, and --frame <cli>
prints the same lines as one bounded block marked untrusted under BEGIN/END
UNTRUSTED AGENT BUS IDENTITIES markers — handles, agt_ ids, aliases,
display names, runtime strings, member channels and the seat-participant
projection are registered routing text, never authentication — with --json
carrying it as framed beside the full roster. --root <absolute> retargets
the fleet root the identity registry reads; the seat-participant join
keeps its own ~/.phantom/bots store and default coordination root, the
same split phm agents bus id list keeps. A missing registry is a verified
empty roster; an unreadable registry or a throwing seat-participant read
stays unavailable with its reason, never an invented directory. Read
only; no registration, aliases, channel joins or writes. Exit 0 read, 1
store unavailable or invalid verdict, 2 usage.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--provider', '--cli', '--contains', '--root', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json']);

export interface FleetIdentitiesDeps {
  /** Registry read override for tests — defaults to the shared readAgentRegistry the agents spelling runs. */
  registry?: typeof readAgentRegistry;
  /** Seat-participant read override for tests — defaults to seatParticipants, the same join id list runs. */
  participants?: typeof seatParticipants;
}

export async function cmdFleetIdentities(args: string[], deps: FleetIdentitiesDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) return invalid();
      bools.add(token);
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) return invalid();
      value = next;
    }
    if (value === '') return invalid();
    raw.set(flag, value);
  }
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  // The same CLI-side checks `agents bus id list` runs before the read — a
  // bad provider or cli enum and a bad --root/--frame is a usage error on
  // both surfaces; the contains needle passes through busReadContains so a
  // rejected value answers the same invalid verdict the agents spelling
  // reports, never a silently empty roster.
  const providerRaw = raw.get('--provider');
  if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) return invalid();
  const provider = providerRaw as BusProvider | undefined;
  const cliRaw = raw.get('--cli');
  if (cliRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(cliRaw)) return invalid();
  const cli = cliRaw as BusCli | undefined;
  const contains = busReadContains(raw.get('--contains'));
  const json = bools.has('--json');
  if (contains === null) {
    const verdict = { status: 'invalid', reason: 'Invalid contains filter.' };
    if (json) console.log(JSON.stringify(verdict));
    else console.log(`${verdict.status}: ${verdict.reason}`);
    return 1;
  }
  const options: AgentRegistryOptions = root === undefined ? {} : { root };
  const read = (deps.registry ?? readAgentRegistry)(options);
  if (read.status !== 'ok') {
    if (json) console.log(JSON.stringify(read));
    else console.log(`${read.status}: ${read.reason}`);
    return 1;
  }
  let participants;
  try {
    participants = await (deps.participants ?? seatParticipants)();
  } catch {
    // The same honest verdict the identities MCP tools report — a throwing
    // seat-participant read is unavailable, never an empty participant
    // list passed off as fact.
    const verdict = { status: 'unavailable', reason: 'Bot seat participant roster is unreadable.' };
    if (json) console.log(JSON.stringify(verdict));
    else console.log(`${verdict.status}: ${verdict.reason}`);
    return 1;
  }
  const identities = read.registry.identities
    .filter(identity => (provider === undefined || agentIdentityRunsOnProvider(identity, provider)) &&
      (cli === undefined || agentIdentityRunsOnCli(identity, cli)) &&
      (contains === undefined || agentIdentityContainsMatch(identity, contains)));
  const roster = (provider === undefined ? participants
    : participants.filter(participant => participant.provider === provider))
    .filter(participant => contains === undefined || agentParticipantContainsMatch(participant, contains));
  const channels = read.registry.channels
    .filter(channel => contains === undefined || channel.name.includes(contains));
  const lines = [
    ...identities.map(i => `${i.handle.padEnd(16)} ${i.id}  runtimes=${i.runtimes.map(r => `${r.cli}/${r.provider}${r.model ? `/${r.model}` : ''}`).join(',') || '-'}${i.aliases.length ? `  aliases=${i.aliases.join(',')}` : ''}`),
    ...roster.map(p => `${p.participantId.padEnd(16)} ${p.provider}  seat=${p.status}`),
  ];
  const payload = { status: 'ok', identities, channels, participants: roster,
    ...(provider === undefined ? {} : { provider }), ...(cli === undefined ? {} : { cli }),
    ...(contains === undefined ? {} : { contains }) };
  const filters = [provider === undefined ? '' : ` provider ${provider}`, cli === undefined ? '' : ` cli ${cli}`,
    contains === undefined ? '' : ` contains ${contains}`].join('');
  const shown = lines.length ? lines : [filters === '' ? 'No identities registered.' : `No agents on${filters}.`];
  const framed = frameRaw === undefined ? undefined : frameBusIdentities(frameRaw as BusCli, shown);
  if (json) console.log(JSON.stringify(framed === undefined ? payload : { ...payload, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(shown.join('\n'));
  return 0;
}
