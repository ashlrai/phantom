/**
 * Comms health MCP adapter: the comms transport health read —
 * `readTelegramHealth`, the same projection `phm comms health --json`
 * prints: the Telegram poller's last poll and last success timestamps,
 * whether a poll landed inside the liveness window, the last seen update
 * id, bot-token presence (a boolean — the value never leaves the
 * process) and the Leader tick state. Served twice off this one
 * implementation: `fleet_comms_health` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-comms-health.ts` shim),
 * `ashlr_comms_health` on the native `phm mcp` gateway
 * (`handleCommsHealthTool`) and `ashlr fleet comms-health` on the fleet
 * CLI (`cmdFleetCommsHealth`, which prints this read's document verbatim
 * under `--json`), so the surfaces can never disagree on the argument
 * rule, the envelope, a degraded read's verdict or the human lines
 * `commsHealthLines` renders.
 *
 * `ashlr_comms_channels` reports each owner channel's
 * connected/not-set-up/failing/unknown row (the poller folded into one
 * summary state), `ashlr_comms_channel_health` the Slack/iMessage bridge
 * proof blocks, `ashlr_comms_diagnose` the fixed-code comms rollup and
 * `ashlr_comms_readiness` the cutover capability verdicts — none serves
 * the standalone document "is the Telegram poller actually polling,
 * when did it last poll and succeed, which update id is it on, is a bot
 * token configured and what state is the Leader tick in" in one call,
 * so an MCP-connected agent on the native gateway had to shell out to
 * `phm comms health` or reach for the isolated fleet server.
 *
 * No arguments: the config and comms state stay under the process home —
 * the same root `phm comms health` reads — and every key, caller root,
 * path, cwd or environment override is refused before the read runs.
 * Read-only: the projection only joins existing reads, writes nothing,
 * sends nothing, polls nothing and alters no comms configuration; a
 * throwing read reports `unavailable`, never an invented healthy
 * status. The bot token itself is never returned — only its presence
 * boolean — and the poll error field is the projection's fixed
 * value-free string. Unknown stays unknown: a missing health file
 * reports null timestamps and `pollerAlive` false — never-polled is a
 * fact, not an error. Routing labels are untrusted data; the tool
 * grants no send, pair, setup, dispatch or delivery authority.
 */
import { loadConfigReadOnly } from '../config.js';
import { readTelegramHealth } from '../integrations/telegram.js';
import type { AshlrConfig } from '../types.js';

/** The health takes no caller input — every store root stays server-owned. */
export function parseCommsHealthArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsHealthDeps {
  /** Config loader; defaults to the read-only config read `phm comms health` shares. */
  cfg?: () => AshlrConfig;
  /** Health collector; defaults to the shared `readTelegramHealth` projection. */
  health?: (cfg: AshlrConfig) => ReturnType<typeof readTelegramHealth>;
}

interface CommsHealthMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared health union with the MCP envelope metadata on every member. */
export type CommsHealthResult = CommsHealthMeta & (
  | ReturnType<typeof readTelegramHealth>
  | { status: 'unavailable'; reason: 'comms-health-unreadable' }
);

/**
 * One comms health read through the shared `readTelegramHealth`
 * projection — the identical read `phm comms health --json`,
 * `fleet_comms_health` and `ashlr_comms_health` serve, so poller
 * liveness, token presence and Leader tick state can never diverge
 * between the CLI and either MCP surface. The projection's own fields
 * stay beside the envelope's `generatedAt`. A throwing read reports
 * `unavailable` — never an all-clear status passed off as fact.
 */
export async function readCommsHealth(
  deps: CommsHealthDeps = {},
): Promise<CommsHealthResult> {
  const loadCfg = deps.cfg ?? loadConfigReadOnly;
  const health = deps.health ?? readTelegramHealth;
  const meta: CommsHealthMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...health(loadCfg()) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-health-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_health` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * shared envelope plus the health projection verbatim under `health`.
 * The nesting is load-bearing: the projection's own `error` field is
 * poll-state data — null, the fixed value-free poll-failure string, or
 * the operator-input-disabled notice — but a top-level `error` string
 * is the native pipeline's refusal marker, so a flat spread would flag
 * every degraded or unconfigured read `isError`. Under `health`,
 * `error` stays data; the `unavailable` member keeps its flat
 * status/reason pair exactly as the shared read reports it.
 */
export async function handleCommsHealthTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsHealthArgs(args);
  if (parsed === null) return { error: 'invalid' };
  const result = await readCommsHealth();
  if ('status' in result) {
    const { schemaVersion, snapshotKind, authority, generatedAt, status, reason } = result;
    return { schemaVersion, snapshotKind, authority, generatedAt, status, reason };
  }
  const { schemaVersion, snapshotKind, authority, generatedAt, ...health } = result;
  return { schemaVersion, snapshotKind, authority, generatedAt, health };
}

/**
 * The human lines every comms-health surface prints — `phm comms health`,
 * `ashlr fleet comms-health` and any future spelling share this one
 * renderer so the surfaces can never disagree on the wording either. The
 * argument is the shared read's result or the bare `readTelegramHealth`
 * projection `phm comms health --json` prints (the envelope's ok member
 * carries the same fields flat, so both spellings render identically).
 * The `unavailable` verdict — which only the shared read can produce,
 * the bare projection having no such member — renders the honest
 * `unavailable: <reason>` line, never an invented poller state.
 */
export function commsHealthLines(
  result: CommsHealthResult | ReturnType<typeof readTelegramHealth>,
): string[] {
  if ('status' in result) return [`unavailable: ${result.reason}`];
  return [
    `Telegram poller: ${result.pollerAlive ? 'alive (recent heartbeat)' : 'stale or never polled'}`,
    `Last poll: ${result.lastPoll ?? 'never'}`,
    `Last update id: ${result.lastUpdateId ?? 'none'}`,
    `Token present: ${result.tokenPresent ? 'yes' : 'no'}`,
    `Error: ${result.error ?? 'none'}`,
  ];
}
