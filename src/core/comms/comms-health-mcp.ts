/**
 * Comms transport-health MCP adapter: the comms poller and Leader-tick
 * health read — `readTelegramHealth`, the same projection `phm comms
 * health --json` prints: the Telegram poller's last poll and last
 * success timestamps, whether a poll landed inside the liveness window,
 * the last seen update id, bot-token presence (a boolean — the value
 * never leaves the process) and the Leader tick state. Served twice off
 * this one implementation: `fleet_comms_health` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-comms-health.ts`
 * shim) and `ashlr_comms_health` on the native `phm mcp` gateway
 * (`handleCommsHealthTool`), so the two surfaces can never disagree on
 * the argument rule, the envelope or a degraded read's verdict.
 *
 * `ashlr_comms_channels` reports each owner channel's
 * connected/not-set-up/failing/unknown row from message-flow evidence,
 * `ashlr_comms_channel_health` the Slack and iMessage bridges'
 * LIVE/DEGRADED/BLOCKED/UNKNOWN verdicts with request-coverage proof,
 * `ashlr_comms_diagnose` the fixed-code comms rollup (the Telegram
 * poller leg reduced to one ok/blocked check) and
 * `ashlr_comms_status` the owner-thread adapters' rollup — none answers
 * "is the Telegram poller actually polling, when did it last succeed,
 * which update id did it last see and what state is the Leader tick
 * in" in one call, so an MCP-connected agent on the native gateway had
 * to shell out to `phm comms health` or reach for the isolated fleet
 * server.
 *
 * The result keeps the CLI contract's fields beside the envelope
 * metadata (`schemaVersion`, `snapshotKind` `local-persisted`,
 * `authority` `none`, `generatedAt`), with one rename: the projection's
 * `error` field is served as `pollError`. A top-level `error` string is
 * the native gateway's refusal-payload shape — `callNativeTool` flags it
 * `isError` and audits the call refused — so serving the poller's error
 * state under that name would report every degraded read as a failed
 * call; `pollError` keeps the value verbatim under a refusal-safe name
 * on both surfaces. The bot token itself is never returned — only its
 * presence boolean — and `pollError` is the projection's fixed
 * value-free string. Unknown stays unknown: a never-polled or
 * unreadable state reports null timestamps and `pollerAlive: false`,
 * never an invented heartbeat.
 *
 * No arguments: the config and comms state stay under the process home
 * — the same root `phm comms health` and `fleet_comms_health` read —
 * so every key, caller root, path, cwd or environment override is
 * refused before the read runs. Read-only: the projection only joins
 * existing reads, writes nothing, sends nothing, polls nothing and
 * alters no comms configuration; a throwing read reports `unavailable`
 * — never an invented healthy status — and the tool grants no send,
 * pair, setup, dispatch or delivery authority.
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

/** The projection with its `error` field renamed to the refusal-safe `pollError`. */
type CommsHealthReport = Omit<ReturnType<typeof readTelegramHealth>, 'error'> & { pollError: string | null };

/** The shared health union with the MCP envelope metadata on every member. */
export type CommsHealthResult = CommsHealthMeta & (
  | CommsHealthReport
  | { status: 'unavailable'; reason: 'comms-health-unreadable' }
);

/**
 * One comms health read through the shared `readTelegramHealth`
 * projection — the identical read `phm comms health --json` and
 * `fleet_comms_health` run, so poller liveness, token presence and
 * Leader tick state can never diverge between the surfaces. The
 * projection's own fields stay beside the envelope's `generatedAt`,
 * `error` served as `pollError`. A throwing read reports `unavailable`
 * — never an all-clear status passed off as fact.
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
    const { error: pollError, ...report } = health(loadCfg());
    return { ...meta, ...report, pollError };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'comms-health-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_health` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * comms health report — a throwing read keeps its own `unavailable`
 * verdict rather than an invented healthy status.
 */
export async function handleCommsHealthTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsHealthArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsHealth();
}
