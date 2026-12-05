/**
 * Comms leader-thread MCP adapter: the merged Leader conversation —
 * `readLeaderThread`, the same `leader.thread.v1` projection
 * `phm leader thread`, GET /api/verse/leader/thread/merged and the
 * desktop Leader pane serve. `ashlr_comms_mason_thread` answers the
 * deduplicated request view — one item per Mason request with its reply
 * state; `ashlr_comms_thread` reads only the single owner thread's live
 * window; `ashlr_comms_owner_history` the archived owner pages — none
 * answers "what is the whole Leader↔Mason conversation across the inbox,
 * outbox and plan-log journals, oldest first, with who said what and
 * from which channel" in one call, so an MCP-connected agent on the
 * native gateway had to shell out to `phm leader thread` or reach for
 * the isolated fleet server.
 *
 * Served twice off this one implementation: `fleet_leader_thread` on the
 * isolated phantom-fleet server (through the
 * `src/mcp/fleet-leader-thread.ts` shim) and
 * `ashlr_comms_leader_thread` on the native `phm mcp` gateway
 * (`handleCommsLeaderThreadTool`), so the two surfaces can never
 * disagree on the argument rule, the window bounds, the merged entry's
 * fields or the honest verdicts.
 *
 * `since` keeps entries at or after the cutoff and `before` keeps
 * entries strictly before its own — together they read one
 * `[since, before)` window, the same bound pair every other comms read
 * applies, under the shared 15m/2h/1d/epoch-ms/ISO grammar
 * `parseSince` gives every MCP read. `limit` keeps the newest n merged
 * entries (1–9999, the CLI's own four-digit bound); `from` keeps one
 * sender side of the closed mason/leader/teammate/unknown vocabulary;
 * `channel` keeps one recorded channel under the lowercase label
 * grammar; `contains` keeps entries whose text carries the needle as a
 * case-insensitive substring — `from`/`channel`/`contains` validate
 * through the same `parseThreadFilters` the CLI flag and the merged API
 * share, so a value one surface accepts the other accepts too.
 *
 * The result is the `leader.thread.v1` read plus MCP metadata:
 * `schemaVersion`, `snapshotKind`, `authority` and `generatedAt` on
 * every member, `sources` naming each journal healthy/missing/unknown —
 * an unreadable journal is a named unknown, never an invented empty —
 * `windowed` naming journals whose 256 KiB tail bound cut older entries
 * (coverage is a proven floor, never the whole conversation), `thread`
 * the merged entries each carrying `at` (null = "time unknown", sorted
 * last), `from`, `channel`, `text`, `source` and `refs`, and
 * `matched`/`omitted` when the `limit` slice dropped entries.
 *
 * The runs dir stays server-owned: with no `runsDir` dep the read
 * resolves `defaultRunsDir()`/`planLogPath()` exactly as `phm leader
 * thread` does — the server's own ASHLR_RUNS_DIR or ~/.ashlr-runs and
 * PHANTOM_PLAN_LOG, never a caller value — so every key outside the
 * six view dimensions, caller root, path, cwd or environment override
 * is refused before the read runs. Read-only: the projection merges
 * three journal reads, writes nothing and sends nothing; entry text is
 * channel-relayed conversation content — untrusted data, scrubbed only
 * where the journals already scrub — and routing labels are never
 * authenticated identity. The tool grants no reply, send, pairing,
 * dispatch or delivery authority; a throwing read reports
 * `status: "unavailable"`, never an invented thread.
 */
import { parseSince } from '../fleet/agent-messages.js';
import {
  parseThreadFilters, readLeaderThread,
  type LeaderThreadRead, type ThreadFrom,
} from '../fleet/leader-thread-merge.js';

const LEADER_THREAD_KEYS = new Set(['since', 'before', 'limit', 'from', 'channel', 'contains']);

/** The CLI's own `--limit` bound: a whole number of 1–4 digits. */
export const LEADER_THREAD_MCP_LIMIT_MAX = 9999;

export interface CommsLeaderThreadArgs {
  /** Resolved ISO instant; entries at or after it are kept. */
  sinceAt?: string;
  /** Resolved ISO instant; entries strictly before it are kept (exclusive ceiling). */
  beforeAt?: string;
  /** Keep the newest n merged entries. */
  limit?: number;
  /** Keep only entries whose own `from` classification strictly equals the value. */
  from?: ThreadFrom;
  /** Keep only entries recorded on this channel. */
  channel?: string;
  /** Case-insensitive substring over the entry text, whitespace collapsed. */
  contains?: string;
}

/** One `since`/`before` cutoff: the shared parseSince grammar resolved to epoch ms, then the read's own ISO instant. */
function parseCutoff(raw: unknown, now: number): string | null {
  if (typeof raw !== 'string') return null;
  const ms = parseSince(raw, now);
  if (ms === null || !Number.isSafeInteger(ms) || ms < 0) return null;
  return new Date(ms).toISOString();
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only the
 * six view dimensions are accepted; any other key — including caller
 * dir, root, cwd, path, config, send, post or clock options — is an
 * argument error rejected before any store read. `since`/`before` take
 * the shared 15m/2h/1d/epoch-ms/ISO grammar every comms MCP read
 * applies; `limit` is a whole number of 1–9999; `from`, `channel` and
 * `contains` validate through the same `parseThreadFilters` the CLI
 * flag and the merged API share. `now` anchors relative durations so
 * the parsed window and the read's own clock describe one instant.
 */
export function parseCommsLeaderThreadArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): CommsLeaderThreadArgs | null {
  if (Object.keys(args).some(key => !LEADER_THREAD_KEYS.has(key))) return null;
  const out: CommsLeaderThreadArgs = {};
  if (args.since !== undefined) {
    const at = parseCutoff(args.since, now);
    if (at === null) return null;
    out.sinceAt = at;
  }
  if (args.before !== undefined) {
    const at = parseCutoff(args.before, now);
    if (at === null) return null;
    out.beforeAt = at;
  }
  if (args.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) ||
      args.limit < 1 || args.limit > LEADER_THREAD_MCP_LIMIT_MAX) return null;
    out.limit = args.limit;
  }
  for (const key of ['from', 'channel', 'contains'] as const) {
    if (args[key] !== undefined && typeof args[key] !== 'string') return null;
  }
  const filters = parseThreadFilters({
    from: args.from as string | undefined,
    channel: args.channel as string | undefined,
    contains: args.contains as string | undefined,
  });
  if (filters === null) return null;
  if (filters.from !== undefined) out.from = filters.from;
  if (filters.channel !== undefined) out.channel = filters.channel;
  if (filters.contains !== undefined) out.contains = filters.contains;
  return out;
}

export interface CommsLeaderThreadDeps {
  /** Runs dir override for tests; absent, the read resolves the same server-owned roots `phm leader thread` does. */
  runsDir?: string;
  /** Read clock (epoch ms) behind `generatedAt`; default Date.now(). */
  now?: number;
  /** The shared read; tests inject a spy or a bound real read. */
  read?: typeof readLeaderThread;
}

interface CommsLeaderThreadMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared thread read union with the MCP envelope metadata on every member. */
export type CommsLeaderThreadResult = CommsLeaderThreadMeta & (
  | LeaderThreadRead
  | { status: 'unavailable'; reason: 'leader-thread-unreadable' }
);

/**
 * One merged leader-thread slice through the shared `readLeaderThread`
 * read — the identical projection `phm leader thread` and the merged
 * API run, so the three-journal merge, the outbox/plan-log twin
 * dedupe, the unknown-time sorting and the named `sources`/`windowed`
 * coverage can never diverge between surfaces. The projection's own
 * fields stay beside the envelope's `generatedAt`; a throwing read
 * reports `unavailable` — never an invented empty or complete thread.
 */
export async function readCommsLeaderThread(
  args: CommsLeaderThreadArgs,
  deps: CommsLeaderThreadDeps = {},
): Promise<CommsLeaderThreadResult> {
  const now = deps.now ?? Date.now();
  const meta: CommsLeaderThreadMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date(now).toISOString(),
  };
  try {
    const view = await (deps.read ?? readLeaderThread)({
      ...(args.sinceAt === undefined ? {} : { sinceAt: args.sinceAt }),
      ...(args.beforeAt === undefined ? {} : { beforeAt: args.beforeAt }),
      ...(args.limit === undefined ? {} : { limit: args.limit }),
      ...(args.from === undefined ? {} : { from: args.from }),
      ...(args.channel === undefined ? {} : { channel: args.channel }),
      ...(args.contains === undefined ? {} : { contains: args.contains }),
      nowMs: now,
      ...(deps.runsDir === undefined ? {} : { runsDir: deps.runsDir }),
    });
    return { ...meta, ...view };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'leader-thread-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_leader_thread` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * merged thread read verbatim — its own `thread`, `sources`, `windowed`
 * and `matched`/`omitted`, or the fixed `unavailable` verdict a
 * throwing read degrades to, never an invented empty thread.
 */
export async function handleCommsLeaderThreadTool(args: Record<string, unknown>): Promise<unknown> {
  const now = Date.now();
  const parsed = parseCommsLeaderThreadArgs(args, now);
  if (parsed === null) return { error: 'invalid' };
  return readCommsLeaderThread(parsed, { now });
}
