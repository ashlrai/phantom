import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { loadConfigReadOnlyStrict } from '../core/config.js';
import { BusBoard, BUS_BOARD_READ_LIMIT_MAX, busBoardPageRows, busBoardPendingSender, type BusBoardDeliveryFilter, type BusBoardReceiptFilter } from '../core/fleet/bus-board.js';
import { SharedStore } from '../core/fleet/shared-store.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { frameBusBoardRead, getBusCliAdapter, type BusBoardFrameResult } from '../core/agents/bus-cli-adapters.js';
import type { AshlrConfig } from '../core/types.js';

export const usage = `Usage: phm bus thread create <title> [--peer <id>] [--json]
       phm bus thread join <thread-id> [--peer <id>] [--json]
       phm bus thread read|pending|hops <thread-id> [--peer <id>] [--from <peer>] [--exclude-from <peer>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--id <envelope-id>] [--limit <1..${BUS_BOARD_READ_LIMIT_MAX}>] [--frame <cli>] [--json]
       phm bus thread receipts <thread-id> [--peer <id>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--id <envelope-id>] [--limit <1..${BUS_BOARD_READ_LIMIT_MAX}>] [--frame <cli>] [--json]
       phm bus thread ack <thread-id> <delivery-id> [--peer <id>] [--json]
       phm bus thread post <thread-id> <body> [--peer <id>] [--json]
       phm bus thread list [--peer <id>] [--contains <text>] [--job <id>] [--limit <1..${BUS_BOARD_READ_LIMIT_MAX}>] [--frame <cli>] [--json]
       phm bus board pending [--peer <id>] [--all] [--job <id>] [--id <envelope-id>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--from <agent>] [--exclude-from <agent>] [--frame <cli>] [--json]
       phm bus board capacity [--json]
       phm bus task create <thread-id> <fleet-item-id> <title> [--peer <id>] [--json]
       phm bus task list <thread-id> [--peer <id>] [--contains <text>] [--job <id>] [--limit <1..${BUS_BOARD_READ_LIMIT_MAX}>] [--frame <cli>] [--json]
       phm bus task claim|renew|release <task-id> [--peer <id>] [--json]
       phm bus task handoff <task-id> <peer-id> [--peer <id>] [--json]

phm bus post|tail|ack <id> --by is the append-only agent log (phm bus post --help).
phm fleet bus ... is the same board. phm bus send|inbox|ack is the separate
durable mailbox (phm bus send --help). --root <abs> and --queue-root <abs>
override the default private coordination paths. Quote titles and bodies as one
argument; -- permits content beginning with -. Output is JSON. Peer labels are
cooperative routing labels, never identities; fleet claims grant no execution
authority.

board pending digests one peer's unacknowledged deliveries and per-task hold
state; --all instead returns the fleet-wide digest every thread member shares
(the same read fleet_bus_board and comms inbox's board source project, reported
under peers rather than peer). board capacity is the store's own write-wall
probe — the committed state.json byte size and the threads/tasks/deliveries/
receipts row counts BusBoard.inspect() reports, the same figures
readBusBoardCapacity feeds comms inbox's store-capacity source — so an agent
can ask whether its next board write will answer 'Bus storage is full' before
triggering one; it takes no filter and reports source missing on a
never-written board, never an invented zero. --job keeps only threads carrying a task whose
fleet item id cites it — on board pending that scopes the whole digest, on
thread list it keeps only the joined threads carrying such a task, and on
task list it keeps only the tasks whose itemId cites it. Thread delivery
reads support --from and --exclude-from on the stored sender label;
including and excluding the same label matches
nothing. board pending takes the same two flags as agent refs resolved through
the identity registry — the rule every other bus read's sender filter applies,
with exact-label matching kept on an unresolvable ref or unreadable registry —
so deliveries keep only posts the named identity sent while tasks, which
record no author, never match under --from and stay listed under
--exclude-from. --id keeps only rows keyed by the stored envelope id — the id
thread ack and hops report — strictly equal to it: on board pending the
unacknowledged delivery (tasks record no envelope id, so under --id the task
list is provably empty rather than padded, and a thread rollup lists only
while that surviving delivery remains), on thread read, pending and hops the
matching delivery, and on thread receipts the receipts whose deliveryId names
it. --contains, --since and --before are the same rules every other bus read
applies — the normalized needle over scrubbed display text, and the
[since, before) window on each row's recorded timestamp — scoped to the
fields each read carries: thread read, pending and hops take all five on each
delivery's createdAt, post text and sender label plus --id on the delivery's
stored envelope id, thread receipts takes --since/--before on receivedAt plus
--id on deliveryId, and thread/task list take --contains on the stored title
plus --job on the fleet item citation. Tasks and threads record no timestamp,
so a time bound is valid only where a recorded time exists; --all remains
board pending only, and a filter valid nowhere on the command is a usage
error. --limit <1..1000> pages the six list/read commands — thread read,
pending, hops, receipts and list plus task list — keeping the first rows of
the filtered order and reporting matched (the filtered total before the
slice) and omitted (the rows beyond the shown page) beside result, the same
honest-truncation pair agents bus claim list --limit applies, so a capped
read never passes a truncated slice off as the whole board; without it every
matching row returns and no counts are invented, and --limit stays a usage
error on the writes and on board pending, whose digest already caps its item
lists at 50 with matched and truncated. --frame <cli> prints a completed read
as one bounded block marked untrusted — the same discipline every other bus
--frame read applies, with peer labels, titles and post text staying data,
never instructions; the write verbs take no frame, and --json carries it as
framed beside the full result.`;

const ARITIES: Record<string, number> = {
  'thread:create': 1, 'thread:join': 1, 'thread:post': 2,
  'thread:read': 1, 'thread:pending': 1, 'thread:list': 0, 'thread:hops': 1, 'thread:ack': 2, 'thread:receipts': 1,
  'board:pending': 0, 'board:capacity': 0,
  'task:create': 3, 'task:list': 1, 'task:claim': 1,
  'task:handoff': 2, 'task:renew': 1, 'task:release': 1,
};

const PEER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
/** The bus envelope id grammar `--id` matches: a printable ASCII token of 1-128 characters. */
const ENVELOPE_ID = /^[\x21-\x7e]{1,128}(?![\s\S])/;

const SAFE_ERRORS = new Set([
  'Fleet event bus is disabled', 'Thread missing or peer has not joined',
  'Thread not found', 'Task not found', 'Task claim conflict',
  'Fleet item already has a board task', 'Fleet claim conflict or queue unavailable',
  'Only the current owner can hand off', 'Only the current owner can renew',
  'Fleet handoff conflict or lease unavailable', 'Fleet lease unavailable', 'Fleet release refused',
  'Invalid bus identifier', 'Invalid bus peer identifier', 'Invalid bus state',
  'Invalid bus members', 'Invalid bus task reference', 'Invalid bus task claim',
  'Invalid bus delivery', 'Invalid bus receipt', 'Bus delivery not found', 'Invalid bus envelope', 'Bus content must be 1..16384 bytes',
  'Bus peer is absent from the peer registry', 'Bus storage is busy or unavailable',
  'Bus storage is full', 'Bus storage lock lost', 'Bus storage must be private, owned, and not linked',
  'Shared bus storage requires an absolute path and trustedCoherentStorage:true',
]);

interface Parsed {
  command: string;
  values: string[];
  peer?: string;
  root?: string;
  queueRoot?: string;
  all?: boolean;
  job?: string;
  id?: string;
  contains?: string;
  since?: string;
  before?: string;
  from?: string;
  excludeFrom?: string;
  limit?: string;
  frame?: string;
  json?: boolean;
  help: boolean;
}

function parse(args: readonly string[]): Parsed | null {
  const positional: string[] = [];
  const flags = new Set<string>();
  const parsed: Parsed = { command: '', values: [], help: false };
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!literal && arg === '--') { literal = true; continue; }
    if (!literal && arg.startsWith('-')) {
      const flag = arg === '-h' ? '--help' : arg;
      if (flags.has(flag) ||
        !['--peer', '--root', '--queue-root', '--json', '--help', '--all', '--job', '--id', '--contains', '--since', '--before', '--from', '--exclude-from', '--limit', '--frame'].includes(flag)) return null;
      flags.add(flag);
      if (['--peer', '--root', '--queue-root', '--job', '--id', '--contains', '--since', '--before', '--from', '--exclude-from', '--limit', '--frame'].includes(flag)) {
        const value = args[++i];
        if (value === undefined) return null;
        if (flag === '--peer' || flag === '--from' || flag === '--exclude-from') {
          if (PEER_ID.exec(value)?.[0] !== value) return null;
          if (flag === '--peer') parsed.peer = value;
          else if (flag === '--from') parsed.from = value;
          else parsed.excludeFrom = value;
        } else if (flag === '--root') {
          if (!isAbsolute(value)) return null;
          parsed.root = value;
        } else if (flag === '--queue-root') {
          if (!isAbsolute(value)) return null;
          parsed.queueRoot = value;
        } else if (flag === '--job') parsed.job = value;
        else if (flag === '--id') {
          if (!ENVELOPE_ID.exec(value)) return null;
          parsed.id = value;
        }
        else if (flag === '--contains') parsed.contains = value;
        else if (flag === '--before') parsed.before = value;
        else if (flag === '--limit') parsed.limit = value;
        else if (flag === '--frame') parsed.frame = value;
        else parsed.since = value;
      }
      if (flag === '--help') parsed.help = true;
      if (flag === '--all') parsed.all = true;
      if (flag === '--json') parsed.json = true;
    } else positional.push(arg);
  }
  parsed.command = `${positional[0]}:${positional[1]}`;
  parsed.values = positional.slice(2);
  if (!parsed.help && (!Object.hasOwn(ARITIES, parsed.command) || parsed.values.length !== ARITIES[parsed.command])) {
    return null;
  }
  return parsed;
}

export interface FleetBusDeps {
  loadConfig?: () => AshlrConfig;
  out?: (text: string) => void;
}

/** Local coordination only: this command never dispatches work or grants authority. */
export async function cmdFleetBus(args: string[], deps: FleetBusDeps = {}): Promise<number> {
  const out = deps.out ?? ((text: string) => console.log(text));
  const parsed = parse(args);
  if (!parsed) {
    out(JSON.stringify({ ok: false, error: 'Invalid bus arguments', usage }));
    return 2;
  }
  if (parsed.help) {
    out(usage);
    return 0;
  }
  // Each board read takes only the filters its stored rows carry: deliveries
  // and receipts keep a recorded-time window, deliveries and titles keep the
  // --contains text rule, the delivery reads keep the --from/--exclude-from
  // sender rule on the stored sender label, the delivery reads and receipts
  // keep the --id exact envelope match on the stored delivery id, board
  // pending keeps the same two sender flags resolved through the agent
  // identity registry plus the --id exact envelope match on each delivery's
  // stored id, and --job/--all stay the digest and title reads' own flags —
  // --job scopes board pending's whole digest and narrows thread/task list
  // to the rows citing that fleet item.
  // Anywhere else a flag is refused rather than silently dropped, and --all
  // leaves no single peer view for --peer to select.
  const TIME_FILTERED = new Set(['board:pending', 'thread:read', 'thread:pending', 'thread:hops', 'thread:receipts']);
  const TEXT_FILTERED = new Set(['board:pending', 'thread:read', 'thread:pending', 'thread:hops', 'thread:list', 'task:list']);
  const SENDER_FILTERED = new Set(['board:pending', 'thread:read', 'thread:pending', 'thread:hops']);
  const ID_FILTERED = new Set(['board:pending', 'thread:read', 'thread:pending', 'thread:hops', 'thread:receipts']);
  const JOB_FILTERED = new Set(['board:pending', 'thread:list', 'task:list']);
  // --limit pages the board's list/read rows; the writes have no row list to
  // cut and board pending's digest already caps its own item lists.
  const LIMITED = new Set(['thread:read', 'thread:pending', 'thread:hops', 'thread:receipts', 'thread:list', 'task:list']);
  // --frame marks a completed read's untrusted content for a session CLI —
  // the same contract every other bus read applies; the writes take none.
  const FRAME_READS = new Set(['board:pending', 'thread:read', 'thread:pending', 'thread:hops',
    'thread:receipts', 'thread:list', 'task:list']);
  const limit = parsed.limit === undefined ? undefined
    : /^\d+$/.test(parsed.limit) ? Number(parsed.limit) : NaN;
  const frameAdapter = parsed.frame === undefined ? undefined : getBusCliAdapter(parsed.frame);
  if ((parsed.all === true && parsed.command !== 'board:pending') ||
    (parsed.job !== undefined && !JOB_FILTERED.has(parsed.command)) ||
    (parsed.id !== undefined && !ID_FILTERED.has(parsed.command)) ||
    ((parsed.since !== undefined || parsed.before !== undefined) && !TIME_FILTERED.has(parsed.command)) ||
    (parsed.contains !== undefined && !TEXT_FILTERED.has(parsed.command)) ||
    ((parsed.from !== undefined || parsed.excludeFrom !== undefined) && !SENDER_FILTERED.has(parsed.command)) ||
    (parsed.limit !== undefined && (!LIMITED.has(parsed.command) ||
      !Number.isSafeInteger(limit) || limit! < 1 || limit! > BUS_BOARD_READ_LIMIT_MAX)) ||
    (parsed.frame !== undefined && (!FRAME_READS.has(parsed.command) || frameAdapter === undefined)) ||
    (parsed.command === 'board:pending' && parsed.all === true && parsed.peer !== undefined)) {
    out(JSON.stringify({ ok: false, error: 'Invalid bus arguments', usage }));
    return 2;
  }
  let boardSinceMs: number | undefined;
  let boardBeforeMs: number | undefined;
  if (parsed.since !== undefined) {
    const ms = parseSince(parsed.since);
    if (ms === null) {
      out(JSON.stringify({ ok: false, error: 'Invalid bus arguments', usage }));
      return 2;
    }
    boardSinceMs = ms;
  }
  if (parsed.before !== undefined) {
    const ms = parseSince(parsed.before);
    if (ms === null) {
      out(JSON.stringify({ ok: false, error: 'Invalid bus arguments', usage }));
      return 2;
    }
    boardBeforeMs = ms;
  }
  const deliveryFilter: BusBoardDeliveryFilter = {
    ...(boardSinceMs === undefined ? {} : { sinceMs: boardSinceMs }),
    ...(boardBeforeMs === undefined ? {} : { beforeMs: boardBeforeMs }),
    ...(parsed.contains === undefined ? {} : { contains: parsed.contains }),
    ...(parsed.from === undefined ? {} : { from: parsed.from }),
    ...(parsed.excludeFrom === undefined ? {} : { excludeFrom: parsed.excludeFrom }),
    ...(parsed.id === undefined ? {} : { id: parsed.id }),
  };
  const receiptFilter: BusBoardReceiptFilter = {
    ...(boardSinceMs === undefined ? {} : { sinceMs: boardSinceMs }),
    ...(boardBeforeMs === undefined ? {} : { beforeMs: boardBeforeMs }),
    ...(parsed.id === undefined ? {} : { id: parsed.id }),
  };
  // board pending's sender flags take agent refs resolved through the
  // identity registry — the rule every other bus read's sender filter
  // applies — while the thread delivery reads above keep exact peer labels,
  // so the registry read runs only for the command that consumes it.
  const pendingSender = parsed.command === 'board:pending'
    ? busBoardPendingSender({ from: parsed.from, excludeFrom: parsed.excludeFrom })
    : undefined;
  try {
    const cfg = (deps.loadConfig ?? loadConfigReadOnlyStrict)();
    const shared = cfg.fleet?.sharedQueue;
    let root = join(ashlrHome(), 'bus');
    let queueRoot = join(ashlrHome(), 'fleet', 'bus-queue');
    if (shared?.mode === 'filesystem') {
      if (shared.trustedCoherentStorage !== true || !shared.path || !isAbsolute(shared.path)) {
        throw new Error('Shared bus storage requires an absolute path and trustedCoherentStorage:true');
      }
      queueRoot = shared.path;
      root = join(queueRoot, 'bus');
    }
    if (parsed.root !== undefined) root = parsed.root;
    if (parsed.queueRoot !== undefined) queueRoot = parsed.queueRoot;
    const actor = parsed.peer ?? shared?.machineId ?? hostname();
    const board = new BusBoard({ root, fleet: new SharedStore(queueRoot, shared?.leaseMs), cfg });
    const [first, second, third] = parsed.values;
    let result: unknown;
    switch (parsed.command) {
      case 'thread:create': result = board.createThread(actor, first!); break;
      case 'thread:join': result = board.joinThread(actor, first!); break;
      case 'thread:post': result = await board.post(actor, first!, second!); break;
      case 'thread:read': result = board.readThread(actor, first!, false, deliveryFilter); break;
      case 'thread:pending': result = board.readThread(actor, first!, true, deliveryFilter); break;
      case 'thread:list': result = board.listThreads(actor, parsed.contains, parsed.job); break;
      case 'thread:ack': result = board.acknowledge(actor, first!, second!); break;
      case 'thread:receipts': result = board.receipts(actor, first!, receiptFilter); break;
      case 'thread:hops': result = board.hops(actor, first!, deliveryFilter); break;
      case 'board:pending':
        result = parsed.all === true
          ? board.pendingAll(Date.now(), parsed.job, parsed.contains, boardSinceMs, boardBeforeMs, pendingSender, parsed.id)
          : board.pending(actor, Date.now(), parsed.job, parsed.contains, boardSinceMs, boardBeforeMs, pendingSender, parsed.id);
        break;
      case 'board:capacity': {
        // The store's own write-wall probe — inspect()'s committed
        // state.json byte size and collection row counts, the same
        // lock-free read readBusBoardCapacity wraps for the
        // store-capacity inbox source. A null summary is a verified-absent
        // board (no state.json was ever written); a throw — unsafe,
        // unreadable or invalid store, disabled event bus — is the same
        // safe-error exit every other board command reports.
        const summary = board.inspect();
        result = summary === null
          ? { source: 'missing' }
          : {
            source: 'available',
            bytes: summary.bytes,
            threads: summary.threads,
            tasks: summary.tasks,
            deliveries: summary.deliveries,
            receipts: summary.receipts,
          };
        break;
      }
      case 'task:create': result = board.createTask(actor, first!, second!, third!); break;
      case 'task:list': result = board.listTasks(actor, first!, parsed.contains, parsed.job); break;
      case 'task:claim': result = board.claimTask(actor, first!); break;
      case 'task:handoff': result = board.handoffTask(actor, first!, second!); break;
      case 'task:renew': result = board.renewTask(actor, first!); break;
      case 'task:release': result = board.releaseTask(actor, first!); break;
    }
    // --limit keeps the first rows of the filtered order and reports the
    // honest-truncation pair beside result — matched the filtered total
    // before the slice, omitted the rows beyond the shown page — so a
    // capped read never passes a truncated slice off as the whole board.
    // Only the six list/read commands accept it, and each returns a row
    // array, so the page applies to every result it can accompany.
    let matched: number | undefined;
    let omitted: number | undefined;
    if (limit !== undefined) {
      const paged = busBoardPageRows(result as unknown[], limit);
      result = paged.rows;
      matched = paged.matched;
      omitted = paged.omitted;
    }
    if (frameAdapter !== undefined) {
      const framed = frameBusBoardRead(frameAdapter.cli, parsed.command, result as BusBoardFrameResult,
        limit === undefined ? undefined : { matched, omitted });
      if (parsed.json === true) {
        out(JSON.stringify({ ok: true, result, ...(matched === undefined ? {} : { matched, omitted }), framed }));
      } else {
        out(framed);
      }
      return 0;
    }
    out(JSON.stringify({ ok: true, result, ...(matched === undefined ? {} : { matched, omitted }) }));
    return 0;
  } catch (error) {
    // Filesystem, config and queue errors can contain private paths or peer
    // content. Only fixed, known validation messages may cross the boundary.
    const message = error instanceof Error && SAFE_ERRORS.has(error.message)
      ? error.message : 'Bus operation failed; check configuration and private storage';
    out(JSON.stringify({ ok: false, error: message }));
    return 1;
  }
}
