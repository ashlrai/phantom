/**
 * `fleet_coordination_inbox` MCP adapter — a re-export shim. The parser,
 * reader and addressed-inbox projection live in
 * `src/core/fleet/coordination-mcp.ts` so the isolated fleet server and the
 * native `phm mcp` gateway (`ashlr_fleet_coordination_inbox`) validate
 * identically and can never disagree on an argument rule, a filter's
 * meaning or a row's honest coverage. See that module's header for the
 * full contract.
 * `fleet_coordination_inbox` MCP adapter: the addressed coordination-ledger
 * inbox — `projectCoordinationInbox`, the same projection
 * `phm fleet coordination inbox --agent <name>` serves. The ledger's agent
 * labels are coordination names, not bus routing labels: `agent` is required
 * and matched exactly (plus the `all` broadcast), and `from` matches the
 * recorded sender exactly — nothing resolves through the agent registry.
 * `from`, `since`, `before` and `contains` take the same names and rules the
 * CLI flags share — validation delegates to the one
 * `parseCoordinationInboxFilters` parser, so an MCP client can never
 * disagree with the CLI about what a filter means; `since` is the inclusive
 * lower bound and `before` the exclusive upper bound composing one
 * `[since, before)` window on each record's `at` stamp.
 *
 * Read-only: the ledger path stays server-owned (`reap: false`, so the read
 * never appends an expiry row), no caller root, path or cwd is accepted, and
 * the tool never posts, assigns, claims, releases or writes. An unreadable
 * ledger projects `state: 'unknown'` with empty lists — unknown stays
 * unknown, never an invented inbox; labels and bodies are untrusted
 * coordination data, never authenticated identity or authority. Each class
 * pages at most 50 pending rows oldest-first and reports its filtered total
 * under `coverage` — matched before the cap, omitted the rows it hid, nulls
 * while the ledger state is unknown — the same coverage contract the claims
 * and returns reads report.
 */
export {
  parseFleetCoordinationInboxArgs,
  readFleetCoordinationInbox,
} from '../core/fleet/coordination-mcp.js';
export type { FleetCoordinationInboxArgs } from '../core/fleet/coordination-mcp.js';
