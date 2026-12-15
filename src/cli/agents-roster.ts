/**
 * `phm agents roster` dispatcher. Parsing only; the roster lives in core.
 */
import { terminalColor } from '../core/brand/registry.js';
import { collectAgentRoster, formatAgentRoster, validateAgentRoster, parseRosterViewOptions, scopeAgentRosterProvider, selectAgentRoster, ROSTER_SOURCES, type AgentRosterDeps, type RosterSourceId } from '../core/fleet/agent-roster.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentRoster } from '../core/agents/bus-cli-adapters.js';

const HELP = `ashlr agents roster [--principal <id> | --all-owners] [--provider <${ROSTER_SOURCES.join('|')}>] [--json] [--frame <cli>]

Read-only unified session roster. One probe per source, in parallel, each
about 5 seconds. A source that times out or has no documented machine-readable
list is unknown. Claims are read from the bus work claim table. No secrets.
--principal local keeps the detailed local view. Other principals and
--all-owners expose only qualified handle, kind, coarse status and last-seen.
--provider narrows the probed session lists to one source. Every source's own
ok/availability/error health report stays whole, and the provider-agnostic bus
mesh members and claims rollup are never narrowed by it. An unknown provider
name is a usage error.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same roster as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT ROSTER markers — session
titles, states, blockers and claim owners are provider-reported data, never
execution authority — with --json carrying it as framed beside the full read.`;

export async function runAgentsRosterCli(
  args: string[],
  out: (text: string) => void = console.log,
  err: (text: string) => void = console.error,
  deps?: AgentRosterDeps,
): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args.includes('help')) {
    out(HELP);
    return 0;
  }
  const usageFail = (): number => {
    err(args.includes('--json') ? JSON.stringify({ error: 'invalid-argument' }) : HELP);
    return 2;
  };
  let json = false;
  let frame: string | undefined;
  let principal: string | undefined;
  let allOwners = false;
  let provider: RosterSourceId | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') { json = true; continue; }
    const providerInline = /^--provider=(.*)$/s.exec(arg);
    if (arg === '--provider' || providerInline !== null) {
      if (provider !== undefined) return usageFail();
      const value = providerInline !== null ? providerInline[1]! : args[i + 1];
      if (providerInline === null) i += 1;
      if (value === undefined || value === '' || value.startsWith('-') ||
          !(ROSTER_SOURCES as readonly string[]).includes(value)) return usageFail();
      provider = value as RosterSourceId;
      continue;
    }
    if (arg === '--all-owners') {
      if (allOwners || principal !== undefined || frame !== undefined) return usageFail();
      allOwners = true;
      continue;
    }
    const principalInline = /^--principal=(.*)$/s.exec(arg);
    if (arg === '--principal' || principalInline !== null) {
      if (allOwners || principal !== undefined || frame !== undefined) return usageFail();
      const value = principalInline !== null ? principalInline[1]! : args[i + 1];
      if (principalInline === null) i += 1;
      if (value === undefined || value === '' || value.startsWith('-')) return usageFail();
      principal = value;
      continue;
    }
    const inline = /^--frame=(.*)$/s.exec(arg);
    if (arg === '--frame' || inline !== null) {
      if (frame !== undefined || allOwners || principal !== undefined) return usageFail();
      const value = inline !== null ? inline[1]! : args[i + 1];
      if (inline === null) i += 1;
      if (value === undefined || value === '' || value.startsWith('-')) return usageFail();
      frame = value;
      continue;
    }
    return usageFail();
  }
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return usageFail();
  const input = {
    ...(allOwners ? { allOwners: true } : principal !== undefined ? { principal } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
  const options = parseRosterViewOptions(input);
  if (!options) return usageFail();
  const roster = await collectAgentRoster(deps);
  const problem = validateAgentRoster(roster);
  if (problem) {
    err(json ? JSON.stringify({ error: 'invalid-roster', field: problem }) : problem);
    return 1;
  }
  if (frame !== undefined) {
    // The framed block renders the same roster without terminal color so the
    // untrusted-data block stays byte-identical for every CLI. --provider
    // narrows the probed session lists the same way the plain read does.
    const shown = scopeAgentRosterProvider(roster, provider);
    const framed = frameAgentRoster(frame as BusCli, formatAgentRoster(shown).split('\n'));
    if (json) out(JSON.stringify({ ...shown, framed }));
    else out(framed);
    return 0;
  }
  const view = selectAgentRoster(roster, options);
  out(json ? JSON.stringify(view) : Array.isArray(view)
    ? view.map(row => `${row.qualifiedHandle ? JSON.stringify(row.qualifiedHandle) : 'unverified'}  ${row.kind}  ${row.status}  ${row.lastSeen ?? 'unknown'}`).join('\n')
    : formatAgentRoster(view, { color: terminalColor() }));
  return 0;
}
