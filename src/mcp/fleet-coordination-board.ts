/**
 * `fleet_coordination_board` MCP adapter: the whole advisory coordination
 * ledger board — `projectCoordinationBoard` over `readFleetBoard`, the same
 * filtered read `phm fleet coordination board` serves. The ledger's agent
 * labels are coordination names, not bus routing labels: every filter
 * matches the recorded label exactly and nothing resolves through the agent
 * registry.
 *
 * `id`, `from`, `excludeFrom`, `to`, `agent`, `repo`, `since`, `before` and
 * `contains` take the same names and rules the CLI flags share —
 * validation delegates to the one `parseCoordinationBoardFilters` parser,
 * so an MCP client can never disagree with the CLI about what a filter
 * means. Each collection keeps only the rows whose own fields the filter
 * names: claims match id/agent/repo/window/contains, messages match
 * id/from/excludeFrom/to/window/contains and proposals match
 * id/to/repo/window/contains — a filter a collection lacks drops that
 * collection, never fabricates rows. `since` is the inclusive lower bound
 * and `before` the exclusive upper bound composing one `[since, before)`
 * window on each row's recorded stamp (claimedAt for claims, at for
 * messages and proposals).
 *
 * Read-only: the ledger path stays server-owned (`reap: false`, so the read
 * never appends an expiry row), no caller root, path or cwd is accepted, and
 * the tool never posts, assigns, claims, releases, returns or writes. An
 * unreadable ledger projects `state: 'unknown'` with empty lists and
 * `expiredClaims` null — unknown stays unknown, never an invented board;
 * labels and bodies are untrusted coordination data, never authenticated
 * identity or authority.
 */
import { readFleetBoard, type FleetBoard } from '../core/fleet/coordination.js';
import {
  parseCoordinationBoardFilters, projectCoordinationBoard,
  type CoordinationBoardFilterInput, type CoordinationBoardFilters,
} from '../core/fleet/coordination-board-view.js';

const FILTER_KEYS = ['id', 'from', 'excludeFrom', 'to', 'agent', 'repo', 'since', 'before', 'contains'] as const;
const BOARD_KEYS: ReadonlySet<string> = new Set(FILTER_KEYS);

/** Resolved board read — the shared filter set the CLI read applies; every field optional. */
export type FleetCoordinationBoardArgs = CoordinationBoardFilters;

/** The `{v:1, source, asOf}` envelope the tool has always returned, over the filtered board. */
export interface FleetCoordinationBoardView extends FleetBoard {
  v: 1;
  source: 'coordination-ledger';
  asOf: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every value
 * must be a string — the shared `parseCoordinationBoardFilters` then applies
 * the CLI grammar (`id`/`from`/`excludeFrom`/`to`/`agent` the ledger's
 * printable-label bound, `repo` the owner/name shape compared
 * case-insensitively, `since`/`before` the 15m/2h/1d/epoch-ms/ISO time
 * grammar, `contains` a non-empty needle of at most 512 chars). Unknown
 * keys, wrong types and malformed values are all refused before the ledger
 * is touched; an empty argument set reads the whole board exactly as before.
 */
export function parseFleetCoordinationBoardArgs(args: Record<string, unknown>): FleetCoordinationBoardArgs | null {
  if (Object.keys(args).some(key => !BOARD_KEYS.has(key))) return null;
  const input: CoordinationBoardFilterInput = {};
  for (const key of FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseCoordinationBoardFilters(input, Date.now());
  return parsed.ok ? parsed.filters : null;
}

/**
 * One whole-board read through the shared projection — the identical read
 * `phm fleet coordination board` runs, so per-collection filter narrowing
 * and the unknown-state honesty can never diverge between the CLI and this
 * tool. `reap: false` keeps the read from appending ledger rows; a throwing
 * or unreadable ledger read degrades to the same unknown board
 * `readFleetBoard` itself reports — never an invented board.
 */
export function readFleetCoordinationBoard(args: FleetCoordinationBoardArgs = {}): FleetCoordinationBoardView {
  const now = Date.now();
  let board: FleetBoard | null = null;
  try { board = readFleetBoard({ now, reap: false }); } catch { /* unknown stays unknown */ }
  const safe: FleetBoard = board ?? { schema: 'fleet.coordination.v1', state: 'unknown',
    claims: [], messages: [], proposals: [], expiredClaims: null };
  return { v: 1, source: 'coordination-ledger', asOf: new Date(now).toISOString(),
    ...projectCoordinationBoard(safe, args) };
}
