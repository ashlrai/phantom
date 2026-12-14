/**
 * Agent Bus peer-ledger MCP adapter: the peer bus send-budget read —
 * `readPeerLedger`, the same report `phm fleet peer-ledger` prints and
 * the isolated fleet server's `fleet_peer_ledger` serves. Served twice
 * off this one implementation: `fleet_peer_ledger` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-peer-ledger.ts` shim)
 * and `ashlr_agent_bus_peer_ledger` on the native `phm mcp` gateway
 * (`handleAgentBusPeerLedgerTool`), so the two surfaces can never
 * disagree on the argument rule, the pair grammar or the honest verdict.
 *
 * The gap this closes on the native gateway: `ashlr_agent_bus_status`'s
 * peerLedger section reports only the {source, liveRows} probe verdict,
 * `ashlr_agent_bus_peer_inbox` pages the admitted peer mail the ledger's
 * admission proofs gate but never the budget rows themselves,
 * `ashlr_agent_bus_work`'s peers section itemizes per-agent peer-mail
 * summaries and the bridge-check read joins the ledger only inside its
 * READY/BLOCKED verdict — none answers "how many sends does each peer
 * pair have left in the current window, which origins run near the hop
 * cap, and is the exact pair I am about to message still inside its
 * pair limit — including pairs the 64-row display cap would hide" in
 * one call, so an MCP-connected agent had to shell out to
 * `phm fleet peer-ledger` or reach for the isolated fleet server.
 *
 * Argument rule: an empty call returns the truncated aggregate report —
 * liveRows against capacity, per-pair inWindow/remaining/lastAt/retryAt
 * rows, origins near the hop cap and the truncated flags naming which
 * display slice the caps cut. `fromAgent` and `target` together select
 * one exact pair under the same peerPairSelectorSchema grammar the CLI
 * flags share; the selector filters aggregated pairs before the display
 * slice so an exact match is still found when the unfiltered report
 * would truncate it away, and selection.match reports 'exact' or
 * 'none' — 'none' is not proof of enrollment or quota. Either both pair
 * fields or neither: a one-sided pair or any other key — caller root,
 * path, cwd, config, clock — is refused before any store read, and the
 * coordination ledger path stays server-owned.
 *
 * The fleet result is the peer-ledger report verbatim plus the authority
 * note: v 1, authority 'none', status ok|empty|unavailable with its
 * reason, asOf, liveRows, capacity, windowMs, pairLimit, maxHops,
 * pairs, origins, truncated and the optional selection — an unreadable
 * or clock-reversed ledger reports unavailable, never an invented empty
 * budget, and a throwing read degrades to the fixed
 * peer-ledger-reader-failed report, never raw exception text. The
 * native handler returns the same report under the standard MCP
 * envelope. Read-only: the read tails the coordination ledger and
 * writes nothing; it grants no send, claim, admit, retry, dispatch or
 * delivery authority, and peer labels are routing data, never
 * authenticated identity.
 */
import {
  peerPairSelectorSchema, readPeerLedger, type PeerLedgerReport, type PeerPairSelector,
} from './peer-ledger.js';
import { PEER_MAX_HOPS, PEER_PAIR_LIMIT, PEER_WINDOW_MS } from './peer-bus.js';
import { sanitizePublicJson } from '../util/public-json.js';

export const NOTE = 'Read-only peer bus budget metadata from this computer: per-pair sends left in the current window, live row capacity and origins near the hop cap. Grants no send, claim or dispatch authority. Pass fromAgent and target together to inspect one exact pair, including pairs the 64-row display cap would hide; a missing match is not proof of enrollment or quota. No caller root, path or cwd is accepted, and the tool never writes.';

export interface FleetPeerLedgerArgs {
  /** Exact pair selector; absent lists the truncated aggregate report. */
  pair?: PeerPairSelector;
}

export interface FleetPeerLedgerDeps {
  /** Reader seam; defaults to the real ledger over the server-owned root. */
  read?: (pair?: PeerPairSelector) => PeerLedgerReport;
}

/** The sanitized ledger report plus the authority note both surfaces serve. */
export interface FleetPeerLedgerReport extends PeerLedgerReport { note: string }

/** Either an empty call or the complete strict pair — nothing in between. */
export function parseFleetPeerLedgerArgs(args: Record<string, unknown>): FleetPeerLedgerArgs | null {
  if (Object.keys(args).length === 0) return {};
  const parsed = peerPairSelectorSchema.safeParse(args);
  return parsed.success ? { pair: parsed.data } : null;
}

export function readFleetPeerLedger(options: FleetPeerLedgerArgs & FleetPeerLedgerDeps = {}): FleetPeerLedgerReport {
  let report: PeerLedgerReport;
  try {
    const read = options.read ?? ((pair?: PeerPairSelector) => readPeerLedger({ pair }));
    report = options.pair === undefined ? read() : read(options.pair);
  } catch {
    report = {
      v: 1, authority: 'none', status: 'unavailable', reason: 'peer-ledger-reader-failed',
      asOf: new Date().toISOString(), liveRows: 0, capacity: 1024,
      windowMs: PEER_WINDOW_MS, pairLimit: PEER_PAIR_LIMIT, maxHops: PEER_MAX_HOPS,
      pairs: [], origins: [], truncated: { pairs: false, origins: false },
    };
  }
  return sanitizePublicJson({ ...report, note: NOTE }) as FleetPeerLedgerReport;
}

interface PeerLedgerMcpMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/**
 * Execute one `ashlr_agent_bus_peer_ledger` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * same peer-ledger report `fleet_peer_ledger` serves — the aggregate
 * budget view or the exact-pair selection — under the standard MCP
 * envelope, or the fixed unavailable report a throwing read degrades
 * to, never an invented budget.
 */
export async function handleAgentBusPeerLedgerTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetPeerLedgerArgs(args);
  if (parsed === null) return { error: 'invalid' };
  const meta: PeerLedgerMcpMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  return { ...meta, ...readFleetPeerLedger(parsed) };
}
