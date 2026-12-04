/**
 * Agent-bus board MCP adapter: the shared task board's fleet-wide pending
 * digest — `readBusBoardPending`/`BusBoard.pendingAll`, the same read
 * `phm bus board pending`, `phm comms inbox`'s board source and
 * `phm agents bus work mine`'s board section serve. Every other native bus
 * read reports board work only inside its own slice —
 * `ashlr_agent_bus_work` needs the agent's labels ahead of time and
 * narrows the digest to them, `ashlr_comms_inbox` flattens the digest into
 * ranked items inside its capped mixed page, and `fleet_work_board`
 * classifies durable bus requests — a different board entirely — so none
 * answers "what is pending on the shared board, fleet-wide, for this job"
 * in one call. This tool is the board digest's own read: every
 * unacknowledged delivery across every thread and every task whose
 * observed hold is not `held`, under the board digest's shared filters.
 *
 * Served twice off this one implementation: `fleet_bus_board` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-board.ts`
 * shim) and `ashlr_agent_bus_board` on the native `phm mcp` gateway
 * (`handleAgentBusBoardTool`), so the two surfaces can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. Without
 * it an MCP-connected agent on the native gateway could read the work
 * feed, the inbox and the per-agent digest but had to shell out to `phm`
 * or reach for the isolated fleet server to see the pending board — the
 * task-and-delivery ledger `thread ack` and `hops` cite.
 *
 * Every filter validates before any store read and maps onto the same
 * `BusBoardPendingReadOptions` fields the CLI flags and the fleet tool
 * fill, so an MCP client can never disagree with them about what a value
 * means: `job` keeps only threads carrying a task whose fleet `itemId`
 * cites it (the same citation rule `work mine --job` applies, with
 * `peers` then reporting only that job's thread members); `id` keeps only
 * the unacknowledged delivery whose stored envelope id — the id `thread
 * ack` and `hops` report — strictly equals it, the same exact
 * retained-envelope match every bus read's `id` applies, board tasks
 * recording no envelope id and never matching under it; `contains` keeps
 * only rows whose scrubbed display text carries the needle as a
 * case-insensitive substring — the same `--contains` rule every bus read
 * shares; `since`/`before` resolve through the shared `15m`/`2h`/`1d`/
 * epoch-ms/ISO grammar into one `[since, before)` window on delivery
 * `createdAt` — board tasks carry no timestamp, so under a time bound the
 * task list is provably empty rather than padded with undated rows, and
 * thread rollups list only while a surviving delivery remains;
 * `from`/`excludeFrom` are the sender filters every bus read shares,
 * resolved through the server-owned identity registry under the same
 * fleet root the board derives from — a handle, `agent:` address, stable
 * id or alias of one registered identity keeps or drops every delivery
 * whose `sender` label belongs to that identity, an unresolvable ref or
 * unreadable registry keeps exact-label matching so unknown identity
 * state never widens the read, and the two compose include-then-exclude
 * so a sender both included and excluded matches nothing. Board tasks
 * record no author, so under `from` they never match while under
 * `excludeFrom` they stay listed — nothing proves a task came from the
 * excluded sender.
 *
 * The result reports `source` missing (verified-empty — no `state.json`
 * was ever written), available or unavailable — an unreadable board,
 * malformed config, relative path override or disabled event bus is never
 * an invented empty digest — plus the digest's `peers`, `claims` read
 * state, thread rollups and the deliveries/tasks `matched` totals with
 * 50-item caps and `truncated` flags; every task `hold` is
 * open/held/ambiguous/unknown under the shared-queue claim index —
 * `unknown` never proven open — and item `content.text` stays the stored
 * untrusted text: canonical envelope JSON for deliveries, titles for
 * tasks and threads.
 *
 * Read-only: no caller root, path or cwd is accepted — the board, queue
 * and registry roots stay server-owned — and the tool never posts, acks,
 * claims a task, hands off or releases; the digest takes the board's
 * local read lock but writes nothing and never acknowledges a delivery.
 * Routing labels are data, never authenticated identity; claims
 * coordinate scope and grant no execution, claim, merge, push, spend or
 * dispatch authority.
 */
import { busReadContains } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  readBusBoardPending,
  type BusBoardPendingRead, type BusBoardPendingReadOptions,
} from '../fleet/bus-board.js';

/** The printable-label rule `job`, `id`, `from` and `excludeFrom` share — the same bound every bus read applies. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const BOARD_KEYS = new Set(['job', 'id', 'contains', 'since', 'before', 'from', 'excludeFrom']);

export interface AgentBusBoardArgs {
  /** Keep only threads carrying a task whose fleet itemId cites this job id — the same citation rule the work-mine board section applies. */
  job?: string;
  /** Keep only the unacknowledged delivery whose stored envelope id strictly equals this value — the same exact retained-envelope match `phm bus board pending --id` applies; board tasks record no envelope id and never match under it. */
  id?: string;
  /** Keep only rows whose scrubbed display text carries this needle — the same `--contains` rule every bus read shares. */
  contains?: string;
  /** Keep only deliveries whose createdAt reaches this epoch-ms cutoff — the shared `since` grammar resolved once; tasks never match under it. */
  since?: number;
  /** Keep only deliveries recorded strictly before this epoch-ms cutoff — the exclusive `before` bound composing with `since` into one [since, before) window; tasks never match under it. */
  before?: number;
  /** Keep only deliveries sent under any registered spelling of this agent ref — the same sender-inclusion rule every bus read's `from` applies. */
  from?: string;
  /** Drop deliveries sent under any registered spelling of this agent ref — the same sender-exclusion rule every bus read's `excludeFrom` applies. */
  excludeFrom?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `job`
 * and `id` take the printable routing-label bound every bus read applies
 * — `id` the same envelope-id grammar `phm bus board pending --id`
 * shares — `contains` the bounded free-text needle `busReadContains`
 * normalizes, `since`/`before` the shared `15m`/`2h`/`1d`/epoch-ms/ISO
 * grammar resolved to a safe non-negative epoch-ms integer, and
 * `from`/`excludeFrom` the same printable-label bound every bus sender
 * filter shares. Unknown keys, wrong types, caller roots and malformed
 * values are all refused before the store is touched.
 */
export function parseAgentBusBoardArgs(args: Record<string, unknown>): AgentBusBoardArgs | null {
  if (Object.keys(args).some(key => !BOARD_KEYS.has(key))) return null;
  const parsed: AgentBusBoardArgs = {};
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !BUS_LABEL.test(job)) return null;
    parsed.job = job;
  }
  const id = args.id;
  if (id !== undefined) {
    if (typeof id !== 'string' || !BUS_LABEL.test(id)) return null;
    parsed.id = id;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  for (const bound of [['since', args.since], ['before', args.before]] as const) {
    const [key, raw] = bound;
    if (raw === undefined) continue;
    if (typeof raw !== 'string') return null;
    const resolved = parseSince(raw);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    if (key === 'since') parsed.since = resolved;
    else parsed.before = resolved;
  }
  for (const key of ['from', 'excludeFrom'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    parsed[key] = value;
  }
  return parsed;
}

export interface AgentBusBoardDeps {
  read?: (options: BusBoardPendingReadOptions) => BusBoardPendingRead;
}

interface AgentBusBoardMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared read union with the MCP envelope metadata on every member. */
export type AgentBusBoardResult = AgentBusBoardMeta & BusBoardPendingRead;

/**
 * One fleet-wide board digest through the shared `readBusBoardPending`
 * read — the identical projection `phm bus board pending`,
 * `phm comms inbox`'s board source, `phm agents bus work mine`'s board
 * section and `fleet_bus_board` run, so path derivation,
 * missing/unavailable honesty, filter semantics and hold-state reporting
 * can never diverge between the surfaces. Non-ok results pass through
 * untouched: `missing` stays a verified-empty board and `unavailable` an
 * unreadable one, never an invented empty digest.
 */
export async function readAgentBusBoard(
  args: AgentBusBoardArgs,
  deps: AgentBusBoardDeps = {},
): Promise<AgentBusBoardResult> {
  const read = deps.read ?? readBusBoardPending;
  const result = read({
    ...(args.job === undefined ? {} : { jobId: args.job }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.since === undefined ? {} : { sinceMs: args.since }),
    ...(args.before === undefined ? {} : { beforeMs: args.before }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
  });
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_board` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * board digest verbatim — `missing` and `unavailable` keep their own
 * source rather than an invented empty list.
 */
export async function handleAgentBusBoardTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBoardArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusBoard(parsed);
}
