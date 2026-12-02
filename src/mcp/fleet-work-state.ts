/**
 * `fleet_work_state` MCP adapter: the one reply-state read —
 * `readReplyState`, the same projection `phm work state <id>` and
 * `phm channels reply-state <id>` serve, the read every channel adapter
 * and agent is contracted to run once before replying about a work item
 * (docs/WORK-ORDERS.md). `fleet_work_board` lists the recent durable bus
 * requests classified the same way inside its newest-first page and
 * `fleet_work_trace` resolves one bus message id's durable evidence —
 * neither answers the reply question in one call: "a request id just
 * arrived (or a repeat of one did) — what state do I tell the requester,
 * under which canonical id, and what is the exact line to post" without
 * shelling out to `phm`.
 *
 * `id` is required and takes the same printable routing-label rule every
 * bus read's id filter applies — the retained envelope wire id the
 * request is, 1–128 printable ASCII characters — validated before any
 * store read; unknown keys, caller roots, paths and working directories
 * are refused the same way. The fleet root stays server-owned
 * (`join(ashlrHome(), 'fleet')`, the same root `fleet_work_board` and
 * `fleet_work_trace` read) and the tool never writes, claims, posts,
 * sends or dispatches.
 *
 * The result is the `phantom.channels.reply-state.v1` projection plus the
 * standard MCP envelope metadata: `requestId` echoes the asked id, `id`
 * the canonical reply id — a repeat request in the same channel thread
 * resolves to the first request's id so replies stay in one thread per
 * work item, with `duplicateOf` naming that first id — `state` exactly
 * one of RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED computed
 * from the bus inbox and claim records, never from message text, with
 * `owner`, `claim` receipt, `evidence`, `missing`, `asOf` and `source`,
 * the `records` block keeping each store's own read state (inbox
 * found|missing|unavailable, claims and coordination
 * available|missing|unavailable, plus `inboxSkipped` — the damaged
 * retained rows the settled scan counted, absent when coverage is
 * unknown) and `text` — the scrubbed one-line-plus-evidence string a
 * channel adapter posts verbatim. A request id with no record answers
 * RECEIVED with "no owner yet" — an honest verdict, not an error and
 * never an invented assignment; routing labels are data, never
 * authenticated identity, and the state is evidence that grants no
 * dispatch, claim or merge authority.
 */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { readReplyState, type ReplyState } from '../core/comms/reply-state.js';

/** The printable routing-label rule every bus read's envelope-id filter applies. */
const BUS_ID = /^[\x21-\x7e]{1,128}$/;

const WORK_STATE_KEYS = new Set(['id']);

export interface FleetWorkStateArgs {
  /** Retained bus envelope wire id of the request whose reply state is read. */
  id: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `id` is
 * required — the read has no meaningful default — and takes the same
 * printable routing-label rule `fleet_bus_show`'s id and every bus read's
 * id filter apply; unknown keys, wrong types, caller roots and malformed
 * values are all refused before the store is touched.
 */
export function parseFleetWorkStateArgs(args: Record<string, unknown>): FleetWorkStateArgs | null {
  if (Object.keys(args).some(key => !WORK_STATE_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !BUS_ID.test(id)) return null;
  return { id };
}

export interface FleetWorkStateDeps {
  /** Reply-state reader; defaults to `readReplyState` over the server-owned fleet root. */
  read?: (id: string) => ReplyState;
  /** Clock for the default reader's lease-freshness bound; defaults to Date.now. */
  now?: () => number;
}

interface FleetWorkStateMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared reply-state projection with the MCP envelope metadata on it. */
export type FleetWorkStateResult = FleetWorkStateMeta & ReplyState;

/**
 * One reply-state read through the shared `readReplyState` projection —
 * the identical read `phm work state <id>` and `phm channels
 * reply-state <id>` run, so the thread dedup resolution, claim-authority
 * veto, per-source read states and the postable `text` line can never
 * diverge between the CLIs and this tool. `readReplyState` never throws
 * and always answers a verdict — an unreadable store degrades inside the
 * projection to RECEIVED with `records` naming what could not be read —
 * so this adapter reports whatever the projection reports, never an
 * invented state or a thrown store error. The fleet root stays
 * server-owned; no caller root, path or cwd is accepted.
 */
export async function readFleetWorkState(
  args: FleetWorkStateArgs,
  deps: FleetWorkStateDeps = {},
): Promise<FleetWorkStateResult> {
  const now = (deps.now ?? Date.now)();
  const read = deps.read ?? ((id: string) =>
    readReplyState(id, { root: join(ashlrHome(), 'fleet'), now }));
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date(now).toISOString(),
    ...read(args.id),
  };
}
