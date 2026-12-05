/**
 * Comms work-state MCP adapter: the one reply-state read —
 * `readReplyState`, the same `phantom.channels.reply-state.v1`
 * projection `phm work state <id>`, `phm channels reply-state <id>`
 * and the isolated fleet server's `fleet_work_state` serve, the read
 * every channel adapter and agent is contracted to run once before
 * replying about a work item (docs/WORK-ORDERS.md). Served twice off
 * this one implementation: `fleet_work_state` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-work-state.ts`
 * shim) and `ashlr_comms_work_state` on the native `phm mcp` gateway
 * (`handleCommsWorkStateTool`), so the two surfaces can never
 * disagree on the argument rule, the thread dedup or the honest
 * per-store coverage.
 *
 * `ashlr_agent_bus_work_feed` lists the v2 work feed,
 * `ashlr_agent_bus_work` carries one agent's pending digest,
 * `ashlr_agent_bus_show` resolves one retained envelope and
 * `ashlr_comms_thread` reads the owner thread — none answers the
 * reply question in one call: "a request id just arrived (or a
 * repeat of one did) — what state do I tell the requester, under
 * which canonical id, and what is the exact line to post" — so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm work state` or reach for the isolated fleet server.
 *
 * `id` is required — the retained bus envelope wire id of the
 * request — and takes the same printable routing-label rule every
 * bus read's id filter applies: 1–128 printable ASCII characters,
 * validated before any store read; unknown keys, caller roots,
 * paths, working directories and runs dirs are refused the same
 * way. The fleet root stays server-owned
 * (`join(ashlrHome(), 'fleet')`, the same root the CLI reads) and
 * the tool never writes, claims, posts, sends or dispatches.
 *
 * The result is the `phantom.channels.reply-state.v1` projection
 * plus the MCP envelope metadata: `requestId` echoes the asked id,
 * `id` the canonical reply id — a repeat request in the same
 * channel thread resolves to the first request's id so replies
 * stay in one thread per work item, with `duplicateOf` naming that
 * first id — `state` exactly one of RECEIVED / ASSIGNED / RUNNING /
 * BLOCKED / VERIFIED computed from the bus inbox and work-claim
 * records through the shared `classifyWorkItem` rule, never from
 * message text, with `owner`, `claim` receipt, `evidence`,
 * `missing`, `asOf` and `source`, the `records` block keeping each
 * store's own read state (inbox found|missing|unavailable, claims
 * and coordination available|missing|unavailable, plus
 * `inboxSkipped` — the damaged retained rows the settled inbox
 * scan counted, present only when the scan settled so partial
 * coverage never passes as complete) and `text` — the scrubbed
 * STATE line plus one line of evidence a channel adapter posts
 * verbatim. A request id with no record answers RECEIVED with
 * "no owner yet" — an honest verdict, not an error and never an
 * invented assignment; routing labels are data, never
 * authenticated identity, and the state is evidence that grants
 * no dispatch, claim or merge authority.
 */
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { readReplyState, type ReplyState } from './reply-state.js';

/** The printable routing-label rule every bus read's envelope-id filter applies. */
const BUS_ID = /^[\x21-\x7e]{1,128}$/;

const WORK_STATE_KEYS = new Set(['id']);

export interface CommsWorkStateArgs {
  /** Retained bus envelope wire id of the request whose reply state is read. */
  id: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `id`
 * is required — the read has no meaningful default — and takes the
 * same printable routing-label rule `fleet_bus_show`'s id and every
 * bus read's id filter apply; unknown keys, wrong types, caller
 * roots, paths, working directories and runs dirs are all refused
 * before the store is touched.
 */
export function parseCommsWorkStateArgs(args: Record<string, unknown>): CommsWorkStateArgs | null {
  if (Object.keys(args).some(key => !WORK_STATE_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !BUS_ID.test(id)) return null;
  return { id };
}

export interface CommsWorkStateDeps {
  /** Fleet store root the reply-state read joins; default the server-owned `join(ashlrHome(), 'fleet')`. */
  root?: string;
  /** Clock for the default reader's lease-freshness bound and `generatedAt`; defaults to Date.now. */
  now?: () => number;
  /** Reply-state reader seam; defaults to `readReplyState` over `root`/`now` (test seam). */
  read?: (id: string) => ReplyState;
}

interface CommsWorkStateMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared reply-state projection with the MCP envelope metadata on it. */
export type CommsWorkStateResult = CommsWorkStateMeta & ReplyState;

/**
 * One reply-state read through the shared `readReplyState`
 * projection — the identical read `phm work state <id>`, `phm
 * channels reply-state <id>`, `fleet_work_state` and
 * `ashlr_comms_work_state` run, so the thread dedup resolution,
 * claim-authority veto, per-source read states and the postable
 * `text` line can never diverge between the CLIs and either MCP
 * surface. `readReplyState` never throws and always answers a
 * verdict — an unreadable store degrades inside the projection to
 * RECEIVED with `records` naming what could not be read — so this
 * adapter reports whatever the projection reports, never an
 * invented state or a thrown store error. The fleet root stays
 * server-owned; no caller root, path or cwd is accepted.
 */
export async function readCommsWorkState(
  input: CommsWorkStateArgs,
  deps: CommsWorkStateDeps = {},
): Promise<CommsWorkStateResult> {
  const now = (deps.now ?? Date.now)();
  const read = deps.read ?? ((id: string) =>
    readReplyState(id, { root: deps.root ?? join(ashlrHome(), 'fleet'), now }));
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date(now).toISOString(),
    ...read(input.id),
  };
}

/**
 * Execute one `ashlr_comms_work_state` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload
 * (the native pipeline flags it `isError`); a well-formed call
 * returns the reply-state projection verbatim — its own verdict and
 * honest per-store coverage, never an invented state.
 */
export async function handleCommsWorkStateTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsWorkStateArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsWorkState(parsed);
}
