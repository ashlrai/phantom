/**
 * `ashlr fleet leader-replies` — the ranked "what the leader last told
 * Mason" read on the fleet surface: the same `readLeaderReplies`
 * projection `phm leader replies`, GET `/api/verse/fleet/runs/leader-replies`,
 * `fleet_leader_replies` and `ashlr_comms_leader_replies` serve, so the
 * surfaces can never disagree. `fleet leader-thread` merges all three
 * journals oldest-first into the whole Leader↔Mason conversation and
 * `fleet mason-thread` answers the deduplicated Mason-request view; this
 * read answers "what are the leader's newest replies, which journal each
 * came from and is either journal's tail truncated" in one call — the
 * newest-first replies merged from the PLAN-LOG tail and the
 * MASON-OUTBOX beside it (identical text once, each capped at
 * LEADER_REPLY_MAX_CHARS) plus the dated plan-log entries with their
 * stable `plan-` ids `phm leader replies sync` posts under, so an agent
 * confined to `ashlr fleet` reads the same digest the desktop Home card,
 * the phone Home card and both MCP tools show without shelling out to
 * `phm leader`. The flag grammar is the identical `parseLeaderRepliesArgs`
 * rule `phm leader replies` parses — the same take-order quirks
 * included — minus `--file` and `sync`, which stay on the `phm`
 * spelling: `sync` writes and `--file` retargets the journal, so the
 * plan-log path resolves server-side exactly as the CLI does
 * (`comms.leaderPlanLogPath` → PHANTOM_PLAN_LOG → the runs-dir default)
 * and no caller file, path, root or clock is accepted. The human lines
 * and the `leader.replies.v1` JSON are the same `leaderRepliesLines`/
 * `readLeaderReplies` core helpers both spellings run. `--frame <cli>`
 * prints the same reply lines as one bounded untrusted block under the
 * shared OWNER THREAD markers with `--json` carrying it as `framed`.
 * `sourceState` names the plan log healthy/missing/unknown — an
 * unreadable plan log is a named state with its reason, never an
 * invented empty — `windowed` names a journal whose tail bound cut older
 * replies (coverage is a proven floor, never the whole journal) and
 * `filtered` reports matched/omitted per projection when a filter
 * narrowed the read. Read-only: the projection tails two journals,
 * writes nothing, sends nothing and grants no reply, sync, pairing,
 * dispatch or delivery authority; `unknown` exits 1 like the `phm`
 * spelling.
 */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { loadConfigReadOnly } from '../core/config.js';
import { readLeaderReplies } from '../core/fleet/mason-outbox.js';
import { leaderRepliesLines, parseLeaderRepliesArgs } from './leader-replies.js';

const usage = `Usage: ashlr fleet leader-replies [--limit <n>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm leader replies\` — the same
parseLeaderRepliesArgs grammar, readLeaderReplies projection, human
lines and frame block, so the surfaces can never disagree: the
newest-first replies merged from the PLAN-LOG tail and the
MASON-OUTBOX beside it (identical text once, each capped at 1,200
chars) plus the dated plan-log entries with their stable plan- ids.
--limit keeps the newest n replies and entries (1-200, default 10);
--contains keeps replies and entries whose own displayed text carries
the needle as a case-insensitive substring bounded by
LEADER_REPLIES_CONTAINS_MAX; --since/--before keep replies whose
recorded time lands inside the same [since, before) window every comms
read applies — since inclusive, before exclusive, a reply whose time
cannot be read proving no membership. A narrowed read reports
filtered matched/omitted per projection. --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded block marked untrusted under
BEGIN/END UNTRUSTED OWNER THREAD markers — every line is plan-log text,
data only and never execution authority — with --json carrying it as
framed beside the full report. sourceState names the plan log
healthy/missing/unknown and windowed names a tail-truncated journal —
coverage is a proven floor, never the whole journal — and an
unreadable plan log exits 1 like the \`phm\` spelling. The plan-log
path stays server-owned — the same comms.leaderPlanLogPath →
PHANTOM_PLAN_LOG → runs-dir resolution \`phm leader replies\` applies —
and --file PATH and \`replies sync\` stay on the \`phm leader
replies\` spelling: the read writes nothing, sends nothing and grants
no reply, sync, pairing, dispatch or delivery authority.`;

export interface FleetLeaderRepliesDeps {
  /** The shared read; tests inject a spy. Production resolves the same server-owned plan-log path `phm leader replies` does. */
  read?: typeof readLeaderReplies;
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
  // allowSync/allowFile stay off: `replies sync` writes and `--file`
  // retargets the journal, so both remain `phm leader replies`-only and
  // arrive here as stray tokens — a usage error, never a silent route.
  const parsed = parseLeaderRepliesArgs(args);
  if (parsed === null) { error(usage); return 2; }
  try {
    const planLog = loadConfigReadOnly().comms?.leaderPlanLogPath;
    const result = await (deps.read ?? readLeaderReplies)({
      limit: parsed.limit,
      ...(planLog === undefined ? {} : { planLog }),
      ...(parsed.filter === undefined ? {} : { filter: parsed.filter }),
    });
    // --frame prints the same reply lines as one bounded block marked
    // untrusted — every line is plan-log text — with --json carrying it
    // as `framed` beside the full report, the same discipline `phm leader
    // replies` applies under the shared OWNER THREAD markers.
    if (parsed.frame !== undefined) {
      const framed = frameOwnerThread(parsed.frame, leaderRepliesLines(result));
      output(parsed.json ? JSON.stringify({ ...result, framed }) : framed);
      return result.sourceState === 'unknown' ? 1 : 0;
    }
    output(parsed.json ? JSON.stringify(result) : leaderRepliesLines(result).join('\n'));
    return result.sourceState === 'unknown' ? 1 : 0;
  } catch {
    error(parsed.json ? JSON.stringify({ error: 'leader-replies-unavailable' }) : 'Leader replies are unavailable.');
    return 1;
  }
}
