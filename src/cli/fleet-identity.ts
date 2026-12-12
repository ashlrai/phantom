/** Read-only one-ref agent-bus identity card; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { busAgentView, frameBusIdentities, type BusAgentView } from '../core/agents/bus-cli-adapters.js';
import { type AgentRegistryOptions, type BusCli, BUS_CLIS } from '../core/agents/bus-identity.js';

const usage = `Usage: ashlr fleet identity [<ref>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only one-ref identity card — the same busAgentView projection phm agents
bus id show [<ref>] serves and both identity MCP tools (fleet_agent_identity,
ashlr_agent_bus_identity) return over MCP, so the surfaces can never
disagree: <ref> is any label resolveAgent accepts — a handle, agent:<handle>,
stable agt_ id or alias — and the card reports the identity's id,
agent:<handle> address, display name, aliases, runtimes and the registry
channels whose member list names its handle, the group:<channel>:* addresses
pending work also matches. With no <ref> the read resolves PHM_AGENT_ID
instead — the "who am I" view — and additionally reports the CLI this
process detected (self, cli). A well-formed ref that names no identity is
unknown, a malformed one invalid, an unreadable registry unavailable and a
missing PHM_AGENT_ID on the self path unset — unknown identity state is
reported, never guessed, and the read writes nothing; a <ref> that fails
the printable-label rule is a usage error here while the core read still
answers invalid for direct and MCP callers. --root <absolute> retargets the
fleet root the identity registry reads; --frame <cli> (${BUS_CLIS.join(', ')})
prints the same card as one bounded block marked untrusted under BEGIN/END
UNTRUSTED AGENT BUS IDENTITIES markers — handles, agt_ ids, aliases, display
names, runtime strings and member channels are registered routing text,
never authentication — with --json carrying it as framed beside the full
card. An identity is a routing name and the labels it answers to — never
authentication, presence or authority. Exit 0 on ok, 1 on
unknown/invalid/unavailable/unset, 2 usage.`;

/** The printable routing-label grammar the ref operand and busAgentView share — a ref that fails it is a usage error here. */
const AGENT_REF = /^[\x21-\x7e]{1,128}$/;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--root', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json']);

export interface FleetIdentityDeps {
  /** Environment the self path reads PHM_AGENT_ID and detects the CLI from — defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Identity-card read override for tests — defaults to the shared busAgentView the agents spelling runs. */
  view?: typeof busAgentView;
}

export async function cmdFleetIdentity(args: string[], deps: FleetIdentityDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let ref: string | undefined;
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) return invalid();
      bools.add(token);
      continue;
    }
    if (!token.startsWith('-')) {
      if (ref !== undefined) return invalid();
      ref = token;
      continue;
    }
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
  if (ref !== undefined && !AGENT_REF.test(ref)) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const options: AgentRegistryOptions = root === undefined ? {} : { root };
  const result: BusAgentView = (deps.view ?? busAgentView)(ref, deps.env ?? process.env, options);
  if (result.status !== 'ok') {
    if (bools.has('--json')) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return 1;
  }
  const runtimes = result.identity.runtimes
    .map(r => `${r.cli}/${r.provider}${r.model ? `/${r.model}` : ''}`).join(',') || '-';
  // displayName is stored text: control characters flatten before it reaches a line.
  // eslint-disable-next-line no-control-regex
  const display = result.identity.displayName.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
  const lines = [
    `${result.identity.handle} ${result.identity.id} ${result.address}` +
      (result.self ? ` cli=${result.cli ?? '-'}` : ''),
    `  display=${display === '' ? '-' : display} created=${new Date(result.identity.createdAt).toISOString()}`,
    `  runtimes=${runtimes}`,
    ...(result.identity.aliases.length ? [`  aliases=${result.identity.aliases.join(',')}`] : []),
    `  channels=${result.channels.join(',') || '-'}`,
  ];
  const framed = frameRaw === undefined ? undefined : frameBusIdentities(frameRaw as BusCli, lines);
  if (bools.has('--json')) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(lines.join('\n'));
  return 0;
}
