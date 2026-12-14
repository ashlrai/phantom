/** Read-only fleet-wide bot-seat roster; routing labels grant no authority. */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentBusBotSeats } from '../core/agents/bus-cli-adapters.js';
import {
  parseAgentBusBotSeatsArgs, readAgentBusBotSeats,
  type AgentBusBotSeatsDeps,
} from '../core/agents/bus-bot-seats-mcp.js';

const usage = `Usage: ashlr fleet bot-seats [--seat <ref>] [--key <claimKey>] [--state <active|draining|idle>] [--accepts-new-work|--not-accepting-new-work] [--frame <cli>] [--json] [--help]
Read-only fleet-wide bot-seat roster — the same readAgentBusBotSeats
projection the fleet_bot_seats and ashlr_agent_bus_bot_seats MCP tools
serve, so the surfaces can never disagree: every configured seat's
projected lifecycle state, new-work admission verdict (acceptsNewWork),
per-seat quota evidence (measured or unknown-with-reason, never an
invented zero), owner-resolution honesty and open claims, in-flight jobs
and journaled handoffs — the read that answers "which seats can accept
new work right now" before a handoff is planned or work is routed. The
filters are the identical grammar the MCP arguments and the phm bots
seats flags share: --seat keeps one seat by config id or bus
participantId (exact match), --key keeps only seats holding a live
claim whose key overlaps the validated v2 claim key, --state one
projected lifecycle state, and --accepts-new-work/--not-accepting-new-work
the seatMayClaim admission verdict (contradictory together) — every
filter narrows, none fabricates, and a ref, key, state or verdict
matching nothing returns the view with an empty seats list and the same
handoffsSkipped the unfiltered read reports. The read writes nothing —
readBotSeats takes no writer lock and, unlike listSeats, never persists
projected lifecycle transitions to seat-state.json, releases claims or
sends notices; persisted:false stays on every result as the explicit
contract. Seat secretHandle names and adapter internals stay out of the
result: handles are routing metadata, never values the fleet surface
echoes. A throwing roster read — an unreadable or invalid seat store,
coordination table or node store — answers unavailable:
bot-seat-roster-unreadable, never an invented empty roster; a damaged
handoffs.jsonl reports its verified dropped-row count as handoffsSkipped
so the per-seat handoff lists never pass as complete coverage. Every
root stays server-owned — the seat store (~/.phantom/bots), the fleet
coordination root, the runs dir and the node store take no flags here,
the same boundary the MCP tools keep. --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same roster as one bounded untrusted
block under the BOT SEATS markers and --json carries it as framed beside
the full roster. Seat ids, participant labels, claim keys and owners are
routing data another agent's claims and journals wrote — never
authenticated identity, presence or authority.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--seat', '--key', '--state', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--accepts-new-work', '--not-accepting-new-work']);

export async function cmdFleetBotSeats(args: string[], deps: AgentBusBotSeatsDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bot-seats', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bot-seats --help' } }));
    console.error(usage); return 2;
  };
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
  // The accepts pair is contradictory together — the JSON form takes one
  // boolean, so both spellings at once is a usage error, never last-wins.
  if (bools.has('--accepts-new-work') && bools.has('--not-accepting-new-work')) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();

  // The record the shared MCP parser validates — seat/key/state/
  // acceptsNewWork are the only keys it accepts, so the CLI grammar and
  // the tool grammar can never disagree; a null parse is the same usage
  // error every fleet read answers, checked before any store read.
  const record: Record<string, unknown> = {};
  const seat = raw.get('--seat');
  if (seat !== undefined) record['seat'] = seat;
  const key = raw.get('--key');
  if (key !== undefined) record['key'] = key;
  const state = raw.get('--state');
  if (state !== undefined) record['state'] = state;
  if (bools.has('--accepts-new-work')) record['acceptsNewWork'] = true;
  if (bools.has('--not-accepting-new-work')) record['acceptsNewWork'] = false;
  const parsed = parseAgentBusBotSeatsArgs(record);
  if (parsed === null) return invalid();

  const json = bools.has('--json');
  const result = await readAgentBusBotSeats(parsed, deps);
  // A read that cannot complete answers its own `unavailable` verdict
  // and frames nothing — the same discipline every fleet read keeps.
  if ('status' in result) {
    if (json) console.log(JSON.stringify(result));
    else console.log(`unavailable: ${result.reason}`);
    return 1;
  }
  const framed = frameRaw === undefined ? undefined : frameAgentBusBotSeats(frameRaw as BusCli, result);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return 0;
}
