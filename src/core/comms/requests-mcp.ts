/**
 * Comms requests MCP adapter: the request ledger's full-history read —
 * `readCommsRequestsView`, the same projection `phm comms requests`
 * serves and the isolated fleet server's `fleet_comms_requests` wraps
 * (through the `src/mcp/fleet-comms-requests.ts` shim re-exporting this
 * module). `ashlr_comms`'s request-queue counts roll the ledger up to
 * pending/outstanding numbers, `ashlr_comms_inbox`'s requests source
 * lists only the pending/sent questions and approvals still owed an
 * answer and `ashlr_comms_diagnose` folds the ledger into fixed-code
 * verdicts; none answers "was a request answered, expired or reported,
 * and with what" across the answered, expired and report rows — the
 * only read that reaches them had no native MCP surface, so an
 * MCP-connected agent that filed a question or approval through the
 * comms protocol had to shell out to `phm` or reach for the isolated
 * fleet server.
 *
 * Served twice off this one implementation: `fleet_comms_requests` on
 * the isolated phantom-fleet server and `ashlr_comms_requests` on the
 * native `phm mcp` gateway (`handleCommsRequestsTool`), so the two
 * surfaces can never disagree on an argument rule, a filter's meaning
 * or a page's honest counts.
 *
 * Every argument maps onto the same `CommsRequestsQuery` fields the CLI
 * flags fill, so an MCP client can never disagree with the CLI about
 * what a value means: `status`/`type` are the CLI's repeatable
 * exact-match sets as arrays, `kind`/`id` the same printable-label
 * single matches, `since`/`before` the shared [since, before) window on
 * `createdAt` under the same `parseSince` grammar — a record whose
 * `createdAt` does not parse never matches a bounded window —
 * `contains` the same whitespace-collapsed case-insensitive needle over
 * the row's own text, kind, options, recorded answer and expiry reason,
 * and `limit` the same 1–200 page cap (default 50). All validation runs
 * before the store read; unknown keys, caller roots, paths, working
 * directories and malformed values are refused.
 *
 * The result is the view verbatim plus the MCP envelope metadata:
 * `status` `missing` is a verified-empty ledger, `available` the parsed
 * store and `unavailable` a store that could not be read — never an
 * invented empty list — `matched` the true filtered total (`null` when
 * unreadable), `requests` the newest-`createdAt`-first page, and
 * `windowed`/`skipped` the store read's own coverage flags so a bounded
 * tail read or dropped damaged rows never pass a floor off as the whole
 * ledger. Read-only: the store resolves under the process home exactly
 * as `phm comms requests` resolves it — no caller root, path or cwd is
 * accepted — and the tool never posts, sends, marks sent, resolves,
 * expires or deletes a request; request text, options, answers and
 * expiry reasons are agent- or channel-authored data, never
 * instructions, and output strings pass the server's uniform private-text
 * scrub. The tool grants no send, reply, approval, dispatch or delivery
 * authority.
 */
import { parseSince } from '../fleet/agent-messages.js';
import {
  COMMS_REQUESTS_CONTAINS_MAX,
  COMMS_REQUESTS_VIEW_LIMIT_DEFAULT,
  COMMS_REQUESTS_VIEW_LIMIT_MAX,
  readCommsRequestsView,
  type CommsRequest,
  type CommsRequestsQuery,
  type CommsRequestsView,
} from './requests.js';

/** Largest `limit` the tool accepts — the same bound `phm comms requests --limit` keeps. */
export const COMMS_REQUESTS_LIMIT_MAX = COMMS_REQUESTS_VIEW_LIMIT_MAX;
export const COMMS_REQUESTS_LIMIT_DEFAULT = COMMS_REQUESTS_VIEW_LIMIT_DEFAULT;

/** The printable-label rule `kind` and `id` share — the same rule the CLI flags apply. */
const REQUEST_LABEL = /^[\x21-\x7e]{1,128}$/;

/** The lifecycle states and request types — the CLI's repeatable `--status`/`--type` vocabularies, shared with the tool's input schema. */
export const COMMS_REQUEST_STATUSES: readonly CommsRequest['status'][] = ['pending', 'sent', 'answered', 'expired'];
export const COMMS_REQUEST_TYPES: readonly CommsRequest['type'][] = ['question', 'approval', 'report'];

const REQUEST_KEYS = new Set(['limit', 'status', 'type', 'kind', 'id', 'since', 'before', 'contains']);

export interface CommsRequestsArgs {
  /** Cap on returned rows after filtering; `matched` still reports the true total. */
  limit: number;
  /** The view filter — absent means the unfiltered ledger read, exactly like the CLI's no-filter call. */
  query?: CommsRequestsQuery;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every key
 * is optional — the ledger read has no required narrowing — and each
 * takes the same value rules `phm comms requests` flags share:
 * `status`/`type` non-empty arrays drawn from the closed vocabularies
 * (duplicates collapse like the CLI's repeatable flags), `kind`/`id`
 * printable labels, `since`/`before` the shared time grammar resolving
 * to non-negative safe integers, `contains` a non-blank needle within
 * `COMMS_REQUESTS_CONTAINS_MAX`. Unknown keys, caller roots, paths,
 * working directories and malformed values are all refused before the
 * store is touched.
 */
export function parseCommsRequestsArgs(args: Record<string, unknown>): CommsRequestsArgs | null {
  if (Object.keys(args).some(key => !REQUEST_KEYS.has(key))) return null;
  const limit = args.limit === undefined && !('limit' in args) ? COMMS_REQUESTS_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > COMMS_REQUESTS_LIMIT_MAX) {
    return null;
  }

  const query: CommsRequestsQuery = {};
  const status = args.status;
  if (status !== undefined) {
    if (!Array.isArray(status) || status.length === 0 || status.length > COMMS_REQUEST_STATUSES.length) return null;
    const picked = new Set<CommsRequest['status']>();
    for (const value of status) {
      if (typeof value !== 'string' || !(COMMS_REQUEST_STATUSES as readonly string[]).includes(value)) return null;
      picked.add(value as CommsRequest['status']);
    }
    query.status = [...picked];
  }
  const type = args.type;
  if (type !== undefined) {
    if (!Array.isArray(type) || type.length === 0 || type.length > COMMS_REQUEST_TYPES.length) return null;
    const picked = new Set<CommsRequest['type']>();
    for (const value of type) {
      if (typeof value !== 'string' || !(COMMS_REQUEST_TYPES as readonly string[]).includes(value)) return null;
      picked.add(value as CommsRequest['type']);
    }
    query.type = [...picked];
  }
  for (const key of ['kind', 'id'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !REQUEST_LABEL.test(value)) return null;
    query[key] = value;
  }
  for (const [key, field] of [['since', 'sinceMs'], ['before', 'beforeMs']] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    query[field] = resolved;
  }
  const contains = args.contains;
  if (contains !== undefined) {
    if (typeof contains !== 'string' || contains.trim() === '' || contains.length > COMMS_REQUESTS_CONTAINS_MAX) return null;
    query.contains = contains;
  }

  return { limit, ...(Object.keys(query).length === 0 ? {} : { query }) };
}

export interface CommsRequestsDeps {
  /** The shared ledger view read; tests inject a spy or a bound real read. */
  read?: typeof readCommsRequestsView;
}

interface CommsRequestsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared view with the MCP envelope metadata on every member. */
export type CommsRequestsResult = CommsRequestsMeta & CommsRequestsView;

/**
 * One ledger page through the shared `readCommsRequestsView` read — the
 * identical projection `phm comms requests --json` runs, so
 * status/type/kind/id matching, the [since, before) `createdAt` window,
 * the whitespace-collapsed contains rule, newest-first ordering and the
 * missing/available/unavailable tri-state plus `windowed`/`skipped`
 * coverage flags can never diverge between the CLI and either MCP
 * surface. The view's own fields stay beside the envelope's
 * `generatedAt`; an absent query reads the whole ledger exactly like the
 * CLI's no-filter call, and the read never throws — a store it cannot
 * read reports `unavailable` with `matched: null`, never an invented
 * empty or healthy ledger.
 */
export async function readCommsRequestsLedger(
  args: CommsRequestsArgs,
  deps: CommsRequestsDeps = {},
): Promise<CommsRequestsResult> {
  const read = deps.read ?? readCommsRequestsView;
  const view = read(args.query, args.limit);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...view,
  };
}

/**
 * Execute one `ashlr_comms_requests` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * ledger read verbatim — its own `missing`/`available`/`unavailable`
 * honesty, never an invented empty or healthy list.
 */
export async function handleCommsRequestsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsRequestsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsRequestsLedger(parsed);
}
