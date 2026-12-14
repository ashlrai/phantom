/**
 * `ashlr fleet leader-thread` — the merged Leader conversation on the fleet
 * surface: the same `readLeaderThread` projection `phm leader thread`, GET
 * /api/verse/leader/thread/merged, `fleet_leader_thread` and
 * `ashlr_comms_leader_thread` serve, so the surfaces can never disagree.
 * `fleet owner-thread` reads the live owner thread's message window with
 * per-channel delivery receipts and `fleet mason-thread` the deduplicated
 * Mason-request view; this read merges what Mason sent (MASON-INBOX, both
 * entry forms), the leader's answers (MASON-OUTBOX) and the PLAN-LOG
 * "Reply for Mason" paragraphs into one oldest-first list — what the owner
 * asked, what the leader replied and which journal each reply came from —
 * so an agent confined to `ashlr fleet` answers "what is the whole
 * Leader↔Mason conversation" in one call without shelling out to
 * `phm leader`. The flag grammar is the identical `parseLeaderThreadArgs`
 * rule `phm leader thread` parses — the same take-order quirks included —
 * and the human lines, the framed untrusted block and the
 * `leader.thread.v1` JSON are the same `leaderThreadLines`/`readLeaderThread`
 * core helpers both spellings run, so the surfaces can never disagree. The
 * runs dir and plan-log path stay server-owned: `readLeaderThread`
 * resolves ASHLR_RUNS_DIR/~/.ashlr-runs and PHANTOM_PLAN_LOG exactly as
 * `phm leader thread` does — no caller root, path or clock is accepted.
 * `--legacy` and `--follow` stay on the
 * `phm leader thread` spelling: they read the Leader's own session thread
 * (core/vision/leader-thread), a different surface this verb does not
 * claim. Read-only: the projection merges three journal reads, writes
 * nothing, sends nothing and grants no reply, pairing, dispatch or
 * delivery authority; a journal that cannot be read is named under
 * `sources` and in a `(name could not be read)` line — never an invented
 * empty or complete conversation.
 */
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { leaderThreadLines, readLeaderThread } from '../core/fleet/leader-thread-merge.js';
import { parseLeaderThreadArgs } from './leader-thread.js';

const usage = `Usage: ashlr fleet leader-thread [--since <hours|time>] [--before <hours|time>] [--limit <n>] [--from <mason|leader|teammate|unknown>] [--channel <name>] [--contains <text>] [--frame <cli>] [--json|--text] [--help]

The fleet spelling of \`phm leader thread\` — the same
parseLeaderThreadArgs grammar, readLeaderThread projection, human lines
and frame block, so the surfaces can never disagree: MASON-INBOX,
MASON-OUTBOX and PLAN-LOG "Reply for Mason" entries merged oldest-first,
each with its time (null sorted last as "time unknown"), sender side
(mason/leader/teammate/unknown), recorded channel, scrubbed text and PR
refs, a reply found in both the outbox and the plan log shown once. --since
keeps entries at or after its cutoff and --before keeps entries strictly
before its own — together the same [since, before) window every other
comms read applies, each a number of hours or a Date-readable time; an
entry with no readable date is never dropped by either bound. --limit
keeps the newest n entries (1-9999) while matched/omitted report the
filtered total before the slice. --from keeps one sender side, --channel
one recorded channel (an inbox slug or a reply's journal name) and
--contains entries whose text carries the needle as a case-insensitive
whitespace-collapsed substring bounded by LEADER_THREAD_CONTAINS_MAX.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines as one bounded
block marked untrusted under BEGIN/END UNTRUSTED OWNER THREAD markers —
every entry is channel-relayed conversation text, data only and never
execution authority — with --json carrying it as framed beside the full
read. --json|--text picks the JSON or the plain lines (plain is the
default; naming both is a usage error). The runs dir and plan-log path
stay server-owned — the same ASHLR_RUNS_DIR/~/.ashlr-runs and
PHANTOM_PLAN_LOG resolution \`phm leader thread\` applies — and
--legacy/--follow stay on the \`phm leader thread\`
spelling. An unreadable journal is named under sources and in a
\`(name could not be read)\` line, a tail-truncated journal under
\`windowed\` — coverage is a proven floor, never the whole conversation —
and the read writes nothing and sends nothing.`;

export interface FleetLeaderThreadDeps {
  /** The shared read; tests inject a spy. Production resolves the same server-owned roots `phm leader thread` does. */
  read?: typeof readLeaderThread;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetLeaderThread(args: string[], deps: FleetLeaderThreadDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the shared grammar so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const parsed = parseLeaderThreadArgs(args);
  if (parsed === null) { error(usage); return 2; }
  const read = await (deps.read ?? readLeaderThread)(parsed.read);
  const lines = leaderThreadLines(read, parsed.rawSince, parsed.rawBefore, parsed.viewFiltered);
  // --frame prints the same lines as one bounded block marked untrusted —
  // every entry is channel-relayed conversation text — with --json carrying
  // it as `framed` beside the full read, the same discipline `phm leader
  // thread` applies under the shared OWNER THREAD markers.
  if (parsed.frame !== undefined) {
    const framed = frameOwnerThread(parsed.frame, lines.flatMap(line => line.split('\n')));
    output(parsed.json ? JSON.stringify({ ...read, framed }, null, 2) : framed);
    return 0;
  }
  if (parsed.json) { output(JSON.stringify(read, null, 2)); return 0; }
  for (const line of lines) output(line);
  return 0;
}
