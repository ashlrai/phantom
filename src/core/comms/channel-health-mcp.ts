/**
 * Comms channel-health MCP adapter: the Slack and iMessage bridge health
 * read — `readChannelHealth`, the same `ChannelHealthReport` projection
 * `phm fleet channel-health`/`ashlr fleet channel-health`, the isolated
 * fleet server's `fleet_channel_health` and the
 * `GET /api/verse/fleet/comms-status` `channelHealth` field serve.
 * Served twice off this one implementation: `fleet_channel_health` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-channel-health.ts` shim) and
 * `ashlr_comms_channel_health` on the native `phm mcp` gateway
 * (`handleCommsChannelHealthTool`), so the two surfaces can never
 * disagree on the argument rule, the sanitization or a channel's honest
 * verdict.
 *
 * `ashlr_comms` answers only the enabled/transport/request-count
 * slice, `ashlr_comms_channels` each owner channel's
 * connected/not-set-up/failing/unknown row (the bridge health folded
 * into one summary state — the deep per-request proof stays here),
 * `ashlr_comms_diagnose` the fixed-code comms rollup and
 * `ashlr_comms_thread`/`ashlr_comms_owner_history` the owner thread —
 * none answers "is the Slack bridge actually ingesting and answering,
 * is the iMessage path acking, and what proof backs each verdict" in
 * one call, so an MCP-connected agent on the native gateway had to
 * shell out to `phm fleet channel-health` or reach for the isolated
 * fleet server for the one comms question no native read covered.
 *
 * The report keeps its own contract end to end: one row per bridge
 * (`slack`, `imessage`) reports `configured`, `processAlive`,
 * `runtimeHost` (home-redacted to `~` and IPs to `[ip]` by
 * `sanitizeIdentityText`, exactly like runtime-identity output),
 * `lastInboundAt`/`lastReplyAt`, `unansweredCount` and the additive
 * `proof` block — `requestCoverage` (`idle` proves process and
 * configuration health only, never that a request was answered;
 * `unproven` means inbound inside the window is not proven answered;
 * `verified` needs a readable per-request reply binding with none left
 * unanswered), `answeredCount`, `durableIngress` admission tallies and
 * `futureDatedCount` — beside the `LIVE`/`DEGRADED`/`BLOCKED`/`UNKNOWN`
 * state, `missing` reason names and `asOf`. A channel whose evidence
 * cannot be read reports `UNKNOWN` — never a guessed LIVE — and a
 * throwing or over-time read reports `{ status: "unknown", reason }`
 * rather than an invented healthy report.
 *
 * The read stays time-bounded exactly as the fleet server has always
 * run it: a throw or a five-second timeout answers
 * `channel-health-unavailable`/`channel-health-timeout` — never raw
 * exception text, never an invented report. No arguments: every store
 * root — agent-network config, Slack journal and send receipts,
 * iMessage ack and last-send evidence, the process check — stays
 * server-owned, so unknown keys, caller roots, paths, working
 * directories and clocks are refused before the read runs. Read-only:
 * the projection only joins existing reads and one bounded `pgrep`
 * probe per channel, writes nothing, sends nothing, polls nothing and
 * alters no comms configuration; evidence only — it grants no send,
 * dispatch, claim or merge authority, and a LIVE state is never proof
 * of assignment, execution or a request round trip.
 */
import { homedir } from 'node:os';
import {
  readChannelHealth, type ChannelHealthReport,
} from '../fleet/channel-health.js';
import { sanitizeIdentityText } from '../fleet/runtime-identity.js';

/** The health takes no caller input — every store root stays server-owned. */
export function parseCommsChannelHealthArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsChannelHealthDeps {
  /**
   * The bridge-health evidence read; defaults to the shared
   * `readChannelHealth` projection `phm fleet channel-health` runs.
   * Tests inject a bound read or a spy — its result still passes the
   * runtimeHost sanitization and the five-second bound, so an injected
   * report can never smuggle an unsanitized host or an unbounded wait
   * onto either surface.
   */
  health?: () => Promise<unknown>;
  /** Bound override for tests; the shipped read keeps the five-second bound. */
  timeoutMs?: number;
}

/** Same bound the fleet server and the verse comms-status API apply to this read. */
export const COMMS_CHANNEL_HEALTH_TIMEOUT_MS = 5_000;

interface CommsChannelHealthMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared report union with the MCP envelope metadata on every member. */
export type CommsChannelHealthResult = CommsChannelHealthMeta & (
  | ChannelHealthReport
  | { status: 'unknown'; reason: 'channel-health-timeout' | 'channel-health-unavailable' }
);

/**
 * The bridge report with `runtimeHost` redacted like runtime-identity
 * output (as the verse API does): the home directory collapses to `~`
 * and IP literals to `[ip]`, so a host string can never leak an
 * absolute path or address through either MCP surface. A non-object
 * channel row passes through untouched — the report's own shape stays
 * the reader's contract.
 */
function sanitizeChannelHealthReport(report: unknown): unknown {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) return report;
  const channels = (report as { channels?: unknown }).channels;
  if (!Array.isArray(channels)) return report;
  const home = homedir();
  return {
    ...(report as Record<string, unknown>),
    channels: channels.map(channel => {
      if (channel === null || typeof channel !== 'object' || Array.isArray(channel)) return channel;
      const host = (channel as { runtimeHost?: unknown }).runtimeHost;
      return {
        ...(channel as Record<string, unknown>),
        runtimeHost: typeof host === 'string' ? sanitizeIdentityText(host, home) : host ?? null,
      };
    }),
  };
}

/**
 * Bounded read. A throw or timeout is reported as status `unknown` with
 * a short code — never an invented report and never raw exception text.
 */
async function boundedChannelHealth(
  read: () => Promise<unknown>,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } catch (error) {
    return {
      status: 'unknown' as const,
      reason: error instanceof Error && error.message === 'timeout'
        ? 'channel-health-timeout' as const
        : 'channel-health-unavailable' as const,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * One bridge-health read through the shared `readChannelHealth`
 * projection — the identical evidence `phm fleet channel-health`,
 * `fleet_channel_health` and the comms-status API's `channelHealth`
 * field join, so per-channel states, proof blocks and unknown-stays-
 * unknown honesty can never diverge between the CLI, the web pane and
 * either MCP surface. The report's own `schemaVersion`/`asOf` stay
 * beside the envelope's `generatedAt`; a throwing or over-time read
 * reports `unknown` with its fixed reason — never an invented healthy
 * report.
 */
export async function readCommsChannelHealth(
  deps: CommsChannelHealthDeps = {},
): Promise<CommsChannelHealthResult> {
  const health = deps.health ?? (() => readChannelHealth());
  const meta: CommsChannelHealthMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  const observed = await boundedChannelHealth(
    async () => {
      const sanitized = sanitizeChannelHealthReport(await health());
      if (sanitized === null || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
        throw new Error('channel-health-malformed');
      }
      return sanitized;
    },
    deps.timeoutMs ?? COMMS_CHANNEL_HEALTH_TIMEOUT_MS,
  );
  return { ...meta, ...(observed as Record<string, unknown>) } as CommsChannelHealthResult;
}

/**
 * Execute one `ashlr_comms_channel_health` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * bridge-health report — a throwing or over-time read keeps its own
 * `unknown` status and reason rather than an invented healthy report.
 */
export async function handleCommsChannelHealthTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsChannelHealthArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsChannelHealth();
}
