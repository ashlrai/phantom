/**
 * Coordination-ledger MCP adapters: the four advisory `fleet.coordination.v1`
 * reads — board, inbox, claims and returns — served on the isolated fleet
 * server as `fleet_coordination_*` through the `src/mcp/` re-export shims
 * and on the native `phm mcp` gateway as `ashlr_fleet_coordination_*`, all
 * off this one implementation so the surfaces can never disagree on an
 * argument rule, a filter's meaning or a row's honest coverage.
 *
 * Every read runs `readFleetBoard({ reap: false })` — the read never
 * appends an expiry row — and every projection comes from the shared
 * `projectCoordination*` views the `phm fleet coordination` CLIs run, so
 * filter narrowing, page caps and the unknown-state honesty are identical
 * everywhere. The ledger's agent labels are coordination names, not bus
 * routing labels: `agent`, `from`, `to` and sender filters match the
 * recorded label exactly and nothing resolves through the agent registry.
 *
 * Honesty contract: an unreadable or throwing ledger read projects
 * `state: 'unknown'` with empty lists and null counts — unknown stays
 * unknown, never an invented board, inbox, claim list or receipt list.
 * Claims are advisory and grant no execution authority; proposals carry
 * `executionAuthorized: false`; a VERIFIED return means the returning
 * agent named that evidence, not that Phantom checked the PR; labels and
 * bodies are untrusted coordination data, never authenticated identity.
 * Read-only: the ledger path stays server-owned, no caller root, path or
 * cwd is accepted, and the tools never post, assign, claim, release,
 * return or write.
 */
import { readFleetBoard, type FleetBoard } from './coordination.js';
import {
  parseCoordinationBoardFilters, projectCoordinationBoard,
  type CoordinationBoardFilterInput, type CoordinationBoardFilters,
} from './coordination-board-view.js';
import {
  parseCoordinationClaimsFilters, readCoordinationClaims,
  type CoordinationClaimsFilterInput, type CoordinationClaimsFilters,
} from './coordination-claims-view.js';
import {
  parseCoordinationReturnsFilters, projectCoordinationReturns,
  type CoordinationReturnsFilterInput, type CoordinationReturnsFilters,
} from './coordination-returns-view.js';
import {
  parseCoordinationInboxFilters, projectCoordinationInbox,
  type CoordinationInboxFilterInput, type CoordinationInboxFilters, type CoordinationInboxView,
} from './coordination-inbox.js';

const UNKNOWN_BOARD: FleetBoard = { schema: 'fleet.coordination.v1', state: 'unknown',
  claims: [], messages: [], proposals: [], expiredClaims: null };

function readBoard(now: number): FleetBoard {
  try { return readFleetBoard({ now, reap: false }); }
  catch { return UNKNOWN_BOARD; }
}

// ---------------------------------------------------------------------------
// fleet_coordination_board / ashlr_fleet_coordination_board
// ---------------------------------------------------------------------------

const BOARD_FILTER_KEYS = ['id', 'from', 'excludeFrom', 'to', 'agent', 'repo', 'since', 'before', 'contains'] as const;
const BOARD_KEYS: ReadonlySet<string> = new Set(BOARD_FILTER_KEYS);

/** Resolved board read — the shared filter set the CLI read applies; every field optional. */
export type FleetCoordinationBoardArgs = CoordinationBoardFilters;

/** The `{v:1, source, asOf}` envelope the tool has always returned, over the filtered board. */
export interface FleetCoordinationBoardView extends FleetBoard {
  v: 1;
  source: 'coordination-ledger';
  asOf: string;
}

/**
 * Runtime argument validation: every value must be a string — the shared
 * `parseCoordinationBoardFilters` then applies the CLI grammar (`id`/`from`/
 * `excludeFrom`/`to`/`agent` the ledger's printable-label bound, `repo` the
 * owner/name shape compared case-insensitively, `since`/`before` the
 * 15m/2h/1d/epoch-ms/ISO time grammar, `contains` a non-empty needle of at
 * most 512 chars). Unknown keys, wrong types and malformed values are all
 * refused before the ledger is touched.
 */
export function parseFleetCoordinationBoardArgs(args: Record<string, unknown>): FleetCoordinationBoardArgs | null {
  if (Object.keys(args).some(key => !BOARD_KEYS.has(key))) return null;
  const input: CoordinationBoardFilterInput = {};
  for (const key of BOARD_FILTER_KEYS) {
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
 * `phm fleet coordination board` runs. `reap: false` keeps the read from
 * appending ledger rows; a throwing or unreadable ledger read degrades to
 * the same unknown board `readFleetBoard` itself reports.
 */
export function readFleetCoordinationBoard(args: FleetCoordinationBoardArgs = {}): FleetCoordinationBoardView {
  const now = Date.now();
  const safe = readBoard(now);
  return { v: 1, source: 'coordination-ledger', asOf: new Date(now).toISOString(),
    ...projectCoordinationBoard(safe, args) };
}

// ---------------------------------------------------------------------------
// fleet_coordination_inbox / ashlr_fleet_coordination_inbox
// ---------------------------------------------------------------------------

/** The ledger's own agent-label grammar — the same bound `from` validates under. */
const COORDINATION_AGENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INBOX_FILTER_KEYS = ['from', 'excludeFrom', 'id', 'kind', 'repo', 'since', 'before', 'contains'] as const;
const INBOX_KEYS: ReadonlySet<string> = new Set(['agent', ...INBOX_FILTER_KEYS]);

/** Resolved inbox read — the addressed agent plus the shared filter set the CLI read applies. */
export interface FleetCoordinationInboxArgs {
  agent: string;
  filter: CoordinationInboxFilters;
}

/**
 * Runtime argument validation: `agent` is required — the addressed read has
 * no meaningful default — and takes the ledger's printable-label grammar
 * every stored `to`/`agent`/`from` value already satisfies. Every filter
 * value must be a string — the shared `parseCoordinationInboxFilters` then
 * applies the CLI grammar. Unknown keys, wrong types and malformed values
 * are all refused before the ledger is touched.
 */
export function parseFleetCoordinationInboxArgs(args: Record<string, unknown>): FleetCoordinationInboxArgs | null {
  if (Object.keys(args).some(key => !INBOX_KEYS.has(key))) return null;
  const agent = args.agent;
  if (typeof agent !== 'string' || !COORDINATION_AGENT.test(agent)) return null;
  const input: CoordinationInboxFilterInput = {};
  for (const key of INBOX_FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseCoordinationInboxFilters(input);
  return parsed.ok ? { agent, filter: parsed.filters } : null;
}

/**
 * One addressed inbox read through the shared projection — the identical
 * read `phm fleet coordination inbox --agent <name>` runs. An unreadable or
 * throwing ledger read projects `state: 'unknown'` — never an invented
 * message or proposal list.
 */
export function readFleetCoordinationInbox(args: FleetCoordinationInboxArgs): CoordinationInboxView {
  const now = Date.now();
  return projectCoordinationInbox(readBoard(now), args.agent, args.filter);
}

// ---------------------------------------------------------------------------
// fleet_coordination_claims / ashlr_fleet_coordination_claims
// ---------------------------------------------------------------------------

const CLAIMS_FILTER_KEYS = ['id', 'claim', 'repo', 'agent', 'since', 'before', 'contains'] as const;
const CLAIMS_KEYS: ReadonlySet<string> = new Set(CLAIMS_FILTER_KEYS);

/**
 * Runtime argument validation: every value must be a string — the shared
 * `parseCoordinationClaimsFilters` then applies the CLI grammar (`id`/`claim`
 * and `agent` the ledger's printable-label bound, `repo` the owner/name
 * shape, `since`/`before` the shared time grammar, `contains` a non-empty
 * needle). Unknown keys, wrong types and malformed values are refused before
 * the ledger is touched; `now` anchors the relative grammar once per read.
 */
export function parseFleetCoordinationClaimsArgs(args: Record<string, unknown>, now: number): CoordinationClaimsFilters | null {
  if (Object.keys(args).some(key => !CLAIMS_KEYS.has(key))) return null;
  const input: CoordinationClaimsFilterInput = {};
  for (const key of CLAIMS_FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseCoordinationClaimsFilters(input, now);
  return parsed.ok ? parsed.filters : null;
}

export { readCoordinationClaims as readFleetCoordinationClaims };

// ---------------------------------------------------------------------------
// fleet_coordination_returns / ashlr_fleet_coordination_returns
// ---------------------------------------------------------------------------

const RETURNS_FILTER_KEYS = ['claim', 'repo', 'result', 'from', 'since', 'before', 'contains'] as const;
const RETURNS_KEYS: ReadonlySet<string> = new Set(RETURNS_FILTER_KEYS);

/** Resolved returns filters — the same `CoordinationReturnsFilters` the CLI read applies. */
export type FleetCoordinationReturnsArgs = CoordinationReturnsFilters;

/**
 * Runtime argument validation: every value must be a string — the shared
 * `parseCoordinationReturnsFilters` then applies the receipt grammar
 * (`claim`/`from` the ledger's printable-label bound, `repo` the owner/name
 * shape compared case-insensitively, `result` the VERIFIED|BLOCKED verdict,
 * `since`/`before` the shared time grammar composing one [since, before)
 * window on each receipt's `at` stamp, `contains` a non-empty needle of at
 * most 512 chars). Unknown keys, wrong types and malformed values are all
 * refused before the ledger is touched.
 */
export function parseFleetCoordinationReturnsArgs(args: Record<string, unknown>): FleetCoordinationReturnsArgs | null {
  if (Object.keys(args).some(key => !RETURNS_KEYS.has(key))) return null;
  const input: CoordinationReturnsFilterInput = {};
  for (const key of RETURNS_FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseCoordinationReturnsFilters(input);
  return parsed.ok ? parsed.filters : null;
}

/**
 * One returns read through the shared projection — the identical read
 * `phm fleet coordination returns` runs. A throwing or unreadable ledger
 * projects `state: 'unknown'` with empty returns — never an invented
 * receipt list.
 */
export function readFleetCoordinationReturns(args: FleetCoordinationReturnsArgs = {}): ReturnType<typeof projectCoordinationReturns> {
  const now = Date.now();
  const board = readBoard(now);
  const filtered = Object.values(args).some(value => value !== undefined);
  return projectCoordinationReturns(board, now, filtered ? args : undefined);
}

// ---------------------------------------------------------------------------
// Native `phm mcp` gateway handlers — ashlr_fleet_coordination_*
// ---------------------------------------------------------------------------

interface CoordinationMcpMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

const coordinationMeta = (): CoordinationMcpMeta => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: new Date().toISOString(),
});

/**
 * Execute one `ashlr_fleet_coordination_board` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * filtered board projection plus MCP metadata — `state: 'unknown'` keeps
 * its empty lists and null `expiredClaims`, never an invented board.
 */
export async function handleCoordinationBoardTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetCoordinationBoardArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return { ...coordinationMeta(), ...readFleetCoordinationBoard(parsed) };
}

/**
 * Execute one `ashlr_fleet_coordination_inbox` call on the native gateway —
 * `agent` is required (a coordination name, matched exactly, never resolved
 * through the bus registry). Malformed arguments come back as an
 * `{ error }` refusal payload; a well-formed call returns the addressed
 * inbox projection plus MCP metadata.
 */
export async function handleCoordinationInboxTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetCoordinationInboxArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return { ...coordinationMeta(), ...readFleetCoordinationInbox(parsed) };
}

/**
 * Execute one `ashlr_fleet_coordination_claims` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload; a
 * well-formed call returns the live advisory-claims projection plus MCP
 * metadata — an unreadable ledger stays `state: 'unknown'` with null
 * coverage counts, never an invented empty list.
 */
export async function handleCoordinationClaimsTool(args: Record<string, unknown>): Promise<unknown> {
  const now = Date.now();
  const parsed = parseFleetCoordinationClaimsArgs(args, now);
  if (parsed === null) return { error: 'invalid' };
  return { ...coordinationMeta(), ...readCoordinationClaims(parsed, now) };
}

/**
 * Execute one `ashlr_fleet_coordination_returns` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload; a
 * well-formed call returns the retained RESULT-receipts projection plus MCP
 * metadata — `state: 'unknown'` keeps its empty returns and null coverage,
 * never an invented receipt list.
 */
export async function handleCoordinationReturnsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetCoordinationReturnsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return { ...coordinationMeta(), ...readFleetCoordinationReturns(parsed) };
}
