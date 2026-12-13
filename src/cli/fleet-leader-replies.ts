/**
 * `ashlr fleet leader-replies` — the fleet-CLI spelling of `phm leader
 * replies`: the same `readLeaderReplies` projection, `leader.replies.v1`
 * report, reply lines, untrusted frame block and limit/contains/since/before
 * grammar the `phm` spelling, GET /api/verse/fleet/runs/leader-replies,
 * `fleet_leader_replies` and `ashlr_comms_leader_replies` serve through the
 * one shared read, so an agent confined to `ashlr fleet` answers "what did
 * the leader last tell Mason — which journal each reply came from, and is
 * either journal's tail truncated" in one call without shelling out to
 * `phm leader`. `fleet leader-thread` merges all three journals
 * oldest-first into the whole conversation, `fleet mason-thread` answers
 * the deduplicated Mason-request view and `fleet owner-thread` the live
 * owner thread's message window — none answers the ranked reply digest
 * with its stable plan-log ids in one read.
 *
 * The argv grammar is the identical `parseLeaderRepliesArgs` rule
 * `phm leader replies` parses — the same take-order quirks included — and
 * the human lines, the framed untrusted block and the `leader.replies.v1`
 * JSON are the same `replyLine`/`readLeaderReplies` core helpers both
 * spellings run, so the surfaces can never disagree. The plan-log path
 * stays server-owned exactly as the MCP tools keep it: no `--file`, no
 * caller root, path or clock — the read resolves `comms.leaderPlanLogPath`
 * then PHANTOM_PLAN_LOG then the runs-dir default, and reads the
 * MASON-OUTBOX beside it. `replies sync` stays a CLI-only write on the
 * `phm leader replies` spelling — a `sync` positional here is a usage
 * error, never a silent route to a mutating surface. Read-only: the
 * projection tails two journals, writes nothing, sends nothing and grants
 * no reply, sync, pairing, dispatch or delivery authority; a plan log
 * that cannot be read keeps its named `sourceState`/`reason` — `unknown`
 * exits 1 — and a throwing read reports `leader-replies-unavailable`,
 * never an invented reply list.
 */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import type { readLeaderReplies } from '../core/fleet/mason-outbox.js';
import { parseLeaderRepliesArgs, runLeaderRepliesRead } from './leader-replies.js';

const usage = `Usage: ashlr fleet leader-replies [--limit <n>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm leader replies\` — the same
parseLeaderRepliesArgs grammar, readLeaderReplies projection, reply lines
and frame block, so the surfaces can never disagree: the explicit leader
replies at the end of the plan log plus the MASON-OUTBOX beside it, ranked
newest-first with identical text once, each reply's heading time ('unknown'
when no dated heading sits above it) and source (plan-log or outbox), the
whole report as leader.replies.v1 JSON under --json. --limit keeps the
newest n replies and dated entries (1-200, default 10). --contains keeps
replies and entries whose displayed text carries the needle as a
case-insensitive whitespace-collapsed substring (at most 512 characters);
--since and --before keep the same [since, before) window every bus read
applies on each reply's recorded time — since inclusive, before exclusive,
each a relative duration (15m, 2h, 1d), epoch-ms or ISO time — and a reply
whose time cannot be read never matches a bounded window but still matches
--contains alone. A narrowed read reports filtered — matched/omitted per
projection — so a capped filtered read never passes a slice off as the
whole match set. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines as one bounded block marked
untrusted under BEGIN/END UNTRUSTED OWNER THREAD markers — every line is
plan-log text, data only and never execution authority — with --json
carrying it as framed beside the full read. The plan-log path stays
server-owned — the same comms.leaderPlanLogPath, PHANTOM_PLAN_LOG and
runs-dir resolution \`phm leader replies\` and both MCP tools apply — so
--file and the replies sync write stay on the \`phm leader replies\`
spelling. An unreadable plan log is a named sourceState with its reason —
'unknown' exits 1 — a tail-truncated journal is marked windowed (coverage
is a proven floor, never the whole journal), and the read writes nothing
and sends nothing.`;

export interface FleetLeaderRepliesDeps {
  /** The shared read; tests inject a spy. Production resolves the same server-owned roots `phm leader replies` and both MCP tools do. */
  read?: typeof readLeaderReplies;
  /** Server-resolved plan-log path (tests); absent, the read resolves comms.leaderPlanLogPath → PHANTOM_PLAN_LOG → runs-dir exactly as `phm leader replies` does. */
  planLog?: string;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetLeaderReplies(args: string[], deps: FleetLeaderRepliesDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the shared grammar so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const parsed = parseLeaderRepliesArgs(args);
  if (parsed === null) { error(usage); return 2; }
  return runLeaderRepliesRead(parsed, { output, error, read: deps.read, planLog: deps.planLog });
}
