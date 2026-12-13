/**
 * The shared `leader replies` argv grammar and render behind both CLI
 * spellings — `phm leader replies` (with `replies sync` and `--file`, the
 * only spelling that writes or takes a caller plan-log path) and
 * `ashlr fleet leader-replies` (read-only, server-owned roots) — so the two
 * surfaces can never disagree about what an argv means or what the
 * `leader.replies.v1` report prints. Both run the same
 * `readLeaderReplies` projection `phm leader replies`, GET
 * /api/verse/fleet/runs/leader-replies, `fleet_leader_replies` and
 * `ashlr_comms_leader_replies` serve: the end of the PLAN-LOG plus the
 * MASON-OUTBOX beside it, explicit leader replies ranked newest-first with
 * identical text once, the dated plan-log `entries` carrying the stable ids
 * `replies sync` posts under, `sourceState`/`reason`/`windowed` honesty and
 * the `filtered` matched/omitted pair when --contains/--since/--before
 * narrow the read.
 *
 * The grammar is the one `runLeaderCli`'s replies branch always applied,
 * kept verbatim: `--json` is taken first wherever it sits, the `sync`
 * positional is claimed only when the caller allows it, each named value
 * flag consumes the token after it (a missing or `--`-looking value is a
 * usage error that leaves the flag behind), and anything left over — a
 * stray positional, a duplicated flag, a `--file`/`sync` on a spelling that
 * refuses it — is a usage error together with an unusable --limit (1-200),
 * --frame outside the session CLIs or an invalid filter value. The filter
 * rules are the shared ones every bus read applies: `leaderRepliesContains`
 * for --contains (bounded, case-insensitive, whitespace-collapsed) and
 * `parseSince` for --since/--before (the [since, before) window on each
 * reply's recorded time — a reply whose time cannot be read never matches a
 * bounded window).
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import {
  leaderRepliesContains, readLeaderReplies, replyLine,
  type LeaderRepliesFilter,
} from '../core/fleet/mason-outbox.js';
import { loadConfigReadOnly } from '../core/config.js';

export interface LeaderRepliesCliArgs {
  json: boolean;
  /** The leading `sync` positional — only ever true when the caller allowed it (the `phm leader replies` spelling). */
  sync: boolean;
  /** The validated --limit (1-200); null when the flag is absent — the read applies its own default of 10. */
  limit: number | null;
  /** The validated --file plan-log path; only ever set when the caller allowed it — the fleet spelling keeps the path server-owned. */
  file: string | null;
  /** The validated --contains/--since/--before filter; absent when no filter flag was given. */
  filter?: LeaderRepliesFilter;
  /** The validated --frame target; absent when the flag was not given. */
  frame?: BusCli;
}

export interface LeaderRepliesParseOptions {
  /** Accept `--file <path>` — the `phm leader replies` spelling only; the fleet spelling never claims the token, so it stays a usage error there. */
  allowFile?: boolean;
  /** Accept the leading `sync` positional — the `phm leader replies` spelling only; `replies sync` is a CLI-only write the fleet surface refuses. */
  allowSync?: boolean;
}

/**
 * The `leader replies` argument grammar both spellings share. Answers the
 * validated read options (limit, optional file, filter, frame, json, sync);
 * null is the usage refusal — every malformed argv `phm leader replies`
 * ever rejected, plus `--file`/`sync` on a spelling that did not allow
 * them.
 */
export function parseLeaderRepliesArgs(args: string[], opts: LeaderRepliesParseOptions = {}): LeaderRepliesCliArgs | null {
  const rest = [...args];
  const takeFlag = (name: string): boolean => {
    const i = rest.indexOf(name);
    if (i < 0) return false;
    rest.splice(i, 1);
    return true;
  };
  const takeOption = (name: string): string | null | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) return null;
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return undefined;
    rest.splice(i, 2);
    return value;
  };
  const json = takeFlag('--json');
  const sync = opts.allowSync === true && rest[0] === 'sync' ? (rest.shift(), true) : false;
  const limit = takeOption('--limit');
  const file = opts.allowFile === true ? takeOption('--file') : null;
  const contains = takeOption('--contains');
  const since = takeOption('--since');
  const before = takeOption('--before');
  const frameOpt = takeOption('--frame');
  // The same --frame rule every owner-thread read applies: one of the
  // session CLIs; a missing or unknown value is a usage error. `sync`
  // writes, so it takes no frame and no read filters.
  const frame = frameOpt !== null && frameOpt !== undefined && (BUS_CLIS as readonly string[]).includes(frameOpt) ? frameOpt as BusCli : undefined;
  if (rest.length > 0 || file === undefined || (sync && file !== null) || limit === undefined ||
      contains === undefined || since === undefined || before === undefined ||
      (sync && (limit !== null || contains !== null || since !== null || before !== null || frameOpt !== null)) ||
      frameOpt === undefined || (frameOpt !== null && frame === undefined) ||
      (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200))) {
    return null;
  }
  // The read filters are the same rules every bus read applies: --contains
  // a bounded case-insensitive substring of each reply's displayed text,
  // --since/--before the [since, before) window on the reply's recorded
  // time — a reply whose time cannot be read never matches a bounded
  // window. An invalid value is a usage error, never a silent drop.
  let filter: LeaderRepliesFilter | undefined;
  if (contains !== null || since !== null || before !== null) {
    const needle = leaderRepliesContains(contains ?? undefined);
    const sinceMs = since === null ? undefined : parseSince(since);
    const beforeMs = before === null ? undefined : parseSince(before);
    if (needle === null || sinceMs === null || beforeMs === null) return null;
    filter = {
      ...(needle === undefined ? {} : { contains: needle }),
      ...(sinceMs === undefined ? {} : { sinceMs }),
      ...(beforeMs === undefined ? {} : { beforeMs }),
    };
  }
  return {
    json, sync,
    limit: limit === null ? null : Number(limit),
    file,
    ...(filter === undefined ? {} : { filter }),
    ...(frame === undefined ? {} : { frame }),
  };
}

export interface LeaderRepliesIo {
  output: (text: string) => void;
  error: (text: string) => void;
  /** The shared read; tests inject a spy. Production resolves the same server-owned roots both spellings do. */
  read?: typeof readLeaderReplies;
  /** Server-resolved plan-log path (tests); absent, the read resolves `comms.leaderPlanLogPath` → PHANTOM_PLAN_LOG → runs-dir exactly as `phm leader replies` does. */
  planLog?: string;
}

/**
 * The read half both spellings run: resolve the plan-log path server-side,
 * call `readLeaderReplies`, then print the reply lines (or the framed
 * untrusted block, or the `leader.replies.v1` JSON). `--frame` prints the
 * same lines as one bounded block marked untrusted under the shared OWNER
 * THREAD markers — every line is plan-log text — with `--json` carrying it
 * as `framed` beside the full report. Exit 1 when the plan log's
 * `sourceState` is `unknown` or the read throws; the catch reports
 * `leader-replies-unavailable`, never an invented reply list.
 */
export async function runLeaderRepliesRead(parsed: LeaderRepliesCliArgs, io: LeaderRepliesIo): Promise<number> {
  try {
    const planLog = io.planLog ?? loadConfigReadOnly().comms?.leaderPlanLogPath;
    const result = await (io.read ?? readLeaderReplies)({
      limit: parsed.limit ?? 10,
      // Absent keys stay absent — a fleet read never carries a caller file,
      // path or filter key the MCP adapter would refuse.
      ...(parsed.file === null ? {} : { file: parsed.file }),
      ...(planLog === undefined ? {} : { planLog }),
      ...(parsed.filter === undefined ? {} : { filter: parsed.filter }),
    });
    if (parsed.frame !== undefined) {
      const framed = frameOwnerThread(parsed.frame, result.entries.length === 0 ? [result.reason || 'No replies yet.'] : result.entries.map(replyLine));
      io.output(parsed.json ? JSON.stringify({ ...result, framed }) : framed);
      return result.sourceState === 'unknown' ? 1 : 0;
    }
    io.output(parsed.json ? JSON.stringify(result) : result.entries.map(replyLine).join('\n') || result.reason || 'No replies yet.');
    return result.sourceState === 'unknown' ? 1 : 0;
  } catch {
    io.error(parsed.json ? JSON.stringify({ error: 'leader-replies-unavailable' }) : 'Leader replies are unavailable.');
    return 1;
  }
}

/**
 * `phm leader replies sync` — the CLI-only write both spellings keep off
 * the fleet surface: copy new dated **Reply for Mason** blocks from the
 * plan log into the Leader thread through `syncLeaderReplies`. Takes only
 * `--json` (the parser refuses every read flag on sync); exit 1 when the
 * source is unknown or any reply's post outcome is uncertain.
 */
export async function runLeaderRepliesSync(parsed: LeaderRepliesCliArgs, io: LeaderRepliesIo): Promise<number> {
  try {
    const planLog = io.planLog ?? loadConfigReadOnly().comms?.leaderPlanLogPath;
    const { syncLeaderReplies } = await import('../core/vision/leader-thread.js');
    const result = await syncLeaderReplies(planLog);
    io.output(parsed.json ? JSON.stringify(result) : `${result.posted.length} replies posted; ${result.skipped.length} skipped. Source: ${result.sourceState}. Uncertain: ${result.unknown.length}.${result.windowed ? ' Plan-log tail truncated — older replies may sit unposted.' : ''}`);
    return result.sourceState === 'unknown' || result.unknown.length ? 1 : 0;
  } catch {
    io.error(parsed.json ? JSON.stringify({ error: 'leader-replies-unavailable' }) : 'Leader replies are unavailable.');
    return 1;
  }
}
