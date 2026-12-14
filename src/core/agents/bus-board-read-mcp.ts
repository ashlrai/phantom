/**
 * Agent-bus board read MCP adapter: the shared task board's scoped reads —
 * the `phm bus thread list|read|pending|hops|receipts`, `phm bus task list`
 * and single-peer `phm bus board pending` verbs — where
 * `ashlr_agent_bus_board`/`fleet_bus_board` serve only the fleet-wide
 * `BusBoard.pendingAll` digest. An agent that sees board work in the digest
 * could not drill into a thread, list its tasks, check which deliveries a
 * sender wrote or read one peer's pending view without shelling out to
 * `phm` or reaching for the isolated fleet server; this tool is the board's
 * remaining read surface, dispatched by `op` under the same per-command
 * filter rules the CLI enforces.
 *
 * Served twice off this one implementation: `fleet_bus_board_read` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-board-read.ts`
 * shim) and `ashlr_agent_bus_board_read` on the native `phm mcp` gateway
 * (`handleAgentBusBoardReadTool`), so the two surfaces can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. Write
 * verbs are never exposed here: posting, acknowledging, claiming, handing
 * off and releasing live on `ashlr_agent_bus_board_write`, whose own
 * adapter (`bus-board-write-mcp.ts`) dispatches the same `BusBoard`
 * mutations the `phm bus` writes call — the isolated fleet server stays
 * read-only by design, so there is no `fleet_*` write twin.
 *
 * `op` is required and selects exactly one read: `pending` is the
 * single-peer `BusBoard.pending` digest (`peer` the board label, default
 * the configured `fleet.sharedQueue.machineId` or hostname — the same
 * default `phm bus board pending` applies); `threads` is `thread list`;
 * `thread`, `thread-pending`, `thread-hops` and `thread-receipts` are the
 * four thread reads (`thread` the argument names the thread id);
 * `tasks` is `task list`; `capacity` is the store's own write-wall probe —
 * `BusBoard.inspect()`'s committed `state.json` byte size and the four
 * collection row counts, the same figures `readBusBoardCapacity` reports
 * to the unified inbox's store-capacity source and `phm bus board
 * capacity` prints, so an agent can ask whether its next board write will
 * answer 'Bus storage is full' before triggering one. `capacity` takes no
 * filter and no `thread` — every filter key is refused on it exactly as
 * the CLI refuses one valid nowhere — while `peer` still resolves into
 * the result envelope though the probe itself is store-wide.
 * Every filter validates before any store read and
 * maps onto the same fields the CLI flags fill, refused anywhere the CLI
 * would refuse it: `since`/`before` (the shared `15m`/`2h`/`1d`/epoch-ms/ISO
 * grammar resolved into one `[since, before)` window) are valid only where
 * a recorded timestamp exists — the delivery reads and receipts, never the
 * timestamp-less thread/task lists; `contains` (the normalized needle over
 * scrubbed display text) on every row-list op but receipts — `capacity`
 * takes no filter at all; `from`/`excludeFrom` on
 * the delivery reads and `pending` — exact stored peer labels on the thread
 * reads, agent refs resolved through the identity registry into the
 * `BusBoardSenderFilter` slice on `pending`, the same split
 * `phm bus board pending` documents; `id` the exact retained-envelope match
 * on the delivery reads, receipts (`deliveryId`) and `pending`; `job` the
 * fleet-item citation on `pending`, `threads` and `tasks`; `limit` (1–1000)
 * pages the six row-list ops with the same `matched`/`omitted`
 * honest-truncation pair `busBoardPageRows` reports, never on `pending`'s
 * already-capped digest or `capacity`'s single count object.
 *
 * The result reports `status` ok with the op's rows verbatim under `result`
 * (plus `peer`, the resolved board label every read ran as — `capacity`
 * reports the store-wide counts object `{bytes, threads, tasks,
 * deliveries, receipts}` there instead of rows), missing
 * (verified-empty — no `state.json` was ever written), unavailable (an
 * unreadable board, malformed config, relative path override or disabled
 * event bus — never an invented empty list) or refused (the peer label or
 * thread membership the read needs was denied — a fixed safe reason, never
 * store internals). Item `content.text` stays the stored untrusted text:
 * canonical envelope JSON for deliveries, titles for tasks and threads,
 * receipt metadata for `thread-receipts`, hop metadata for `thread-hops`.
 *
 * Read-only: no caller root, path or cwd is accepted — the board, queue and
 * registry roots stay server-owned — and every op takes the board's local
 * read lock but writes nothing: it never posts, acknowledges a delivery,
 * claims or releases a task. Routing labels are data, never authenticated
 * identity; claims coordinate scope and grant no execution, claim, merge,
 * push, spend or dispatch authority.
 */
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import type { AshlrConfig } from '../types.js';
import { busReadContains } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  BusBoard, BUS_BOARD_READ_LIMIT_MAX, busBoardPageRows, busBoardPendingSender, busBoardStoragePaths,
  type BusBoardDeliveryFilter, type BusBoardReceiptFilter,
} from '../fleet/bus-board.js';
import { SharedStore } from '../fleet/shared-store.js';

/** The printable-label rule `job` and `id` share — the same bound `fleet_bus_board` applies. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The board identifier grammar `peer`, `thread`, `from` and `excludeFrom` share — the CLI's PEER_ID rule. */
const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export const AGENT_BUS_BOARD_READ_OPS = [
  'pending', 'threads', 'thread', 'thread-pending', 'thread-hops', 'thread-receipts', 'tasks', 'capacity',
] as const;
export type AgentBusBoardReadOp = typeof AGENT_BUS_BOARD_READ_OPS[number];

const OPS = new Set<string>(AGENT_BUS_BOARD_READ_OPS);

/** The CLI's per-command filter sets, mirrored key-for-key: a flag valid nowhere on the op is refused, never dropped. */
const TIME_OPS = new Set<AgentBusBoardReadOp>(['pending', 'thread', 'thread-pending', 'thread-hops', 'thread-receipts']);
const TEXT_OPS = new Set<AgentBusBoardReadOp>(['pending', 'thread', 'thread-pending', 'thread-hops', 'threads', 'tasks']);
const SENDER_OPS = new Set<AgentBusBoardReadOp>(['pending', 'thread', 'thread-pending', 'thread-hops']);
const ID_OPS = new Set<AgentBusBoardReadOp>(['pending', 'thread', 'thread-pending', 'thread-hops', 'thread-receipts']);
const JOB_OPS = new Set<AgentBusBoardReadOp>(['pending', 'threads', 'tasks']);
const LIMITED_OPS = new Set<AgentBusBoardReadOp>(['thread', 'thread-pending', 'thread-hops', 'thread-receipts', 'threads', 'tasks']);
const THREAD_OPS = new Set<AgentBusBoardReadOp>(['thread', 'thread-pending', 'thread-hops', 'thread-receipts', 'tasks']);

const FILTER_SETS: Record<string, ReadonlySet<AgentBusBoardReadOp>> = {
  since: TIME_OPS, before: TIME_OPS,
  contains: TEXT_OPS,
  from: SENDER_OPS, excludeFrom: SENDER_OPS,
  id: ID_OPS,
  job: JOB_OPS,
  limit: LIMITED_OPS,
};
const ALL_KEYS = new Set(['op', 'peer', 'thread', ...Object.keys(FILTER_SETS)]);

export interface AgentBusBoardReadArgs {
  /** The board read to run — one of AGENT_BUS_BOARD_READ_OPS. */
  op: AgentBusBoardReadOp;
  /** The board peer label every op runs as — default the configured machineId or hostname. */
  peer?: string;
  /** The thread id the thread-scoped ops read — required on them, refused elsewhere. */
  thread?: string;
  /** Keep only rows citing this fleet item id — `pending`, `threads` and `tasks` only. */
  job?: string;
  /** Keep only the row keyed by this stored envelope id — the delivery reads, receipts and `pending` only. */
  id?: string;
  /** Keep only rows whose scrubbed display text carries this needle — every row-list op but `thread-receipts`; `capacity` takes no filter. */
  contains?: string;
  /** Keep only rows at or after this epoch-ms cutoff — the `[since, before)` window's inclusive bound. */
  since?: number;
  /** Keep only rows strictly before this epoch-ms cutoff — the window's exclusive bound. */
  before?: number;
  /** Sender filter — an exact peer label on the thread delivery reads, an agent ref on `pending`. */
  from?: string;
  /** The `from` rule inverted — drops matching senders under the same grammar. */
  excludeFrom?: string;
  /** Page bound 1–1000 on the six row-list ops — reports matched/omitted beside result. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` must be
 * one of the eight reads; every other key must be a filter the op's CLI
 * counterpart accepts — the same per-command sets `phm bus` enforces — with
 * `peer`/`thread`/`from`/`excludeFrom` under the board identifier grammar,
 * `job`/`id` under the printable-label bound, `contains` the bounded
 * free-text needle `busReadContains` normalizes, `since`/`before` the
 * shared time grammar resolved to a safe non-negative epoch-ms integer and
 * `limit` an integer inside 1–1000. Unknown keys, caller roots, wrong types
 * and out-of-scope filters are all refused before the store is touched.
 */
export function parseAgentBusBoardReadArgs(args: Record<string, unknown>): AgentBusBoardReadArgs | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const op = args.op;
  if (typeof op !== 'string' || !OPS.has(op)) return null;
  const opName = op as AgentBusBoardReadOp;
  const parsed: AgentBusBoardReadArgs = { op: opName };
  for (const [key, value] of Object.entries(args)) {
    if (key === 'op') continue;
    if (!ALL_KEYS.has(key)) return null;
    if (key === 'peer') {
      if (typeof value !== 'string' || !BOARD_ID.test(value)) return null;
      parsed.peer = value;
      continue;
    }
    if (key === 'thread' || key === 'from' || key === 'excludeFrom') {
      const allowed = key === 'thread' ? THREAD_OPS : SENDER_OPS;
      if (!allowed.has(opName)) return null;
      if (typeof value !== 'string' || !BOARD_ID.test(value)) return null;
      parsed[key] = value;
      continue;
    }
    const allowed = FILTER_SETS[key];
    if (allowed === undefined || !allowed.has(opName)) return null;
    if (key === 'job' || key === 'id') {
      if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
      parsed[key] = value;
    } else if (key === 'contains') {
      const needle = busReadContains(value);
      if (needle === null) return null;
      if (needle !== undefined) parsed.contains = needle;
    } else if (key === 'since' || key === 'before') {
      if (typeof value !== 'string') return null;
      const resolved = parseSince(value);
      if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
      parsed[key] = resolved;
    } else if (key === 'limit') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > BUS_BOARD_READ_LIMIT_MAX) return null;
      parsed.limit = value;
    }
  }
  if (THREAD_OPS.has(opName) && parsed.thread === undefined) return null;
  return parsed;
}

/**
 * The board open every scoped read shares — the same
 * `busBoardStoragePaths` derivation, missing-state probe, `SharedStore`
 * queue join and strict-config honesty `readBusBoardPending` applies:
 * `<dirname(fleetRoot)>/bus` for state and `<fleetRoot>/bus-queue` for the
 * fleet queue unless `fleet.sharedQueue` runs in attested filesystem mode.
 * A board that was never used is 'missing' (verified empty) and the read
 * returns before `BusBoard`'s transaction can create the directory or lock
 * file a write would leave; an unreadable board, malformed config, relative
 * path override or disabled event bus is 'unavailable', never an invented
 * empty list. On 'ok' the caller gets the board plus the fleet root the
 * pending op's sender refs resolve their identity registry under and the
 * peer label `phm bus` defaults to — `fleet.sharedQueue.machineId` or the
 * hostname.
 */
export type AgentBusBoardOpen =
  | { status: 'ok'; board: BusBoard; fleetRoot: string; defaultPeer: string }
  | { status: 'missing' }
  | { status: 'unavailable' };

export function openAgentBusBoardRead(options: { busRoot?: string } = {}): AgentBusBoardOpen {
  let cfg: AshlrConfig;
  try { cfg = loadConfigReadOnlyStrict(); } catch { return { status: 'unavailable' }; }
  const fleetRoot = options.busRoot ?? join(ashlrHome(), 'fleet');
  const paths = busBoardStoragePaths(fleetRoot, cfg);
  if (paths.status !== 'ok') return { status: 'unavailable' };
  if (!existsSync(join(paths.boardRoot, 'state.json'))) return { status: 'missing' };
  try {
    const shared = cfg.fleet?.sharedQueue;
    return {
      status: 'ok',
      board: new BusBoard({
        root: paths.boardRoot,
        fleet: new SharedStore(paths.queueRoot, shared?.leaseMs),
        cfg,
      }),
      fleetRoot,
      defaultPeer: shared?.machineId ?? hostname(),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export interface AgentBusBoardReadDeps {
  open?: () => AgentBusBoardOpen;
}

interface AgentBusBoardReadMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/**
 * The scoped-read union with the MCP envelope metadata on every member:
 * `ok` carries the op's rows verbatim under `result` — the delivery, hop,
 * receipt, thread or task projections `BusBoard` returns, untrusted
 * content frames intact, or `capacity`'s store-wide counts object — plus
 * the resolved `peer` label; `missing` and
 * `unavailable` keep the open's own verdict with no `result` invented;
 * `refused` carries one of the board's fixed safe denial messages.
 */
export type AgentBusBoardReadResult = AgentBusBoardReadMeta & (
  | { status: 'ok'; op: AgentBusBoardReadOp; peer: string; result: unknown; matched?: number; omitted?: number }
  | { status: 'missing' }
  | { status: 'unavailable' }
  | { status: 'refused'; reason: string }
);

/** The fixed denials a scoped read can raise — request-shape refusals, never store internals. */
const BOARD_READ_REFUSALS = new Set([
  'Thread missing or peer has not joined',
  'Invalid bus identifier',
  'Invalid bus peer identifier',
  'Bus peer is absent from the peer registry',
]);

/**
 * One scoped board read through the shared `BusBoard` methods the CLI
 * dispatches — `pending`, `listThreads`, `readThread` (both pendingOnly
 * forms), `hops`, `receipts`, `listTasks` and `inspect` — under the
 * identical filter assembly `cmdFleetBus` builds, so path derivation, missing/unavailable
 * honesty, per-op filter scope, sender-resolution split, page bounds and
 * denial mapping can never diverge between the surfaces. `limit` pages the
 * six row-list ops through `busBoardPageRows` exactly like the CLI;
 * `pending`'s digest already caps its own item lists. A throwing board
 * method maps to `refused` only for the fixed membership/identifier
 * denials; every other failure is `unavailable`, never an empty page.
 */
export async function readAgentBusBoardRead(
  args: AgentBusBoardReadArgs,
  deps: AgentBusBoardReadDeps = {},
): Promise<AgentBusBoardReadResult> {
  const meta: AgentBusBoardReadMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted',
    authority: 'none', generatedAt: new Date().toISOString(),
  };
  const opened = (deps.open ?? openAgentBusBoardRead)();
  if (opened.status !== 'ok') return { ...meta, status: opened.status };
  const peer = args.peer ?? opened.defaultPeer;
  const deliveryFilter: BusBoardDeliveryFilter = {
    ...(args.since === undefined ? {} : { sinceMs: args.since }),
    ...(args.before === undefined ? {} : { beforeMs: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.id === undefined ? {} : { id: args.id }),
  };
  const receiptFilter: BusBoardReceiptFilter = {
    ...(args.since === undefined ? {} : { sinceMs: args.since }),
    ...(args.before === undefined ? {} : { beforeMs: args.before }),
    ...(args.id === undefined ? {} : { id: args.id }),
  };
  let result: unknown;
  try {
    switch (args.op) {
      case 'pending': {
        // The pending op's sender pair takes agent refs resolved through
        // the identity registry — the rule every other bus read's sender
        // filter applies — while the thread delivery reads keep exact peer
        // labels, so the registry read runs only for the op that consumes it.
        const sender = busBoardPendingSender(
          { from: args.from, excludeFrom: args.excludeFrom }, { root: opened.fleetRoot });
        result = opened.board.pending(peer, Date.now(), args.job, args.contains, args.since, args.before, sender, args.id);
        break;
      }
      case 'threads': result = opened.board.listThreads(peer, args.contains, args.job); break;
      case 'thread': result = opened.board.readThread(peer, args.thread!, false, deliveryFilter); break;
      case 'thread-pending': result = opened.board.readThread(peer, args.thread!, true, deliveryFilter); break;
      case 'thread-hops': result = opened.board.hops(peer, args.thread!, deliveryFilter); break;
      case 'thread-receipts': result = opened.board.receipts(peer, args.thread!, receiptFilter); break;
      case 'tasks': result = opened.board.listTasks(peer, args.thread!, args.contains, args.job); break;
      case 'capacity': {
        // The store's own write-wall probe — `inspect()`'s committed
        // `state.json` byte size and collection row counts, the same
        // lock-free read `readBusBoardCapacity` wraps for the
        // store-capacity inbox source, projected to its exact field set.
        // A null summary is a verified-absent board (state.json gone
        // between the open probe and this read); a throw — unsafe,
        // unreadable or invalid store, disabled event bus — maps to
        // 'unavailable' through the shared catch, never an invented zero.
        const summary = opened.board.inspect();
        if (summary === null) return { ...meta, status: 'missing' };
        result = {
          bytes: summary.bytes,
          threads: summary.threads,
          tasks: summary.tasks,
          deliveries: summary.deliveries,
          receipts: summary.receipts,
        };
        break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (BOARD_READ_REFUSALS.has(message)) return { ...meta, status: 'refused', reason: message };
    return { ...meta, status: 'unavailable' };
  }
  let matched: number | undefined;
  let omitted: number | undefined;
  if (args.limit !== undefined && Array.isArray(result)) {
    const paged = busBoardPageRows(result, args.limit);
    result = paged.rows;
    matched = paged.matched;
    omitted = paged.omitted;
  }
  return {
    ...meta, status: 'ok', op: args.op, peer, result,
    ...(matched === undefined ? {} : { matched, omitted }),
  };
}

/**
 * Execute one `ashlr_agent_bus_board_read` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * scoped read — `missing`, `unavailable` and `refused` keep their own
 * status rather than an invented empty page.
 */
export async function handleAgentBusBoardReadTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBoardReadArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusBoardRead(parsed);
}
