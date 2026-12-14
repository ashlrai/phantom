/** Read-only fleet-wide bot-seat handoff plan; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { readSeatHandoffsPlan, type SeatHandoffsPlan, type SeatHandoffsPlanFilter, type SeatState } from '../core/bots/seats.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameSeatHandoffsPlan } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet seat-handoffs [--seat <id>] [--state <active|draining|idle>] [--pending] [--eligible|--ineligible] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--contains <text>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only fleet-wide bot-seat handoff plan — the same readSeatHandoffsPlan
projection the phm bots handoffs dry run and both seat-handoffs MCP tools
(fleet_seat_handoffs, ashlr_agent_bus_seat_handoffs) serve, so the surfaces
can never disagree: every roster seat's projected lifecycle state, whether
a work handoff would accept it (eligible — notice-debt retries aside), and the pending
handoff records it would journal — live bus claims and fenced node jobs not
yet journaled, carrying the deterministic handoff ids a later apply dedupes
on — plus notices, the journaled notice-debt ledger (every handoff whose bus
or owner notice never confirmed, exactly the set the next apply
retries). The filters are the identical dry-run grammar: --seat keeps one
seat by config id or participant label (exact match), --state one lifecycle
state, --eligible/--ineligible the work-handoff verdict (contradictory together),
--pending seats still carrying records, --job/--key/--repo/--contains narrow
held-work records through the same claim-key overlap and repo-scope verdicts
every bus read applies, and --since/--before bound the notice ledger's
journaled createdAt on the shared [since, before) window — never the pending
records, whose createdAt is the plan clock, not a journal stamp. The read
writes nothing: no state transitions, releases, journals or notices;
apply:false stays on every result and the apply path stays on phm bots
handoffs --apply / phm bots handoff --seat <id> --apply. A throwing plan read
— an unreadable seat roster, coordination table, node store or work feed —
answers unavailable: seat-handoff-plan-unreadable, never an invented empty
roster; a missing seat store or journal reports its own honest source state
inside the plan. --root <absolute> retargets the fleet root the coordination
table, identity registry and work feed read (the seat store stays
~/.phantom/bots, the same split phm bots keeps); --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same plan as one bounded untrusted block
under the BOT SEATS markers and --json carries it as framed beside the full
plan. Seat ids, participant labels, refs and receipt statuses are routing
data another agent's claims and journals wrote — never authenticated
identity, presence or authority.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--root', '--seat', '--state', '--job', '--key', '--repo',
  '--contains', '--since', '--before', '--frame']);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--pending', '--eligible', '--ineligible']);
const SEAT_STATES = ['active', 'draining', 'idle'] as const;

export async function cmdFleetSeatHandoffs(args: string[]): Promise<number> {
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
  if (bools.has('--eligible') && bools.has('--ineligible')) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const stateRaw = raw.get('--state');
  if (stateRaw !== undefined && !(SEAT_STATES as readonly string[]).includes(stateRaw)) return invalid();
  const keyRaw = raw.get('--key');
  if (keyRaw !== undefined && parseClaimKey(keyRaw) === undefined) return invalid();
  const repoRaw = raw.get('--repo');
  const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
  if (repoRaw !== undefined && repo === undefined) return invalid();
  const containsRaw = raw.get('--contains');
  if (containsRaw !== undefined && containsRaw.length > 512) return invalid();
  // --since/--before take the shared bus time grammar (15m, 2h, 1d, epoch ms
  // or an ISO time) resolved to the epoch-ms window the notice-debt ledger's
  // journaled createdAt narrows under — the same rule the bots spelling keeps.
  const windowMs = (flag: '--since' | '--before'): number | undefined | null => {
    const value = raw.get(flag);
    if (value === undefined) return undefined;
    const resolved = parseSince(value);
    return resolved === null || !Number.isSafeInteger(resolved) || resolved < 0 ? null : resolved;
  };
  const since = windowMs('--since');
  if (since === null) return invalid();
  const before = windowMs('--before');
  if (before === null) return invalid();

  const seat = raw.get('--seat');
  const job = raw.get('--job');
  const filter: SeatHandoffsPlanFilter = {
    ...(seat === undefined ? {} : { seat }),
    ...(stateRaw === undefined ? {} : { state: stateRaw as SeatState['state'] }),
    ...(bools.has('--pending') ? { pending: true } : {}),
    ...(bools.has('--eligible') ? { eligible: true } : {}),
    ...(bools.has('--ineligible') ? { eligible: false } : {}),
    ...(job === undefined ? {} : { job }),
    ...(keyRaw === undefined ? {} : { key: keyRaw }),
    ...(repo === undefined ? {} : { repo }),
    ...(containsRaw === undefined ? {} : { contains: containsRaw }),
    ...(since === undefined ? {} : { since }),
    ...(before === undefined ? {} : { before }),
  };
  const json = bools.has('--json');
  let plan: SeatHandoffsPlan;
  try {
    plan = await readSeatHandoffsPlan(filter, root === undefined ? {} : { fleetRoot: root });
  } catch {
    // The same honest verdict the seat-handoff MCP tools and work mine's
    // seats section report — a read that cannot complete frames nothing and
    // never invents an empty roster.
    const unavailable = { status: 'unavailable', reason: 'seat-handoff-plan-unreadable' };
    if (json) console.log(JSON.stringify(unavailable));
    else console.log('unavailable: seat-handoff-plan-unreadable');
    return 1;
  }
  const framed = frameRaw === undefined ? undefined : frameSeatHandoffsPlan(frameRaw as BusCli, plan);
  if (json) console.log(JSON.stringify(framed === undefined ? plan : { ...plan, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(plan, null, 2));
  return 0;
}
