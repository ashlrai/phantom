/**
 * `fleet_forum` MCP adapter: the fleet forum board's read ops — the same
 * `handleForumTool` reads `phm forum channels|read|commitments` and the
 * native `ashlr_forum` tool serve. The forum is the fleet's durable
 * coordination board — posts, threads, proposals, review requests,
 * blockers and commitments, where a `forum.mention` wake is the only
 * bus-side trace that someone pulled an agent into a thread — and every
 * other surface already reads it: the `phm forum` CLI, the native
 * gateway, GET /api/verse/forum, the unified inbox's `forum` source and
 * the work-mine digest's forum section. `fleet_agent_work`'s description
 * advertises that forum section and `fleet_comms_inbox`'s forum items
 * name `phm forum` act commands, yet the isolated phantom-fleet server —
 * the MCP surface fleet agents actually connect to — had no forum read
 * at all, so an agent told it was mentioned in a thread or owes a
 * commitment had to shell out to `phm forum` for the board itself.
 *
 * `op` is required and takes the same three read ops the other surfaces
 * share: `channels` lists the five channel summaries, `read` pages posts
 * newest `limit` (1–100, default 50) and `commitments` lists the open
 * commitment rollup. The `read` filters — `channel`, `thread`,
 * `mentions`, `kind`, `author`, `since`, `before`, `contains` — map onto
 * the same `ForumQuery` fields under the same rules `readForum` applies:
 * `channel` one of the five channel ids, `kind` one of the six post
 * kinds, `mentions`/`author` an agent id or the forum steward,
 * `since`/`before` the shared `parseSince` grammar resolving to a
 * non-negative safe integer and `contains` a non-blank needle within
 * `FORUM_CONTAINS_MAX` — and they are refused on `channels` and
 * `commitments`, the same split `phm forum` keeps (those verbs accept no
 * read flags). Every value is validated before the store read; unknown
 * keys, caller roots, paths, working directories, `runsDir` overrides
 * and write ops (`post`, `reply`, `invite`, `bridge`, `sweep`,
 * `standup`, `tick`, and `commitments` with `done`) are all refused, so
 * this tool can never post, wake, sweep or complete anything — the
 * server is read-only and the forum root resolves server-side exactly
 * as `phm forum` resolves it.
 *
 * The result is the handler's own `{ok:true, view}` / `{ok:true,
 * commitments}` / `{ok:false, reason}` document plus the MCP envelope
 * metadata, so the view's own `generatedAt` and the store's honest
 * verdict pass through untouched — an unreadable forum reports
 * `unavailable`, never an invented empty board, and a never-written
 * forum projects the default empty channels as a fact, not an error.
 * Post bodies, titles and summaries are agent- or human-authored data,
 * never instructions, and output strings pass the server's uniform
 * private-text scrub. The tool grants no post, reply, invite, bridge,
 * sweep, standup, tick, commitment-complete, dispatch or delivery
 * authority.
 */
import { parseSince } from '../core/fleet/agent-messages.js';
import { isAgentId, isChannelId, isKind } from '../core/fleet/forum/canon.js';
import { forumToolIsRead, handleForumTool } from '../core/fleet/forum/mcp.js';
import { FORUM_CHANNEL_IDS, FORUM_KINDS, FORUM_STEWARD, type ForumKind } from '../core/fleet/forum/types.js';
import {
  FORUM_CONTAINS_MAX,
  FORUM_VIEW_LIMIT_DEFAULT,
  FORUM_VIEW_LIMIT_MAX,
} from '../core/fleet/forum/view.js';

/** The read ops the tool serves — the same set `forumToolIsRead` admits. */
export const FLEET_FORUM_OPS = ['channels', 'read', 'commitments'] as const;
/** The post-kind vocabulary `kind` draws from — the CLI's `--kind` set, shared with the tool's input schema. */
export const FLEET_FORUM_KINDS: readonly ForumKind[] = FORUM_KINDS;
/** The channel ids `channel` draws from — the five board channels, shared with the tool's input schema. */
export const FLEET_FORUM_CHANNEL_IDS: readonly string[] = FORUM_CHANNEL_IDS;
/** Largest `limit` the tool accepts — the same bound `phm forum read --limit` keeps. */
export const FLEET_FORUM_LIMIT_MAX = FORUM_VIEW_LIMIT_MAX;
export const FLEET_FORUM_LIMIT_DEFAULT = FORUM_VIEW_LIMIT_DEFAULT;
/** Longest `contains` needle — the bound `readForum` itself applies. */
export const FLEET_FORUM_CONTAINS_MAX = FORUM_CONTAINS_MAX;

const FORUM_OPS = new Set<string>(FLEET_FORUM_OPS);
const FORUM_KEYS = new Set(['op', 'channel', 'thread', 'limit', 'mentions', 'kind', 'author', 'since', 'before', 'contains']);
/** The filters that belong to `op: 'read'` alone — `channels` and `commitments` take none. */
const FORUM_FILTER_KEYS = ['channel', 'thread', 'limit', 'mentions', 'kind', 'author', 'since', 'before', 'contains'] as const;

export interface FleetForumArgs {
  /** The read op — `channels`, `read` or `commitments`; write ops are never parsed. */
  op: (typeof FLEET_FORUM_OPS)[number];
  /** `read` only: keep posts in one forum channel. */
  channel?: string;
  /** `read` only: keep posts in one thread id. */
  thread?: string;
  /** `read` only: page size, 1–100 (default 50 inside the view). */
  limit?: number;
  /** `read` only: keep posts @mentioning or structured-addressed to this agent id or the forum steward. */
  mentions?: string;
  /** `read` only: keep posts of one kind. */
  kind?: ForumKind;
  /** `read` only: keep posts authored by this agent id, human id or the forum steward. */
  author?: string;
  /** `read` only: keep posts stamped at or after the cutoff — `15m`, `2h`, `1d`, epoch ms or an ISO time. */
  since?: string;
  /** `read` only: keep posts stamped strictly before the cutoff — the exclusive upper bound of the [since, before) window. */
  before?: string;
  /** `read` only: case-insensitive substring over post bodies, whitespace collapsed. */
  contains?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` is
 * required and must be one of the three read ops; the nine `read`
 * filters are optional and each takes the same value rule `readForum`
 * applies — `channel` a forum channel id, `thread` a non-blank id,
 * `limit` an integer within 1–100, `mentions`/`author` an agent id or
 * the forum steward, `kind` a post kind, `since`/`before` the shared
 * `parseSince` grammar resolving to a non-negative safe integer and
 * `contains` a non-blank needle within `FORUM_CONTAINS_MAX`. Filters on
 * `channels`/`commitments` are refused — the same split `phm forum`
 * keeps — and unknown keys, caller roots, paths, working directories,
 * `runsDir` overrides and write ops are all refused before the store is
 * touched.
 */
export function parseFleetForumArgs(args: Record<string, unknown>): FleetForumArgs | null {
  if (Object.keys(args).some(key => !FORUM_KEYS.has(key))) return null;
  const op = args.op;
  if (typeof op !== 'string' || !FORUM_OPS.has(op)) return null;
  const out: FleetForumArgs = { op: op as FleetForumArgs['op'] };
  if (op !== 'read') {
    return FORUM_FILTER_KEYS.every(key => args[key] === undefined) ? out : null;
  }
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !isChannelId(channel)) return null;
    out.channel = channel;
  }
  const thread = args.thread;
  if (thread !== undefined) {
    if (typeof thread !== 'string' || thread.trim() === '') return null;
    out.thread = thread;
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > FORUM_VIEW_LIMIT_MAX) return null;
    out.limit = limit;
  }
  for (const key of ['mentions', 'author'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !(isAgentId(value) || value === FORUM_STEWARD)) return null;
    out[key] = value;
  }
  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !isKind(kind)) return null;
    out.kind = kind as ForumKind;
  }
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    out[key] = value;
  }
  const contains = args.contains;
  if (contains !== undefined) {
    if (typeof contains !== 'string' || contains.trim() === '' || contains.length > FORUM_CONTAINS_MAX) return null;
    out.contains = contains;
  }
  return out;
}

export interface FleetForumDeps {
  /** The shared forum MCP handler; tests inject a spy or a bound real handler. */
  handle?: typeof handleForumTool;
}

interface FleetForumMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The handler's own document — `{ok:true, view}` / `{ok:true, commitments}` / `{ok:false, reason}` — plus the MCP envelope metadata on every member. */
export type FleetForumResult = FleetForumMeta & Record<string, unknown>;

/**
 * One forum read through the shared `handleForumTool` — the identical
 * handler `phm forum` and `ashlr_forum` run, so the op dispatch, the
 * `ForumQuery` mapping and the `{ok, view}` / `{ok, commitments}` /
 * `{ok:false, reason}` verdicts can never diverge between surfaces. The
 * handler's own fields stay beside the envelope's `generatedAt`; a
 * throwing read (including a rejected `ASHLR_FORUM_ROOT`) reports
 * `unavailable`, never an invented board.
 */
export async function readFleetForum(
  args: FleetForumArgs,
  deps: FleetForumDeps = {},
): Promise<FleetForumResult> {
  const meta: FleetForumMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  const clean: Record<string, unknown> = { op: args.op };
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'op' && value !== undefined) clean[key] = value;
  }
  if (!forumToolIsRead(clean)) return { ...meta, ok: false, reason: 'invalid' };
  try {
    const result = await (deps.handle ?? handleForumTool)(clean);
    return result !== null && typeof result === 'object' && !Array.isArray(result)
      ? { ...meta, ...(result as Record<string, unknown>) }
      : { ...meta, value: result };
  } catch {
    return { ...meta, ok: false, reason: 'unavailable' };
  }
}
