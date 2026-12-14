/**
 * `phm leader thread [--since <hours|time>] [--before <hours|time>] [--limit <n>] [--from <who>] [--channel <name>] [--contains <text>] [--json|--text]`:
 * the whole Leader conversation (MASON-INBOX, MASON-OUTBOX and PLAN-LOG
 * "Reply for Mason") as one list, oldest first. Read-only. Logic lives in
 * core/fleet/leader-thread-merge.ts.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import {
  LEADER_THREAD_FROM, leaderThreadLines, parseThreadFilters, parseThreadWindow,
  type LeaderThreadOptions, type LeaderThreadRead,
} from '../core/fleet/leader-thread-merge.js';

export const LEADER_THREAD_USAGE = `Usage: phm leader thread [--since <hours|time>] [--before <hours|time>] [--limit <n>] [--from <${LEADER_THREAD_FROM.join('|')}>] [--channel <name>] [--contains <text>] [--frame <cli>] [--json|--text]`;

export interface LeaderThreadCliArgs {
  /** The validated read options `readLeaderThread` takes: the
   * --since/--before/--limit window plus the --from/--channel/--contains
   * view filters. */
  read: LeaderThreadOptions;
  json: boolean;
  frame?: BusCli;
  /** True when a view filter narrowed the read — the empty-page message
   * says "matching the filters" instead of naming the window bound. */
  viewFiltered: boolean;
  /** The raw --since/--before spellings, for the empty-window message. */
  rawSince?: string;
  rawBefore?: string;
}

/**
 * The `phm leader thread` argument grammar `ashlr fleet leader-thread`
 * shares verbatim, so the two spellings can never disagree about what an
 * argv means: --json/--text are taken first wherever they sit, each named
 * value flag consumes the token after it, and anything left over — a
 * stray positional, a duplicated flag, a flag-looking value the named
 * reads never claimed — is a usage error together with an unusable
 * window, filter, --json+-text pair or --frame outside the session CLIs.
 * Answers the validated read options plus the output switches; null is
 * the usage refusal.
 */
export function parseLeaderThreadArgs(args: string[]): LeaderThreadCliArgs | null {
  const rest = [...args];
  const take = (name: string): boolean => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const json = take('--json');
  const text = take('--text');
  const value = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1] ?? '';
    rest.splice(i, 2);
    return v;
  };
  const rawSince = value('--since');
  const beforeRaw = value('--before');
  const limitRaw = value('--limit');
  const fromRaw = value('--from');
  const channelRaw = value('--channel');
  const containsRaw = value('--contains');
  const frameRaw = value('--frame');
  const opts = parseThreadWindow(rawSince, limitRaw, beforeRaw);
  const filters = parseThreadFilters({ from: fromRaw, channel: channelRaw, contains: containsRaw });
  // The same --frame rule every owner-thread read applies: one of the
  // session CLIs; a missing or unknown value is a usage error.
  const frame = frameRaw !== undefined && (BUS_CLIS as readonly string[]).includes(frameRaw) ? frameRaw as BusCli : undefined;
  if (rest.length > 0 || opts === null || filters === null || (json && text) ||
      (frameRaw !== undefined && frame === undefined)) {
    return null;
  }
  return {
    read: { ...opts, ...filters },
    json,
    ...(frame === undefined ? {} : { frame }),
    viewFiltered: fromRaw !== undefined || channelRaw !== undefined || containsRaw !== undefined,
    ...(rawSince === undefined ? {} : { rawSince }),
    ...(beforeRaw === undefined ? {} : { rawBefore: beforeRaw }),
  };
}

/** `args` is what follows `thread`. Plain lines by default; `--json` prints the typed LeaderThreadRead. */
export async function runLeaderThreadCli(args: string[]): Promise<number> {
  const parsed = parseLeaderThreadArgs(args);
  if (parsed === null) {
    console.error(LEADER_THREAD_USAGE);
    return 2;
  }
  const { readLeaderThread } = await import('../core/fleet/leader-thread-merge.js');
  const read: LeaderThreadRead = await readLeaderThread(parsed.read);
  // --frame prints the same lines as one bounded block marked untrusted —
  // every entry is channel-relayed conversation text — with --json carrying
  // it as `framed` beside the full read, the same discipline `phm comms
  // thread` applies under the shared OWNER THREAD markers.
  const lines = leaderThreadLines(read, parsed.rawSince, parsed.rawBefore, parsed.viewFiltered);
  if (parsed.frame !== undefined) {
    const framed = frameOwnerThread(parsed.frame, lines.flatMap(line => line.split('\n')));
    console.log(parsed.json ? JSON.stringify({ ...read, framed }, null, 2) : framed);
    return 0;
  }
  if (parsed.json) { console.log(JSON.stringify(read, null, 2)); return 0; }
  for (const line of lines) console.log(line);
  return 0;
}
