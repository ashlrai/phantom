/**
 * Comms teammate-latency MCP adapter: the teammate (Dot) iMessage
 * reply-latency summary — `readTeammateLatency`, the same
 * `TeammateLatencySummary` projection `phm fleet teammate-latency`
 * and `ashlr fleet teammate-latency` print, served twice off this one
 * implementation: `fleet_teammate_latency` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-teammate-latency.ts`
 * shim) and `ashlr_comms_teammate_latency` on the native `phm mcp`
 * gateway (`handleCommsTeammateLatencyTool`), so the two surfaces can
 * never disagree on the argument rule, the window/target bounds or
 * the honest coverage marks.
 *
 * `ashlr_comms_status` embeds only the instantaneous teammate
 * reply-gap read (`teammateReplyGapFromInbox` — per-teammate last
 * inbound/outbound times, unanswered count and a fixed five-minute
 * late threshold), `ashlr_comms_imessage_acks` the bounded intake-ack
 * tail, `ashlr_comms_imessage_tasks` the task ledger and
 * `ashlr_comms_channel_health` the bridge's one LIVE/DEGRADED verdict
 * — none answers "over this window, how fast do teammate texts get
 * answered — median/p90/max minutes, how many landed within target,
 * and which is the oldest still-unanswered row" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm fleet teammate-latency` or reach for the isolated fleet
 * server.
 *
 * `windowHours` (integer 1–168, default 24) and `targetMinutes`
 * (integer 1–120, default 5) take the same bounds the CLI's
 * `--window-hours`/`--target-minutes` flags enforce; every other key —
 * caller dir, root, cwd, path, runs dir, clock or send option — is
 * refused before any store read. The runs root stays server-owned at
 * `fixedOwnerRunsDir()` (`~/.ashlr-runs` under the real account home,
 * immune to HOME/ASHLR_* retargeting), the same root the owner-comms
 * reads use and the root the intake bridge writes `imessage/
 * teammates.jsonl` under.
 *
 * The result is the shared report envelope — schemaVersion,
 * snapshotKind local-persisted, authority none, generatedAt — plus the
 * `TeammateLatencySummary` verbatim: counts, minutes, the
 * oldest-unanswered rowid/ageMinutes/intent triple and latestTextAt —
 * never message text, sender ids, handles or absolute paths. The
 * store's own `sourceState` (healthy, missing, degraded) passes
 * through unchanged and `skipped`/`windowed` keep a bounded-tail read
 * honest — a partial window reports its coverage marks, never an
 * invented complete total. A throwing read reports
 * `{ status: "unavailable" }`, never raw exception text. Read-only:
 * the projection joins the persisted store only, writes nothing,
 * sends nothing and grants no reply, dispatch or delivery authority.
 */
import { fixedOwnerRunsDir } from './owner-channel.js';
import { readTeammateLatency, type TeammateLatencySummary } from './teammate-reply-latency.js';

export const COMMS_TEAMMATE_LATENCY_DEFAULT_WINDOW_HOURS = 24;
export const COMMS_TEAMMATE_LATENCY_MAX_WINDOW_HOURS = 168;
export const COMMS_TEAMMATE_LATENCY_DEFAULT_TARGET_MINUTES = 5;
export const COMMS_TEAMMATE_LATENCY_MAX_TARGET_MINUTES = 120;

export interface CommsTeammateLatencyArgs {
  /** Lookback window in whole hours; the CLI's --window-hours bound. */
  windowHours: number;
  /** Answer-latency target in whole minutes; the CLI's --target-minutes bound. */
  targetMinutes: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only
 * `windowHours` and `targetMinutes` are accepted — both optional
 * integers inside the CLI flag bounds — and any other key, a null
 * value, a non-integer or an out-of-range number is an argument error
 * rejected before any filesystem read.
 */
export function parseCommsTeammateLatencyArgs(args: Record<string, unknown>): CommsTeammateLatencyArgs | null {
  const windowHours = args['windowHours'] ?? COMMS_TEAMMATE_LATENCY_DEFAULT_WINDOW_HOURS;
  const targetMinutes = args['targetMinutes'] ?? COMMS_TEAMMATE_LATENCY_DEFAULT_TARGET_MINUTES;
  if (Object.keys(args).some(key => !['windowHours', 'targetMinutes'].includes(key)) ||
    args['windowHours'] === null || args['targetMinutes'] === null ||
    !Number.isInteger(windowHours) || (windowHours as number) < 1 || (windowHours as number) > COMMS_TEAMMATE_LATENCY_MAX_WINDOW_HOURS ||
    !Number.isInteger(targetMinutes) || (targetMinutes as number) < 1 || (targetMinutes as number) > COMMS_TEAMMATE_LATENCY_MAX_TARGET_MINUTES) return null;
  return { windowHours: windowHours as number, targetMinutes: targetMinutes as number };
}

export interface CommsTeammateLatencyDeps {
  /** iMessage runs root (`~/.ashlr-runs`); default the server-owned real-home root (test seam). */
  runsDir?: string;
  /** Clock for generatedAt and the summary's `now`; defaults to Date.now (test seam). */
  now?: () => number;
  /** Latency reader; default readTeammateLatency (test seam). */
  read?: typeof readTeammateLatency;
}

interface CommsTeammateLatencyMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The latency summary with the MCP envelope metadata on it. */
export type CommsTeammateLatencyResult = CommsTeammateLatencyMeta & TeammateLatencySummary;

/** The envelope alone when the read itself cannot run. */
export type CommsTeammateLatencyUnavailable = CommsTeammateLatencyMeta & {
  status: 'unavailable';
  reason: 'teammate-latency-unreadable';
};

/**
 * One teammate reply-latency summary through the shared
 * `readTeammateLatency` read — the identical projection
 * `phm fleet teammate-latency --json` prints — so the window bound,
 * the intent classification, the percentile math and the
 * skipped/windowed coverage marks can never diverge between the CLI
 * and either MCP surface. The runs root stays server-owned; the
 * store's own sourceState passes through verbatim and a throwing
 * reader degrades to `unavailable` — never raw exception text and
 * never an invented healthy summary.
 */
export async function readCommsTeammateLatency(
  input: CommsTeammateLatencyArgs,
  deps: CommsTeammateLatencyDeps = {},
): Promise<CommsTeammateLatencyResult | CommsTeammateLatencyUnavailable> {
  const now = deps.now ?? Date.now;
  const meta: CommsTeammateLatencyMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date(now()).toISOString(),
  };
  try {
    const summary = (deps.read ?? readTeammateLatency)({
      runsDir: deps.runsDir ?? fixedOwnerRunsDir(),
      now,
      windowMs: input.windowHours * 3_600_000,
      targetMinutes: input.targetMinutes,
    });
    return { ...meta, ...summary };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'teammate-latency-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_teammate_latency` call on the native
 * gateway. Malformed arguments come back as an `{ error }` refusal
 * payload (the native pipeline flags it `isError`); a well-formed
 * call returns the latency summary verbatim — its own counts,
 * percentiles, coverage marks and sourceState, never an invented
 * healthy read.
 */
export async function handleCommsTeammateLatencyTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsTeammateLatencyArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsTeammateLatency(parsed);
}
