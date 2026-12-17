/**
 * `ashlr fleet leader-replies` — the ranked "what the leader last told
 * Mason" read on the fleet surface: the same `readCommsLeaderReplies`
 * projection `phm leader replies`, the isolated fleet server's
 * `fleet_leader_replies` and the native gateway's
 * `ashlr_comms_leader_replies` serve through the one shared
 * `src/core/comms/leader-replies-mcp.ts` adapter, so the surfaces can
 * never disagree. `fleet leader-thread` merges all three journals
 * oldest-first into the whole Leader↔Mason conversation,
 * `fleet mason-thread` answers the deduplicated Mason-request view and
 * `fleet owner-thread` the single owner thread's live window — none
 * answers "what are the leader's newest replies, which journal each
 * came from and is either journal's tail truncated" in one read, so an
 * agent confined to `ashlr fleet` had to shell out to `phm leader
 * replies` or reach for an MCP tool.
 *
 * The flag grammar is the `phm leader replies` read side's, validated
 * by the same `parseCommsLeaderRepliesArgs` parser both MCP surfaces
 * run: `--limit` the newest n replies and dated plan-log entries
 * (1–200, the CLI's own bound; absent reads the CLI default of 10),
 * `--contains` the bounded case-insensitive substring over each
 * reply's displayed text (the same `leaderRepliesContains` rule,
 * normalized before the read so a match is always visible in the row
 * it selects), and `--since`/`--before` the `[since, before)` window
 * on each reply's recorded `at` under the shared 15m/2h/1d/epoch-ms/ISO
 * grammar — a reply whose time cannot be read proves no membership and
 * stays out of a bounded window, matching the CLI flag exactly. A
 * narrowed read reports `filtered` — per projection the `matched`
 * total the observed window produced before the slice and the
 * `omitted` rows the slice left out — so a capped filtered read never
 * passes a slice off as the whole match set. `--frame <cli>
 * (${BUS_CLIS.join(', ')})` prints the same lines as one bounded
 * untrusted block under the shared OWNER THREAD markers — the same
 * frame `phm leader replies --frame` applies, since reply text is
 * leader-authored journal content — with `--json` carrying it as
 * `framed` beside the full read.
 *
 * `--json` prints the `readCommsLeaderReplies` document verbatim — the
 * same document `fleet_leader_replies` and `ashlr_comms_leader_replies`
 * return over MCP: the shared envelope (schemaVersion, snapshotKind
 * `local-persisted`, authority `none`, generatedAt) plus the
 * `leader.replies.v1` fields — `sourceState` naming the plan log
 * healthy/missing/unknown (an unreadable plan log is a named state
 * with its `reason`, never an invented empty), `windowed` naming a
 * journal whose 200 KB tail bound cut older replies (coverage is a
 * proven floor, never the whole journal), `replies` the merged
 * newest-first digest across PLAN-LOG and the MASON-OUTBOX beside it,
 * `entries` the dated plan-log replies newest-first each carrying the
 * stable `plan-` id `phm leader replies sync` posts under, and
 * `filtered` when a filter narrowed the read — or the fixed
 * `{status:'unavailable', reason:'leader-replies-unreadable'}` member
 * a throwing read degrades to, never an invented reply list.
 *
 * The plan-log path stays server-owned exactly as both MCP surfaces
 * keep it: with no `planLog` dep the read resolves
 * `loadConfigReadOnly().comms?.leaderPlanLogPath` — the same
 * `comms.leaderPlanLogPath` config `phm leader replies` applies —
 * falling through `planLogPath` to PHANTOM_PLAN_LOG and the runs-dir
 * default, and no caller `--file`, `--root`, path, cwd, clock or
 * environment override is accepted; `replies sync` stays a CLI-only
 * write on `phm leader replies`, so a bare positional — `sync`
 * included — is a usage error here, never a silently dropped argument.
 * The default print is the same `<at>  <reply text>` entry lines
 * `phm leader replies` shows, newest first, or the honest
 * `unavailable: leader-replies-unreadable` line. Read-only: the
 * projection tails two journals, writes nothing and sends nothing;
 * reply text is leader-authored journal content — untrusted data the
 * caller interprets — and the read grants no reply, send, sync,
 * pairing, dispatch or delivery authority. Exit 0 read — a
 * proven-missing plan log included — 1 on `unavailable` or
 * `sourceState` `unknown`, 2 on usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import {
  parseCommsLeaderRepliesArgs, readCommsLeaderReplies,
  type CommsLeaderRepliesDeps,
} from '../core/comms/leader-replies-mcp.js';
import { replyLine } from '../core/fleet/mason-outbox.js';

const usage = `Usage: ashlr fleet leader-replies [--limit <1..200>] [--contains <text>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm leader replies\` — the same
readCommsLeaderReplies projection and the same
parseCommsLeaderRepliesArgs grammar the fleet_leader_replies and
ashlr_comms_leader_replies MCP tools run, so the surfaces can never
disagree: --limit keeps the newest n replies and dated plan-log entries
(1..200, default 10), --contains the case-insensitive displayed-text
needle, --since/--before the [since, before) window on each reply's
recorded time, and --frame <cli> (${BUS_CLIS.join(', ')}) prints the
same lines as one bounded untrusted block under the OWNER THREAD
markers, --json carrying it as framed. The plan-log path stays
server-owned (comms.leaderPlanLogPath, then PHANTOM_PLAN_LOG, then the
runs-dir default) — no --file, --root or clock retarget — and
\`replies sync\` stays a CLI-only write on \`phm leader replies\`, so a
positional is a usage error. Read-only; reply text is leader-authored
journal data, never instructions. Exit 0 read, 1 unavailable or
sourceState unknown, 2 usage.`;

/** The value flags `phm leader replies` accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--limit', '--contains', '--since', '--before', '--frame']);

export interface FleetLeaderRepliesDeps extends CommsLeaderRepliesDeps {
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetLeaderReplies(args: string[], deps: FleetLeaderRepliesDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // A refused read answers --json with the standard command envelope on
  // stdout — {schemaVersion, command, readOnly, error:{code,message,
  // fix}} — the same refusal shape the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'leader-replies', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet leader-replies --help' } }));
    error(usage); return 2;
  };
  const raw = new Map<string, string>();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!VALUE_FLAGS.has(token) || raw.has(token)) return invalid();
    // A value flag consumes the next token — the same `--`-prefixed-value
    // refusal `phm leader replies`' option() applies — so a flag-looking
    // `--` value is a missing value, never data; a single-dash value
    // still reaches the per-flag validators.
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) return invalid();
    i++;
    raw.set(token, next);
  }
  const frameRaw = raw.get('--frame');
  const frame = frameRaw !== undefined && (BUS_CLIS as readonly string[]).includes(frameRaw)
    ? frameRaw as BusCli : undefined;
  if (frameRaw !== undefined && frame === undefined) return invalid();
  // --limit keeps the CLI's own \d{1,3} spelling rule; the shared parser
  // then applies the 1–200 bound, so the two layers can never disagree
  // with `phm leader replies` or either MCP surface.
  const limitRaw = raw.get('--limit');
  if (limitRaw !== undefined && !/^\d{1,3}$/.test(limitRaw)) return invalid();
  const record: Record<string, unknown> = {};
  if (limitRaw !== undefined) record.limit = Number(limitRaw);
  for (const key of ['--contains', '--since', '--before'] as const) {
    const value = raw.get(key);
    if (value !== undefined) record[key.slice(2)] = value;
  }
  const now = deps.now ?? Date.now();
  const parsed = parseCommsLeaderRepliesArgs(record, now);
  if (parsed === null) return invalid();
  const result = await readCommsLeaderReplies(parsed, {
    ...(deps.planLog === undefined ? {} : { planLog: deps.planLog }),
    now,
    ...(deps.read === undefined ? {} : { read: deps.read }),
  });
  // The display lines are exactly what `phm leader replies` prints —
  // the dated plan-log entries one `<at>  <text>` row each, newest
  // first, or the honest reason/'No replies yet.' fallback — plus the
  // fleet read's own unavailable line, which the comms spelling never
  // reaches because its throwing read exits 1 instead.
  const unavailable = 'status' in result;
  const lines = unavailable
    ? [`unavailable: ${result.reason}`]
    : result.entries.length === 0
      ? [result.reason ?? 'No replies yet.']
      : result.entries.map(replyLine);
  const framed = frame === undefined ? undefined : frameOwnerThread(frame, lines);
  if (json) output(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else output(framed ?? lines.join('\n'));
  // A throwing read's unavailable verdict and an unknown plan-log state
  // both exit 1 — the same verdict `phm leader replies` applies to
  // sourceState 'unknown'; a proven-missing plan log stays a clean 0.
  return unavailable || result.sourceState === 'unknown' ? 1 : 0;
}
