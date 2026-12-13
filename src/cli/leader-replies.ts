/**
 * `phm leader replies [--json] [--limit <n>] [--file <path>] [--contains <text>] [--since <t>] [--before <t>] [--frame <cli>]` —
 * the ranked "what the leader last told Mason" read — and
 * `phm leader replies sync [--json]`, the CLI-only write that copies new
 * dated plan-log replies into the Leader thread. The read logic lives in
 * core/fleet/mason-outbox.ts (`readLeaderReplies`); this module holds the
 * argv grammar and the human lines both spellings share, so `phm leader
 * replies` and `ashlr fleet leader-replies` can never disagree about what
 * an argv means or what a reply line looks like. The fleet spelling parses
 * through the same `parseLeaderRepliesArgs` with `allowSync`/`allowFile`
 * off: `sync` writes and `--file` retargets the journal, so both stay on
 * the `phm` spelling where the plan-log path resolves server-side.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import {
  leaderRepliesContains, replyLine,
  type LeaderRepliesFilter, type LeaderRepliesV1,
} from '../core/fleet/mason-outbox.js';

export interface LeaderRepliesCliArgs {
  json: boolean;
  /** `replies sync` — the write; only a caller that passed `allowSync` can parse it. */
  sync: boolean;
  /** The `--file PATH` journal override; present only when the caller passed `allowFile` and a value parsed. */
  file?: string;
  /** The validated `--limit` (1–200) or the default 10. */
  limit: number;
  /** The validated --contains/--since/--before filter; absent when no filter flag was given. */
  filter?: LeaderRepliesFilter;
  frame?: BusCli;
}

export interface LeaderRepliesCliGrammar {
  /** Accept `replies sync` — only the `phm leader replies` spelling does; the fleet read refuses it. */
  allowSync?: boolean;
  /** Accept `--file PATH` — only the `phm leader replies` spelling does; the fleet read keeps the plan-log path server-owned. */
  allowFile?: boolean;
}

/**
 * The `phm leader replies` argument grammar `ashlr fleet leader-replies`
 * shares verbatim, so the two spellings can never disagree about what an
 * argv means: --json is taken first wherever it sits, `sync` is recognized
 * only as the first remaining token and only when the caller allows it,
 * each named value flag consumes the token after it, and anything left
 * over — a stray positional, a duplicated flag, a flag-looking value the
 * named reads never claimed, a refused `--file`/`sync` — is a usage error
 * together with an unusable --limit, --frame outside the session CLIs or
 * a --contains/--since/--before value the shared validators reject. The
 * read filters are the same rules every bus read applies: --contains a
 * bounded case-insensitive substring of each reply's displayed text,
 * --since/--before the [since, before) window on the reply's recorded
 * time — a reply whose time cannot be read never matches a bounded
 * window. `sync` writes, so it takes no --file and no read filters.
 * Answers the validated read options plus the output switches; null is
 * the usage refusal.
 */
export function parseLeaderRepliesArgs(args: string[], grammar: LeaderRepliesCliGrammar = {}): LeaderRepliesCliArgs | null {
  const rest = [...args];
  const take = (name: string): boolean => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const value = (name: string): string | null | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) return null;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) return undefined;
    rest.splice(i, 2);
    return v;
  };
  const json = take('--json');
  const sync = grammar.allowSync === true && rest[0] === 'sync';
  if (sync) rest.shift();
  const limit = value('--limit');
  const file = grammar.allowFile === true ? value('--file') : null;
  const contains = value('--contains');
  const since = value('--since');
  const before = value('--before');
  const frameOpt = value('--frame');
  // The same --frame rule `phm comms thread` applies: one of the session
  // CLIs; a missing or unknown value is a usage error.
  const frame = frameOpt !== null && frameOpt !== undefined && (BUS_CLIS as readonly string[]).includes(frameOpt) ? frameOpt as BusCli : undefined;
  if (rest.length > 0 || file === undefined || (sync && file !== null) || limit === undefined ||
      contains === undefined || since === undefined || before === undefined ||
      (sync && (limit !== null || contains !== null || since !== null || before !== null || frameOpt !== null)) ||
      frameOpt === undefined || (frameOpt !== null && frame === undefined) ||
      (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200))) {
    return null;
  }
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
    json,
    sync,
    ...(file === null || file === undefined ? {} : { file }),
    limit: limit === null ? 10 : Number(limit),
    ...(filter === undefined ? {} : { filter }),
    ...(frame === undefined ? {} : { frame }),
  };
}

/**
 * The one human line per dated plan-log reply `phm leader replies` and
 * `ashlr fleet leader-replies` print — newest first — or the read's own
 * reason line when the journal answered nothing. The plain output joins
 * these lines; `--frame` wraps the same lines as one bounded untrusted
 * block, so both spellings render identical bytes.
 */
export function leaderRepliesLines(result: LeaderRepliesV1): string[] {
  return result.entries.length === 0 ? [result.reason || 'No replies yet.'] : result.entries.map(replyLine);
}
