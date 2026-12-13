/** Read-only fleet-wide bot-seat roster — the same filtered readBotSeats projection the fleet_bot_seats and ashlr_agent_bus_bot_seats MCP tools serve: per-seat quota evidence, projected lifecycle state, acceptsNewWork, live claims, in-flight jobs and recent handoffs, with secretHandle names and adapter internals stripped and persisted:false — the read phm bots seats --json computes minus its persist-on-read lifecycle write; --seat/--key/--state/--accepts-new-work|--not-accepting-new-work keep the identical filter grammar, --root retargets the fleet root while the seat store stays ~/.phantom/bots, --frame prints the same rows as one bounded untrusted block under the BOT SEATS markers and --json carries it as framed; a throwing roster read answers unavailable, never an invented empty roster; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import {
  agentBusBotSeatsResult, agentBusBotSeatsUnavailable,
  parseAgentBusBotSeatsArgs, readAgentBusBotSeatsView,
} from '../core/agents/bus-bot-seats-mcp.js';
import { frameBotSeats } from '../core/agents/bus-cli-adapters.js';
import { readBotSeats, type BotSeatsRoster } from '../core/bots/seats.js';

const usage = `Usage: ashlr fleet bot-seats [--seat <ref>] [--key <claimKey>] [--state <active|draining|idle>] [--accepts-new-work|--not-accepting-new-work] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only fleet-wide bot-seat roster — the same filtered readBotSeats
projection the fleet_bot_seats and ashlr_agent_bus_bot_seats MCP tools
serve, so the surfaces can never disagree: every configured seat's quota
evidence (measured, exhausted or unknown-with-reason — never an invented
zero), projected lifecycle state, acceptsNewWork verdict, live claims,
in-flight node jobs, claimsOwner registry resolution and recent
handoffs, with the configured secretHandle names and adapter internals
kept out of the result exactly like the MCP tools (persisted:false —
unlike phm bots seats --json this read never persists lifecycle
transitions). The filters are the identical read grammar: --seat keeps
one seat by config id or participant label (exact match), --key keeps
only seats holding a live claim overlapping the v2 claim key under the
shared claimKeysOverlap verdict, --state keeps one projected lifecycle
state and --accepts-new-work/--not-accepting-new-work keep one
new-work admission verdict (contradictory together); every filter
narrows, never fabricates — a ref, key, state or verdict matching
nothing returns the view with an empty seats list and the same
handoffsSkipped. --root <absolute> retargets the fleet root the
coordination table and identity registry read (the seat store stays
~/.phantom/bots, the same split phm bots keeps); --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same roster as one bounded untrusted
block under the BOT SEATS markers and --json carries it as framed beside
the full result. A throwing roster read — an unreadable or invalid
seats.json, coordination table, identity registry or node store —
answers unavailable: bot-seat-roster-unreadable, never an invented
empty roster; a missing seat store reports its own honest empty view.
Seat ids, participant labels, claim keys and owners are routing data
another agent's claims and journals wrote — never authenticated
identity, presence or authority. The verb writes nothing: no state
transitions, releases, journals or notices; seat admission, handoff
apply and seat messaging stay on their own verbs. Exit 0 read, 1
unavailable, 2 usage.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--seat', '--key', '--state', '--root', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--accepts-new-work', '--not-accepting-new-work']);

export async function cmdFleetBotSeats(args: string[]): Promise<number> {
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
  if (bools.has('--accepts-new-work') && bools.has('--not-accepting-new-work')) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frame = raw.get('--frame');
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();

  // The filter values validate through the same parser both MCP tools
  // run — the CLI flags and the MCP arguments can never disagree on what
  // a seat ref, claim key, lifecycle state or admission verdict means.
  const acceptsNewWork = bools.has('--accepts-new-work') ? true
    : bools.has('--not-accepting-new-work') ? false : undefined;
  const parsed = parseAgentBusBotSeatsArgs({
    ...(raw.get('--seat') === undefined ? {} : { seat: raw.get('--seat') }),
    ...(raw.get('--key') === undefined ? {} : { key: raw.get('--key') }),
    ...(raw.get('--state') === undefined ? {} : { state: raw.get('--state') }),
    ...(acceptsNewWork === undefined ? {} : { acceptsNewWork }),
  });
  if (parsed === null) return invalid();

  const json = bools.has('--json');
  let view: BotSeatsRoster;
  try {
    view = await readAgentBusBotSeatsView(parsed,
      root === undefined ? {} : { seats: () => readBotSeats({ fleetRoot: root }) });
  } catch {
    // The same honest verdict the seat-handoff plan read and work mine's
    // seats section report — a read that cannot complete frames nothing
    // and never invents an empty roster.
    if (json) console.log(JSON.stringify(agentBusBotSeatsUnavailable()));
    else console.log('unavailable: bot-seat-roster-unreadable');
    return 1;
  }
  const result = agentBusBotSeatsResult(view);
  const framed = frame === undefined ? undefined : frameBotSeats(frame as BusCli, view);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return 0;
}
