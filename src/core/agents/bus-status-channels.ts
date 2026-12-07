/**
 * The async `channelHealth` section of `agents bus status`: the owner-channel
 * bridge transport verdicts — `slack` and `iMessage` — behind `phm fleet
 * channel-health`, `phm channels`, the unified inbox `channel-health`
 * source and `ashlr_comms_channel_health`, all served by the same
 * `readChannelHealth` projection, so this probe and those surfaces can
 * never disagree about whether owner-bound mail actually lands.
 *
 * The gap this closes: `readUnifiedBusStatus`'s `channels` section reports
 * the process-local channel-adapter registry, where slack/imessage/email/
 * telegram keep no in-process adapter by design and read `no-adapter`/
 * `unknown` permanently — an agent checking bus health saw a permanent
 * unknown where a real transport verdict existed on another surface. The
 * verdict `readChannelHealth` computes — configured, bridge-process
 * liveness, unanswered in-window requests, reply-coverage proof, durable
 * ingress and missing-piece names, LIVE/DEGRADED/BLOCKED/UNKNOWN with
 * unknown staying unknown — now rides the same probe.
 *
 * The health read is async (process checks and journal reads), so it is a
 * composition over the synchronous `readUnifiedBusStatus` rather than a
 * section inside it: the sync read leaves `channelHealth` absent rather
 * than reporting a section it never ran — the same optional-section
 * contract `work mine`'s `seats`/`forum`/`peers`/`peerDispatch`/`trail`
 * reads keep. The `status` verb and both bus-status MCP tools serve this
 * composition, so the CLI and MCP surfaces stay identical.
 *
 * Read-only: the probe takes no writer lock, writes nothing, sends
 * nothing and grants nothing; the health projection itself never reads a
 * credential value. A throwing health read reports `unavailable` with
 * null channels — never an invented healthy report — and one section's
 * failure cannot hide the other thirty's verdicts.
 */
import { readChannelHealth, type ChannelHealthReport } from '../fleet/channel-health.js';
import { readUnifiedBusStatus, type UnifiedBusStatus, type UnifiedBusStatusOptions } from './bus-status.js';

export interface UnifiedBusStatusChannelHealthDeps {
  /** The shared owner-channel health projection; default `readChannelHealth`.
   * Tests inject a fixed report — the composition's own contract is that
   * whatever the projection returns rides verbatim, so a fake needs only
   * the `ChannelHealthReport` shape. */
  channelHealth?: typeof readChannelHealth;
}

/**
 * Compose the synchronous bus probe with the async owner-channel health
 * read into one `UnifiedBusStatus`. The health read resolves its runs
 * dir exactly as the probe's other runs-root sections do —
 * `options.runsRoot` (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` by default
 * inside `readChannelHealth`'s own sources) — and its clock from the
 * probe's `now` seam so both halves of the report share one read time.
 * The per-channel rows pass through untouched: `source` 'available'
 * carries them verbatim and 'unavailable' reports `channels: null` when
 * the projection itself could not complete — never zeroed, never guessed.
 */
export async function readUnifiedBusStatusWithChannelHealth(
  options: UnifiedBusStatusOptions = {},
  deps: UnifiedBusStatusChannelHealthDeps = {},
): Promise<UnifiedBusStatus> {
  const status = readUnifiedBusStatus(options);
  const read = deps.channelHealth ?? readChannelHealth;
  try {
    const report: ChannelHealthReport = await read({
      now: () => new Date((options.now ?? Date.now)()),
      ...(options.runsRoot === undefined ? {} : { runsDir: options.runsRoot }),
    });
    return { ...status, channelHealth: Array.isArray(report?.channels)
      ? { source: 'available', channels: report.channels }
      : { source: 'unavailable', channels: null } };
  } catch {
    return { ...status, channelHealth: { source: 'unavailable', channels: null } };
  }
}
