/**
 * Comms leader-replies MCP adapter: the ranked "what the leader last told
 * Mason" read — `readLeaderReplies`, the same `leader.replies.v1`
 * projection `phm leader replies` prints. The read tails the PLAN-LOG
 * and the MASON-OUTBOX beside it, keeps the explicit leader replies,
 * ranks them newest-first with identical text once and adds the dated
 * plan-log entries — each carrying the stable `plan-<hash>` id
 * `phm leader replies sync` posts under — so one call answers both
 * "what did the leader last say" and "which plan-log replies still need
 * syncing to the thread".
 *
 * Every sibling surface shows only a slice of it:
 * `ashlr_comms_leader_thread`/`fleet_leader_thread` merge all three
 * journals oldest-first — the whole conversation, not the ranked reply
 * digest — `ashlr_comms_mason_thread`/`fleet_mason_thread` answer the
 * deduplicated Mason-request view and `ashlr_comms_thread`/
 * `fleet_comms_thread` the single owner thread's live window — none
 * answers "what are the leader's newest replies, which journal each came
 * from, and is either journal's tail truncated" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm leader replies` or reach for the isolated fleet server.
 *
 * Served twice off this one implementation: `fleet_leader_replies` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-leader-replies.ts` shim) and
 * `ashlr_comms_leader_replies` on the native `phm mcp` gateway
 * (`handleCommsLeaderRepliesTool`), so the two surfaces can never
 * disagree on the argument rule, the window bounds, the reply fields or
 * the honest verdicts.
 *
 * `limit` keeps the newest n replies and dated entries (1–200, the
 * CLI's own bound; absent reads the CLI default of 10). `contains`
 * keeps replies and entries whose own displayed text carries the needle
 * as a case-insensitive substring — the same `leaderRepliesContains`
 * rule `phm leader replies --contains` applies, normalized before the
 * read so a match is always visible in the row it selects.
 * `since`/`before` keep replies whose recorded `at` lands inside one
 * `[since, before)` window — since inclusive, before exclusive — under
 * the shared 15m/2h/1d/epoch-ms/ISO grammar `parseSince` gives every MCP
 * read; a reply whose time cannot be read proves no membership and
 * stays out of a bounded window, matching the CLI flag exactly. A
 * narrowed read reports `filtered` — per projection the `matched` total
 * the observed window produced before the slice and the `omitted` rows
 * the slice left out — so a capped filtered read never passes a slice
 * off as the whole match set.
 *
 * The plan-log path stays server-owned: with no `planLog` dep the read
 * resolves `loadConfigReadOnly().comms?.leaderPlanLogPath` — the same
 * `comms.leaderPlanLogPath` config the CLI passes — falling through
 * `planLogPath` to PHANTOM_PLAN_LOG and the runs-dir default exactly as
 * `phm leader replies` does; the MASON-OUTBOX is read from the same
 * directory. No `file`, `path`, `root`, `cwd`, clock or environment
 * key is accepted, so every key outside the four view dimensions is
 * refused before any journal read. `phm leader replies sync` stays a
 * CLI-only write — the tool never posts to the vision thread.
 *
 * The result is the `leader.replies.v1` read plus MCP metadata:
 * `schemaVersion`, `snapshotKind`, `authority` and `generatedAt` on
 * every member, `sourceState` naming the plan log healthy/missing/
 * unknown — an unreadable plan log is a named state with its `reason`,
 * never an invented empty — `windowed` naming a journal whose tail
 * bound cut older replies (coverage is a proven floor, never the whole
 * journal), `replies` the merged newest-first digest and `entries` the
 * dated plan-log replies oldest-first. Read-only: the projection tails
 * two journals, writes nothing and sends nothing; reply text is
 * leader-authored journal content — untrusted data the caller
 * interprets — and the tool grants no reply, send, sync, pairing,
 * dispatch or delivery authority; a throwing read reports
 * `status: "unavailable"`, never an invented reply list.
 */
import { parseSince } from '../fleet/agent-messages.js';
import {
  leaderRepliesContains, readLeaderReplies,
  type LeaderRepliesFilter, type LeaderRepliesV1,
} from '../fleet/mason-outbox.js';
import { loadConfigReadOnly } from '../config.js';

/** The CLI's own `--limit` bound: a whole number of 1–3 digits up to 200. */
export const LEADER_REPLIES_MCP_LIMIT_MAX = 200;
/** The CLI's own absent-`--limit` default. */
export const LEADER_REPLIES_MCP_LIMIT_DEFAULT = 10;

const LEADER_REPLIES_KEYS = new Set(['limit', 'contains', 'since', 'before']);

export interface CommsLeaderRepliesArgs {
  /** Keep the newest n replies and dated entries; absent reads the CLI default. */
  limit?: number;
  /** Normalized case-insensitive substring over each reply's displayed text. */
  contains?: string;
  /** Resolved epoch-ms cutoff; replies at or after it are kept. */
  sinceMs?: number;
  /** Resolved epoch-ms cutoff; replies strictly before it are kept (exclusive ceiling). */
  beforeMs?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only the
 * four view dimensions are accepted; any other key — including caller
 * file, path, root, cwd, config, sync or clock options — is an argument
 * error rejected before any journal read. `limit` is a whole number of
 * 1–200; `contains` takes the same `leaderRepliesContains` rule the CLI
 * flag applies (bounded non-blank free text, normalized to a
 * case-insensitive whitespace-collapsed needle); `since`/`before` take
 * the shared 15m/2h/1d/epoch-ms/ISO grammar every comms MCP read applies
 * and resolve to the `[sinceMs, beforeMs)` window `readLeaderReplies`
 * filters on — `now` anchors relative durations so the parsed window
 * and the read's own clock describe one instant.
 */
export function parseCommsLeaderRepliesArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): CommsLeaderRepliesArgs | null {
  if (Object.keys(args).some(key => !LEADER_REPLIES_KEYS.has(key))) return null;
  const out: CommsLeaderRepliesArgs = {};
  if (args.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) ||
      args.limit < 1 || args.limit > LEADER_REPLIES_MCP_LIMIT_MAX) return null;
    out.limit = args.limit;
  }
  if (args.contains !== undefined) {
    if (typeof args.contains !== 'string') return null;
    const needle = leaderRepliesContains(args.contains);
    if (typeof needle !== 'string') return null;
    out.contains = needle;
  }
  for (const key of ['since', 'before'] as const) {
    if (args[key] === undefined) continue;
    if (typeof args[key] !== 'string') return null;
    const ms = parseSince(args[key] as string, now);
    if (ms === null || !Number.isSafeInteger(ms) || ms < 0) return null;
    if (key === 'since') out.sinceMs = ms; else out.beforeMs = ms;
  }
  return out;
}

export interface CommsLeaderRepliesDeps {
  /** Server-resolved plan-log path — the `comms.leaderPlanLogPath` config value; absent, the read resolves it exactly as `phm leader replies` does. Tests inject a fixture path. */
  planLog?: string;
  /** Read clock (epoch ms) behind `generatedAt`; default Date.now(). */
  now?: number;
  /** The shared read; tests inject a spy or a bound real read. */
  read?: typeof readLeaderReplies;
}

interface CommsLeaderRepliesMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared replies read union with the MCP envelope metadata on every member. */
export type CommsLeaderRepliesResult = CommsLeaderRepliesMeta & (
  | LeaderRepliesV1
  | { status: 'unavailable'; reason: 'leader-replies-unreadable' }
);

/**
 * One leader-replies slice through the shared `readLeaderReplies` read —
 * the identical projection `phm leader replies` runs, so the two-journal
 * tail, reply ranking and dedupe, the dated-entry ids, the
 * `sourceState`/`windowed`/`filtered` honesty and the
 * [since, before) reply-time window can never diverge between surfaces.
 * The plan-log path resolves server-side exactly as the CLI resolves
 * it — the `comms.leaderPlanLogPath` config value with the
 * PHANTOM_PLAN_LOG/runs-dir fallback `planLogPath` applies — and no
 * caller path ever reaches the read. The projection's own fields stay
 * beside the envelope's `generatedAt`; a throwing read or config load
 * reports `unavailable` — never an invented empty or complete reply
 * list.
 */
export async function readCommsLeaderReplies(
  args: CommsLeaderRepliesArgs,
  deps: CommsLeaderRepliesDeps = {},
): Promise<CommsLeaderRepliesResult> {
  const now = deps.now ?? Date.now();
  const meta: CommsLeaderRepliesMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date(now).toISOString(),
  };
  try {
    const planLog = deps.planLog ?? loadConfigReadOnly().comms?.leaderPlanLogPath;
    const filter: LeaderRepliesFilter | undefined =
      args.contains === undefined && args.sinceMs === undefined && args.beforeMs === undefined
        ? undefined
        : {
            ...(args.contains === undefined ? {} : { contains: args.contains }),
            ...(args.sinceMs === undefined ? {} : { sinceMs: args.sinceMs }),
            ...(args.beforeMs === undefined ? {} : { beforeMs: args.beforeMs }),
          };
    const view = await (deps.read ?? readLeaderReplies)({
      limit: args.limit ?? LEADER_REPLIES_MCP_LIMIT_DEFAULT,
      ...(planLog === undefined ? {} : { planLog }),
      ...(filter === undefined ? {} : { filter }),
    });
    return { ...meta, ...view };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'leader-replies-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_leader_replies` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * replies read verbatim — its own `replies`, `entries`, `sourceState`,
 * `windowed` and `filtered`, or the fixed `unavailable` verdict a
 * throwing read degrades to, never an invented reply list.
 */
export async function handleCommsLeaderRepliesTool(args: Record<string, unknown>): Promise<unknown> {
  const now = Date.now();
  const parsed = parseCommsLeaderRepliesArgs(args, now);
  if (parsed === null) return { error: 'invalid' };
  return readCommsLeaderReplies(parsed, { now });
}
