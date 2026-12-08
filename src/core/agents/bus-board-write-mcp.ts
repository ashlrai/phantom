/**
 * Agent-bus board write MCP adapter: the shared task board's write verbs —
 * the `phm bus thread create|join|post|ack` and `phm bus task
 * create|claim|handoff|renew|release` commands — where
 * `ashlr_agent_bus_board`/`fleet_bus_board` serve only the fleet-wide
 * `BusBoard.pendingAll` digest and `ashlr_agent_bus_board_read`/
 * `fleet_bus_board_read` serve only the scoped reads: an agent that saw
 * board work in either read had to shell out to `phm` for every mutation —
 * opening a thread, joining one, posting to it, acknowledging a delivery,
 * filing a task or moving its fleet claim — breaking the board half of the
 * coordination loop for an agent that only speaks MCP. The read adapter's
 * own contract left these verbs CLI-only ("posting, acknowledging,
 * claiming, handing off and releasing are never exposed here"); this tool
 * is that missing half, native-gateway only — the isolated fleet server
 * stays read-only by design ("no gateway discovery, forwarding, or
 * mutation tools"), so no `fleet_*` shim exists and the two surfaces can
 * never disagree because there is only one.
 *
 * Served once on the native `phm mcp` gateway as
 * `ashlr_agent_bus_board_write`, dispatching by `op` to the same `BusBoard`
 * methods `cmdFleetBus` calls, so path derivation, validation, denial
 * mapping and receipt shapes can never diverge between the surfaces.
 * `op` is required and selects exactly one write: `thread-create`,
 * `thread-join`, `thread-post` and `thread-ack` are the four thread
 * mutations (`thread` names the thread id, `deliveryId` the stored
 * delivery `thread ack` consumes, `body` the post text) and `task-create`,
 * `task-claim`, `task-handoff`, `task-renew` and `task-release` the five
 * task mutations (`task` the task id, `itemId` the fleet item citation
 * `task create` records, `title` its board title, `recipient` the peer
 * label `task handoff` moves the claim to). `peer` is the board label
 * every op runs as — default the configured `fleet.sharedQueue.machineId`
 * or hostname, the same default `phm bus` applies — and every other key
 * is refused per op, so a caller root, path, cwd or clock can never
 * retarget the board, queue or claim stores: they stay server-owned at
 * the `busBoardStoragePaths` derivation the CLI, both read adapters and
 * `readBusBoardPending` share.
 *
 * Validation mirrors the CLI's own order: id-shaped fields (`peer`,
 * `thread`, `deliveryId`, `itemId`, `task`, `recipient`) take the board's
 * `ID_RE` grammar — the same /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/ every
 * bus peer and identifier read shares — and `title`/`body` take
 * `boardBody`'s non-blank 1..16384-byte rule, all checked before any store
 * read; the `BusBoard` methods then re-validate under their writer lock
 * exactly as they do for the CLI. A write on a board that was never used
 * creates it — the same first-write `state.json` the CLI produces — while
 * an unreadable board, malformed config, relative path override, disabled
 * event bus or busy store reports `unavailable`, never an invented
 * receipt.
 *
 * The result reports `status` ok with the op's own return value verbatim
 * under `result` — `{id}` for thread-create, `{id, members}` for
 * thread-join, `{delivered, envelopeIds, unlogged}` for thread-post, the
 * `BoardReceipt` for thread-ack and the `BusTaskView` — owner peer,
 * epoch and leaseUntil only, never the claim's capability material — for
 * the task ops — plus the resolved `peer`; `unavailable` for
 * store/config/internal failures; or `refused` with one of the board's
 * fixed safe denial messages (membership, ownership, claim conflict,
 * not-found, identifier/content shape), never store internals. There is
 * no `missing` verdict: a write creates the board it mutates. Append-class:
 * the tool def's `safety:'append'` makes the native pipeline refuse every
 * op under KILL before the handler runs, and `thread-post`'s deliveries
 * plus the task ops' fleet leases and coordination rows are the same
 * local coordination writes the CLI performs — they coordinate scope only
 * and grant no execution, merge, push, spend or dispatch authority;
 * routing labels are data, never authenticated identity, and every stored
 * title/body stays untrusted text under its `trust:'untrusted'` frame.
 */
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import type { AshlrConfig } from '../types.js';
import { BusBoard, busBoardStoragePaths } from '../fleet/bus-board.js';
import { SharedStore } from '../fleet/shared-store.js';

/** The board identifier grammar every id-shaped write argument shares — the CLI's PEER_ID rule and bus-board's ID_RE, identical. */
const BOARD_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
/** `boardBody`'s bound: a non-blank string of at most 16 KiB. */
const BOARD_BODY_MAX_BYTES = 16_384;

export const AGENT_BUS_BOARD_WRITE_OPS = [
  'thread-create', 'thread-join', 'thread-post', 'thread-ack',
  'task-create', 'task-claim', 'task-handoff', 'task-renew', 'task-release',
] as const;
export type AgentBusBoardWriteOp = typeof AGENT_BUS_BOARD_WRITE_OPS[number];

const OPS = new Set<string>(AGENT_BUS_BOARD_WRITE_OPS);

/**
 * The exact argument keys each op accepts — the same positionals the
 * matching `phm bus` verb takes (`thread create <title>`,
 * `thread join|read|post|ack <thread-id> [<delivery-id>|<body>]`,
 * `task create <thread-id> <item-id> <title>`,
 * `task claim|renew|release <task-id>`, `task handoff <task-id>
 * <peer-id>`) folded onto named fields plus the shared `peer` actor
 * label. Anything else — a caller `root`, `queueRoot`, `runsDir`, `cwd`,
 * clock or a field the verb does not have — is refused before dispatch,
 * so no store path or option can be retargeted or smuggled past the
 * CLI's own rules.
 */
const OP_KEYS: Record<AgentBusBoardWriteOp, readonly string[]> = {
  'thread-create': ['op', 'peer', 'title'],
  'thread-join': ['op', 'peer', 'thread'],
  'thread-post': ['op', 'peer', 'thread', 'body'],
  'thread-ack': ['op', 'peer', 'thread', 'deliveryId'],
  'task-create': ['op', 'peer', 'thread', 'itemId', 'title'],
  'task-claim': ['op', 'peer', 'task'],
  'task-handoff': ['op', 'peer', 'task', 'recipient'],
  'task-renew': ['op', 'peer', 'task'],
  'task-release': ['op', 'peer', 'task'],
};

export interface AgentBusBoardWriteArgs {
  /** The board write to run — one of AGENT_BUS_BOARD_WRITE_OPS. */
  op: AgentBusBoardWriteOp;
  /** The board peer label the op runs as — default the configured machineId or hostname. */
  peer?: string;
  /** The thread/task title — `thread-create` and `task-create` only. */
  title?: string;
  /** The thread id — the four thread mutations and `task-create` only. */
  thread?: string;
  /** The post body text — `thread-post` only. */
  body?: string;
  /** The stored delivery id `thread ack` acknowledges — `thread-ack` only. */
  deliveryId?: string;
  /** The fleet item id `task create` records — `task-create` only. */
  itemId?: string;
  /** The task id — the five task mutations only. */
  task?: string;
  /** The peer label `task handoff` moves the claim to — `task-handoff` only. */
  recipient?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` must
 * be one of the nine writes; every other key must be a field the op's CLI
 * counterpart takes — the per-op allowlist above — with id-shaped fields
 * under the board identifier grammar and `title`/`body` under
 * `boardBody`'s non-blank 16 KiB bound. Unknown keys, caller roots, wrong
 * types, out-of-scope fields and missing required fields are all refused
 * before the store is touched.
 */
export function parseAgentBusBoardWriteArgs(args: Record<string, unknown>): AgentBusBoardWriteArgs | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const op = args.op;
  if (typeof op !== 'string' || !OPS.has(op)) return null;
  const opName = op as AgentBusBoardWriteOp;
  const allowed = OP_KEYS[opName];
  const parsed: AgentBusBoardWriteArgs = { op: opName };
  // Every writable field is `string | undefined`, so one narrowed union
  // covers them all; `op` already continued above.
  type FieldKey = Exclude<keyof AgentBusBoardWriteArgs, 'op'>;
  for (const [key, value] of Object.entries(args)) {
    if (key === 'op') continue;
    if (!allowed.includes(key) || typeof value !== 'string') return null;
    const field = key as FieldKey;
    if (key === 'title' || key === 'body') {
      if (!value.trim() || Buffer.byteLength(value) > BOARD_BODY_MAX_BYTES) return null;
    } else if (!BOARD_ID.test(value)) return null;
    parsed[field] = value;
  }
  switch (opName) {
    case 'thread-create':
      if (parsed.title === undefined) return null;
      break;
    case 'thread-join':
      if (parsed.thread === undefined) return null;
      break;
    case 'thread-post':
      if (parsed.thread === undefined || parsed.body === undefined) return null;
      break;
    case 'thread-ack':
      if (parsed.thread === undefined || parsed.deliveryId === undefined) return null;
      break;
    case 'task-create':
      if (parsed.thread === undefined || parsed.itemId === undefined || parsed.title === undefined) return null;
      break;
    case 'task-claim':
    case 'task-renew':
    case 'task-release':
      if (parsed.task === undefined) return null;
      break;
    case 'task-handoff':
      if (parsed.task === undefined || parsed.recipient === undefined) return null;
      break;
  }
  return parsed;
}

/**
 * The board open every write shares — the same `busBoardStoragePaths`
 * derivation, strict-config honesty and `SharedStore` queue join the read
 * adapter applies, minus its `state.json` pre-check: a write on a board
 * that was never used creates it, exactly as `phm bus thread create` does
 * on a fresh install, so there is no `missing` verdict here. An
 * unreadable config, invalid path derivation or failed board construction
 * is `unavailable` — never an invented receipt. On 'ok' the caller gets
 * the board plus the peer label `phm bus` defaults to —
 * `fleet.sharedQueue.machineId` or the hostname.
 */
export type AgentBusBoardWriteOpen =
  | { status: 'ok'; board: BusBoard; defaultPeer: string }
  | { status: 'unavailable' };

export function openAgentBusBoardWrite(options: { busRoot?: string } = {}): AgentBusBoardWriteOpen {
  let cfg: AshlrConfig;
  try { cfg = loadConfigReadOnlyStrict(); } catch { return { status: 'unavailable' }; }
  const fleetRoot = options.busRoot ?? join(ashlrHome(), 'fleet');
  const paths = busBoardStoragePaths(fleetRoot, cfg);
  if (paths.status !== 'ok') return { status: 'unavailable' };
  try {
    const shared = cfg.fleet?.sharedQueue;
    return {
      status: 'ok',
      board: new BusBoard({
        root: paths.boardRoot,
        fleet: new SharedStore(paths.queueRoot, shared?.leaseMs),
        cfg,
      }),
      defaultPeer: shared?.machineId ?? hostname(),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export interface AgentBusBoardWriteDeps {
  open?: () => AgentBusBoardWriteOpen;
}

interface AgentBusBoardWriteMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/**
 * The write union with the MCP envelope metadata on every member: `ok`
 * carries the op's own return value verbatim under `result` — the same
 * `{id}`/`{id, members}`/`{delivered, envelopeIds, unlogged}`/`BoardReceipt`/
 * `BusTaskView` shapes `cmdFleetBus` prints — plus the resolved `peer`
 * label; `unavailable` keeps the open's or store's own verdict with no
 * `result` invented; `refused` carries one of the board's fixed safe
 * denial messages.
 */
export type AgentBusBoardWriteResult = AgentBusBoardWriteMeta & (
  | { status: 'ok'; op: AgentBusBoardWriteOp; peer: string; result: unknown }
  | { status: 'unavailable' }
  | { status: 'refused'; reason: string }
);

/**
 * The fixed denials a board write can raise — the same membership,
 * ownership, claim-conflict and not-found messages `cmdFleetBus`'s
 * SAFE_ERRORS set passes through, plus the request-shape identifier and
 * content messages the parser already screens (kept so a core-side
 * re-validation can never leak a different verdict). Every other failure —
 * damaged state, busy or full storage, a lost lock, an unavailable claim
 * store, a disabled event bus, config or queue internals — is
 * `unavailable`, never an invented receipt and never raw exception text.
 */
const BOARD_WRITE_REFUSALS = new Set([
  'Thread missing or peer has not joined',
  'Thread not found',
  'Task not found',
  'Task claim conflict',
  'Fleet item already has a board task',
  'Only the current owner can hand off',
  'Only the current owner can renew',
  'Fleet claim conflict or queue unavailable',
  'Fleet handoff conflict or lease unavailable',
  'Fleet lease unavailable',
  'Fleet release refused',
  'Bus delivery not found',
  'Invalid bus identifier',
  'Invalid bus peer identifier',
  'Bus peer is absent from the peer registry',
  'Bus content must be 1..16384 bytes',
]);

/**
 * One board write through the shared `BusBoard` methods the CLI
 * dispatches — `createThread`, `joinThread`, `post`, `acknowledge`,
 * `createTask`, `claimTask`, `handoffTask`, `renewTask` and
 * `releaseTask` — under the identical actor resolution `cmdFleetBus`
 * applies (`peer` argument, then the configured machineId or hostname),
 * so path derivation, per-op validation, denial mapping and receipt
 * shapes can never diverge between the surfaces. A throwing board method
 * maps to `refused` only for the fixed safe denials; every other failure
 * is `unavailable`, never an invented receipt.
 */
export async function writeAgentBusBoard(
  args: AgentBusBoardWriteArgs,
  deps: AgentBusBoardWriteDeps = {},
): Promise<AgentBusBoardWriteResult> {
  const meta: AgentBusBoardWriteMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted',
    authority: 'none', generatedAt: new Date().toISOString(),
  };
  const opened = (deps.open ?? openAgentBusBoardWrite)();
  if (opened.status !== 'ok') return { ...meta, status: 'unavailable' };
  const peer = args.peer ?? opened.defaultPeer;
  const board = opened.board;
  let result: unknown;
  try {
    switch (args.op) {
      case 'thread-create': result = board.createThread(peer, args.title!); break;
      case 'thread-join': result = board.joinThread(peer, args.thread!); break;
      case 'thread-post': result = await board.post(peer, args.thread!, args.body!); break;
      case 'thread-ack': result = board.acknowledge(peer, args.thread!, args.deliveryId!); break;
      case 'task-create': result = board.createTask(peer, args.thread!, args.itemId!, args.title!); break;
      case 'task-claim': result = board.claimTask(peer, args.task!); break;
      case 'task-handoff': result = board.handoffTask(peer, args.task!, args.recipient!); break;
      case 'task-renew': result = board.renewTask(peer, args.task!); break;
      case 'task-release': result = board.releaseTask(peer, args.task!); break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (BOARD_WRITE_REFUSALS.has(message)) return { ...meta, status: 'refused', reason: message };
    return { ...meta, status: 'unavailable' };
  }
  return { ...meta, status: 'ok', op: args.op, peer, result };
}

/**
 * Execute one `ashlr_agent_bus_board_write` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * write's own receipt — `unavailable` and `refused` keep their own status
 * rather than an invented success.
 */
export async function handleAgentBusBoardWriteTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBoardWriteArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return writeAgentBusBoard(parsed);
}
