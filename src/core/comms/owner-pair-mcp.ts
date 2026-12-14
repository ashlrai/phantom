/**
 * Comms owner-pair MCP adapter: the iMessage owner-pairing status —
 * `readOwnerPairStatus`, the same `owner-pair.status.v1` projection
 * `phm owner pair status --json` serves. Served twice off this one
 * implementation: `fleet_owner_pair` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-owner-pair.ts` shim) and
 * `ashlr_comms_owner_pair` on the native `phm mcp` gateway
 * (`handleCommsOwnerPairTool`), so the two surfaces can never disagree
 * on the argument rule, the projection or a state's honest verdict.
 *
 * `ashlr_comms_status`'s per-channel adapter rollup reports each
 * channel's configured/enabled/halted state but not the pairing
 * lifecycle, `ashlr_comms_channels`/`fleet_channels_overview` fold
 * pairing into one connected row, `ashlr_comms_channel_health` the
 * bridge verdict and the unified comms inbox's `owner-pair-waiting`
 * item deep-links `phm owner pair status` — an MCP-connected agent
 * that saw the waiting item could not run the deep link and had to
 * shell out to `phm` or reach for the isolated fleet server for the
 * one comms question no read covered: "is Mason's iMessage handle
 * bound, is a pairing invitation still waiting for its YES, or did it
 * expire or stop".
 *
 * The projection keeps its own contract end to end: `state` is one of
 * `not-paired`, `waiting`, `paired` or `unknown` — unknown when the
 * pairing state file exists but cannot be read or parsed, because a
 * pending YES wait or auto-invite guard it may hide stays unknown and
 * is never reported as `not-paired` (a bound owner still reads
 * `paired` because the binding lives in agent-network.toml, not the
 * state file); `line` is the same one plain line the CLI prints
 * ("not paired", "not paired (invitation expired)", "waiting for YES
 * (sent to N)", "paired (**ab)" or "pairing state unreadable"); `since`
 * and `sent` appear on a live wait; `confirmed` is false when the
 * handle is bound but comms.toml does not confirm it yet. The bound
 * handle surfaces only as its last two characters — never the full
 * handle — and a waiting read reports only how many own handles the
 * pairing text went to.
 *
 * No arguments: the owner config dir stays server-owned —
 * `fixedOwnerConfigDir` resolves the real account home and cannot be
 * retargeted by HOME or ASHLR_* variables, the same root the native
 * gateway's owner-thread tools use — so every key, caller root, path,
 * cwd or environment override is refused before the read runs.
 * Read-only: the projection joins the owner-settings, comms-limits
 * and pairing-state reads, writes nothing, sends nothing, starts no
 * pairing and polls nothing; a throwing read reports `unavailable`,
 * never an invented paired or not-paired verdict, and the tool grants
 * no pair, unpair, send, setup, dispatch or delivery authority.
 */
import { fixedOwnerConfigDir } from './owner-channel.js';
import { readOwnerPairStatus, type OwnerPairStatusV1 } from './owner-pair-status.js';

/** The status takes no caller input — every store root stays server-owned. */
export function parseCommsOwnerPairArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsOwnerPairDeps {
  status?: () => OwnerPairStatusV1 | Promise<OwnerPairStatusV1>;
}

interface CommsOwnerPairMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared status union with the MCP envelope metadata on every member. */
export type CommsOwnerPairResult = CommsOwnerPairMeta & (
  | OwnerPairStatusV1
  | { status: 'unavailable'; reason: 'owner-pair-status-unreadable' }
);

/** The server-owned pairing status: real-home config dir, live state file. */
function defaultOwnerPairStatus(): OwnerPairStatusV1 {
  return readOwnerPairStatus(fixedOwnerConfigDir());
}

/**
 * One owner-pair status through the shared `readOwnerPairStatus`
 * projection — the identical read `phm owner pair status --json` and
 * `fleet_owner_pair` run, so the state verdict, masked handle and
 * wait counts can never diverge between the CLI and either MCP
 * surface. The projection's own fields stay beside the envelope's
 * `generatedAt`. A throwing read reports `unavailable` — never an
 * invented paired or not-paired verdict passed off as fact.
 */
export async function readCommsOwnerPair(
  deps: CommsOwnerPairDeps = {},
): Promise<CommsOwnerPairResult> {
  const status = deps.status ?? defaultOwnerPairStatus;
  const meta: CommsOwnerPairMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await status()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'owner-pair-status-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_owner_pair` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * pairing status — a throwing read keeps its own `unavailable` status
 * and reason rather than an invented verdict.
 */
export async function handleCommsOwnerPairTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsOwnerPairArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsOwnerPair();
}
