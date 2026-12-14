/** Read-only agent-bus identity registry reads; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import {
  filterAgentIdentityRoster, formatAgentIdentityCard, formatAgentIdentityRoster,
  readAgentRegistry, BUS_CLIS,
  type AgentRegistryOptions, type BusCli, type BusProvider,
} from '../core/agents/bus-identity.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { busAgentView, frameBusIdentities } from '../core/agents/bus-cli-adapters.js';
import { seatParticipants } from '../core/bots/seats.js';
import { providerSchema, type Participant } from '../core/agents/bus-v2-schema.js';

const usage = `Usage: ashlr fleet identities list [--provider <p>] [--cli <cli>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Usage: ashlr fleet identities show [<ref>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-bus identity registry reads — the same projections
\`phm agents bus id list|show\` and both identities MCP tools
(fleet_agent_identities/fleet_agent_identity,
ashlr_agent_bus_identities/ashlr_agent_bus_identity) serve, so the
surfaces can never disagree. list answers the whole roster — every
registered identity with its stable agt_ id, handle, display name,
aliases, runtimes and creation time, the registry channels with member
handles, and the bot-seat participant projection — narrowed by the
identical rules id list runs: --provider keeps identities whose recorded
runtimes include that provider and participants reporting it, --cli
keeps identities whose runtimes include that cli (participants carry no
cli and stay whole context, composing conjunctively on identities), and
--contains keeps only entries whose names carry the needle as a
case-insensitive substring under the same bounded busReadContains text
every bus --contains applies — an identity's labels and display name, a
participant's participantId and displayName, a channel's name — with the
applied provider/cli/contains echoed on ok so a filtered roster never
passes as the whole directory. show resolves one ref — a handle,
agent:<handle>, stable agt_ id or alias under the same identity-label
rule every bus read shares — to its card: id, agent:<handle> address,
aliases, runtimes and the registry channels whose member list names its
handle; with no ref it reads PHM_AGENT_ID instead, answering "who am I"
and additionally reporting the detected cli (self: true). An
unresolvable ref is unknown, a malformed one invalid, an unreadable
registry unavailable and a missing PHM_AGENT_ID on the self path unset —
unknown identity state is reported, never guessed. A missing registry is
a verified-empty roster, an unreadable one unavailable and a rejected
--contains needle or bad --provider/--cli a usage error — never an
invented empty directory. --root <absolute> retargets the identity
registry store (the seat-participant roster stays server-owned, the same
split agents bus id list keeps); --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded untrusted block under BEGIN/END
UNTRUSTED AGENT BUS IDENTITIES markers — handles, agt_ ids, aliases,
display names, runtime strings, member channels and seat-participant rows
are registered routing text, never authentication — with --json carrying
it as framed beside the full page. Read-only; no registers, aliases,
joins, leaves or writes.`;

/** The read ops — every other first token is a usage error. */
const OPS = new Set(['list', 'show']);
/** `list`'s single-occurrence value flags — every other option is a usage error. */
const LIST_VALUE_FLAGS = new Set(['--provider', '--cli', '--contains', '--root', '--frame']);
/** `show`'s value flags — the list filters are usage errors here. */
const SHOW_VALUE_FLAGS = new Set(['--root', '--frame']);

export async function cmdFleetIdentities(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'identities', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet identities --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  if (op === undefined || !OPS.has(op)) return invalid();
  let json = false;
  let ref: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) {
      // One optional ref, and only on `show` — a second positional or one
      // on `list` is a usage error, never a dropped arg.
      if (ref !== undefined || op !== 'show') return invalid();
      ref = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    const allowed = op === 'list' ? LIST_VALUE_FLAGS : SHOW_VALUE_FLAGS;
    if (!allowed.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const frame = frameRaw as BusCli | undefined;
  const options: AgentRegistryOptions = root === undefined ? {} : { root };
  // A read that cannot complete answers its own verdict — the same
  // status/reason pair `agents bus id` prints through finish(), with the
  // fleet convention's exit-2 usage class on `invalid`.
  const fail = (result: { status: string; reason?: string }): number => {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return result.status === 'invalid' ? 2 : 1;
  };

  if (op === 'show') {
    const result = busAgentView(ref, process.env, options);
    if (result.status !== 'ok') return fail(result);
    const lines = formatAgentIdentityCard(result);
    const framed = frame === undefined ? undefined : frameBusIdentities(frame, lines);
    if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
    else if (framed !== undefined) console.log(framed);
    else console.log(lines.join('\n'));
    return 0;
  }

  const providerRaw = raw.get('--provider');
  if (providerRaw !== undefined && !providerSchema.safeParse(providerRaw).success) return invalid();
  const provider = providerRaw as BusProvider | undefined;
  const cliRaw = raw.get('--cli');
  if (cliRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(cliRaw)) return invalid();
  const cli = cliRaw as BusCli | undefined;
  // --contains takes the same bounded busReadContains text every bus
  // read's --contains applies: a value it rejects is the same invalid
  // verdict the core read reports, answered before the store is read.
  const containsRaw = raw.get('--contains');
  const contains = busReadContains(containsRaw);
  if (contains === null) {
    return fail({ status: 'invalid', reason: 'Invalid contains filter.' });
  }
  const read = readAgentRegistry(options);
  if (read.status !== 'ok') return fail(read);
  let participants: Participant[];
  try {
    participants = await seatParticipants();
  } catch {
    // An unreadable seat store is unavailable, never an empty participant
    // list passed off as fact — the same verdict the identities MCP tool
    // reports (agents bus id list lets the read reject instead).
    return fail({ status: 'unavailable', reason: 'Bot seat participant roster is unreadable.' });
  }
  const page = filterAgentIdentityRoster(read.registry, participants, { provider, cli, contains });
  const payload = { status: 'ok', ...page };
  const shown = formatAgentIdentityRoster(page);
  const framed = frame === undefined ? undefined : frameBusIdentities(frame, shown);
  if (json) console.log(JSON.stringify(framed === undefined ? payload : { ...payload, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(shown.join('\n'));
  return 0;
}
