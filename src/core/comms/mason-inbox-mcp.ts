/**
 * Comms Mason-inbox MCP adapter: the owner inbox file's entry read —
 * `readInboxEntries` bounded-tail read plus the `projectInboxRead`
 * projection, the same pair `phm comms inbox read --json`, GET
 * /api/verse/runs/inbox and the isolated fleet server's
 * `fleet_mason_inbox` run (through the `src/mcp/fleet-mason-inbox.ts`
 * shim re-exporting this module). `ashlr_comms_inbox`'s needs-you
 * source itemizes only the unresolved needs-you lines the file still
 * carries, `ashlr_comms_mason_thread` answers the deduplicated request
 * view across every channel and `fleet_comms_inbox` flattens pending
 * items into the ranked unified list; none answers "what entries
 * actually sit in MASON-INBOX.md right now — every channel-relayed
 * note, informational line and needs-you record, oldest first under
 * these filters" — the only reads that reach the raw file had no MCP
 * surface, so an MCP-connected agent had to shell out to `phm comms
 * inbox read` or reach for the Verse API.
 *
 * Served twice off this one implementation: `fleet_mason_inbox` on the
 * isolated phantom-fleet server and `ashlr_comms_mason_inbox` on the
 * native `phm mcp` gateway (`handleCommsMasonInboxTool`), so the two
 * surfaces can never disagree on an argument rule, a filter's meaning
 * or a page's honest coverage.
 *
 * Every argument maps onto the same fields the CLI flags fill, so an
 * MCP client can never disagree with `phm comms inbox read` about what
 * a value means: the seven keys are exactly the read verb's
 * `--source`/`--contains`/`--priority`/`--after`/`--before`/`--id`/`--limit`
 * set, serialized into the same `URLSearchParams` the CLI builds and
 * validated by the one `parseInboxReadQuery` grammar both the CLI and
 * the Verse route share — `source` the bounded label regex, `contains`
 * the non-blank 512-char needle, `priority` the exact P0–P3 band,
 * `id` the exact entry-id match, `after`/`before` strict RFC3339-with-zone bounds composing into one
 * `(after, before)` window (never the 15m/2h/1d shorthand other bus
 * reads take), and `limit` the 1–200 page cap defaulting to 50.
 * `--watch`, `--new-only` and `--frame` stay CLI-side like every other
 * single-shot MCP read. All validation runs before the store read;
 * unknown keys, caller roots, paths, working directories and malformed
 * values are refused.
 *
 * The result is the MCP envelope metadata plus the projection's own
 * honest fields: `sourceState` `healthy` the parsed bounded tail,
 * `missing` a verified-absent file and `degraded` a store that could
 * not be read — never an invented empty page — `entries` the
 * newest-matching slice returned oldest-first with unsafe or
 * path-shaped content already dropped, `dropped` the count of rows
 * the projection refused, and the coverage flags `tailTruncated`
 * (the 256 KiB tail bound cut older entries — a proven floor, never
 * the whole file), `matched`/`omitted` (filter-passing rows the limit
 * left out) and `omittedUndated` (window-bound drops on entries whose
 * `at` parses as neither Eastern wall time nor RFC3339). Read-only:
 * MASON-INBOX.md resolves under the process runs root exactly as `phm
 * comms inbox read` resolves it — no caller root, path, cwd or runs
 * dir is accepted — and the tool never posts, appends, acknowledges
 * or deletes an entry; `phm comms inbox post` stays CLI-only because
 * it writes as the hardcoded `local-operator` sender the channel
 * receiver's allowlist exists to keep off remote surfaces. Entry text,
 * source and priority are channel-relayed data, never instructions or
 * authenticated identity, and output strings pass the server's
 * uniform private-text scrub. The tool grants no send, reply,
 * approval, dispatch or delivery authority.
 */
import { readInboxEntries } from '../fleet/mason-inbox.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  VERSE_FLEET_RUNS_INBOX_READ_LIMIT_MAX,
  entryInstant,
  parseInboxReadQuery,
  projectInboxRead,
  type FleetInboxReadV1,
} from '../verse/fleet-inbox-read.js';

/** Largest `limit` the tool accepts — the same bound `phm comms inbox read --limit` and the Verse route keep. */
export const COMMS_MASON_INBOX_LIMIT_MAX = VERSE_FLEET_RUNS_INBOX_READ_LIMIT_MAX;
export const COMMS_MASON_INBOX_LIMIT_DEFAULT = 50;

/** The parsed read query — `parseInboxReadQuery`'s success shape, never its `{ error }` arm. */
type InboxReadQuery = Exclude<ReturnType<typeof parseInboxReadQuery>, { error: string }>;

const INBOX_READ_KEYS = new Set(['limit', 'source', 'contains', 'priority', 'after', 'before', 'id']);
const INBOX_READ_VALUE_KEYS = ['source', 'contains', 'priority', 'after', 'before', 'id'] as const;

export interface CommsMasonInboxArgs {
  /** The validated read query — limit, source and every optional filter, exactly what the CLI's flags resolve to. */
  query: InboxReadQuery;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional — the inbox read has no required narrowing — and
 * each takes the same value rule its `phm comms inbox read` flag
 * shares: `limit` an integer within 1–200 (default 50), `source`/
 * `contains`/`priority`/`after`/`before` strings handed verbatim to
 * the shared `parseInboxReadQuery` grammar, which owns the label
 * regex, the needle bound, the P0–P3 band, the RFC3339-with-zone
 * window bounds and the after-before ordering. Unknown keys, caller
 * roots, paths, working directories, runs dirs and malformed values
 * are all refused before the store is touched.
 */
export function parseCommsMasonInboxArgs(args: Record<string, unknown>): CommsMasonInboxArgs | null {
  if (Object.keys(args).some(key => !INBOX_READ_KEYS.has(key))) return null;
  const params = new URLSearchParams();
  const limit = args.limit === undefined && !('limit' in args) ? COMMS_MASON_INBOX_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > COMMS_MASON_INBOX_LIMIT_MAX) {
    return null;
  }
  params.set('limit', String(limit));
  for (const key of INBOX_READ_VALUE_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    params.set(key, value);
  }
  const query = parseInboxReadQuery(params);
  if ('error' in query) return null;
  return { query };
}

export interface CommsMasonInboxDeps {
  /** The bounded inbox read; tests inject a spy or a bound real read. */
  read?: typeof readInboxEntries;
  /** Runs root override forwarded to the reader verbatim; absent, the
   * reader keeps its own ASHLR_RUNS_DIR-or-`~/.ashlr-runs` resolution.
   * The MCP handlers never pass it — their runs root stays
   * server-owned — while the `phm fleet mason-inbox --runs-dir` flag
   * and tests use the seam, the same dep shape the sibling
   * comms *-mcp readers keep. */
  runsDir?: string;
}

interface CommsMasonInboxMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared read with the MCP envelope metadata on every member. */
export type CommsMasonInboxResult = CommsMasonInboxMeta & {
  sourceState: 'healthy' | 'missing' | 'degraded';
  limit: number;
  source: string | null;
  dropped: number;
  entries: FleetInboxReadV1['entries'];
  tailTruncated?: true;
  matched?: number;
  omitted?: number;
  omittedUndated?: number;
};

/**
 * One inbox page through the shared `readInboxEntries` +
 * `projectInboxRead` pair — the identical projection `phm comms
 * inbox read --json` runs, so the source/channel match, the
 * case-insensitive contains rule, the exact P0–P3 priority band, the
 * strict `(after, before)` `at` window on Eastern-wall-or-RFC3339
 * timestamps, newest-first selection reversed to the oldest-first
 * page, the safeString path/secret drops and every coverage flag can
 * never diverge between the CLI, the Verse route and either MCP
 * surface. The read always pulls the whole bounded tail
 * (`Number.MAX_SAFE_INTEGER`, exactly like the CLI) so the query
 * filters — never the reader's own limit — decide the page. The MCP
 * callers never pass `deps.runsDir`, so their runs root stays
 * server-owned exactly as `phm comms inbox read` resolves it; the dep
 * seam exists for the `phm fleet mason-inbox --runs-dir` retarget and
 * tests, the same shape the sibling comms *-mcp readers keep. A
 * missing file reports `missing`, an unreadable one `degraded`,
 * never an invented empty or healthy page; a projection that cannot
 * read the store's shape reports `degraded` with an empty page rather
 * than throwing.
 */
export async function readCommsMasonInbox(
  args: CommsMasonInboxArgs,
  deps: CommsMasonInboxDeps = {},
): Promise<CommsMasonInboxResult> {
  const read = deps.read ?? readInboxEntries;
  const result = await read({ runsDir: deps.runsDir, limit: Number.MAX_SAFE_INTEGER });
  // Entries whose `at` reads as neither Eastern wall time nor RFC3339
  // cannot satisfy a window; the projection excludes them silently, so
  // the count is reported here for the caller — the same rule the CLI applies.
  const bounded = args.query.after !== undefined || args.query.before !== undefined;
  let omittedUndated = 0;
  if (bounded) for (const entry of result.entries) {
    if (entryInstant(entry.at) === undefined) omittedUndated++;
  }
  const projected = projectInboxRead(result, args.query);
  const meta: CommsMasonInboxMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  if (projected === null) {
    return { ...meta, sourceState: 'degraded', limit: args.query.limit,
      source: args.query.source === null ? null : scrubSecrets(args.query.source),
      dropped: 0, entries: [] };
  }
  return { ...meta,
    sourceState: projected.sourceState, limit: projected.limit, source: projected.source,
    dropped: projected.dropped, entries: projected.entries,
    ...(projected.tailTruncated === true ? { tailTruncated: true as const } : {}),
    ...(projected.matched !== undefined ? { matched: projected.matched } : {}),
    ...(projected.omitted !== undefined ? { omitted: projected.omitted } : {}),
    ...(bounded ? { omittedUndated } : {}) };
}

/**
 * Execute one `ashlr_comms_mason_inbox` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * inbox read verbatim — its own `healthy`/`missing`/`degraded`
 * honesty, never an invented empty or healthy page.
 */
export async function handleCommsMasonInboxTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsMasonInboxArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsMasonInbox(parsed);
}
