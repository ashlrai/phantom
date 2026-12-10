/**
 * The async `channelHealth` and `agentSessions` sections of
 * `agents bus status`: the owner-channel bridge transport verdicts —
 * `slack` and `iMessage` — behind `phm fleet channel-health`, `phm
 * channels`, the unified inbox `channel-health` source and
 * `ashlr_comms_channel_health`, all served by the same
 * `readChannelHealth` projection, so this probe and those surfaces can
 * never disagree about whether owner-bound mail actually lands; and the
 * resumable `agent-session.v1` census behind `phm sessions list`,
 * `work mine`'s `agentSessions` section and the unified inbox
 * `agent-sessions` source, all served by the same
 * `inspectAgentSessions` read, so this probe and those surfaces can
 * never disagree about whether a session is stuck rescheduling.
 *
 * The channelHealth gap this closes: `readUnifiedBusStatus`'s `channels`
 * section reports the process-local channel-adapter registry, where
 * slack/imessage/email/telegram keep no in-process adapter by design
 * and read `no-adapter`/`unknown` permanently — an agent checking bus
 * health saw a permanent unknown where a real transport verdict existed
 * on another surface. The verdict `readChannelHealth` computes —
 * configured, bridge-process liveness, unanswered in-window requests,
 * reply-coverage proof, durable ingress and missing-piece names,
 * LIVE/DEGRADED/BLOCKED/UNKNOWN with unknown staying unknown — now
 * rides the same probe.
 *
 * The agentSessions gap this closes: the digest, the inbox source and
 * `phm sessions` already itemize sessions whose latest observed state
 * is `rescheduling` — blocked turns only `phm sessions resume` clears —
 * but the fleet-health probe had no count of them, so an operator
 * reading `agents bus status` saw green while resumable sessions piled
 * up degraded. The census `inspectAgentSessions` folds every session
 * log against its queue (the same read `work mine`'s agentSessions
 * section and the unified inbox agent-sessions source apply) now rides
 * the probe as counts: retained sessions, the rescheduling subset and
 * the degraded-evidence count — never session ids, agent identities,
 * queue job ids or error text.
 *
 * Both reads are async (process checks, journal reads, per-session
 * queue joins), so they are a composition over the synchronous
 * `readUnifiedBusStatus` rather than sections inside it: the sync read
 * leaves `channelHealth`/`agentSessions` absent rather than reporting
 * sections it never ran — the same optional-section contract `work
 * mine`'s `seats`/`forum`/`peers`/`peerDispatch`/`trail` reads keep. The
 * `status` verb and both bus-status MCP tools serve this composition,
 * so the CLI and MCP surfaces stay identical.
 *
 * Read-only: the probe takes no writer lock, writes nothing, sends
 * nothing and grants nothing; the health projection itself never reads
 * a credential value, and the session census observes queues without
 * appending. A throwing read reports `unavailable` with null fields —
 * never an invented healthy report — and one section's failure cannot
 * hide the other's verdicts or the thirty sync sections' verdicts.
 */
import { readChannelHealth, type ChannelHealthReport } from '../fleet/channel-health.js';
import { inspectAgentSessions } from './session.js';
import { readUnifiedBusStatus, type UnifiedBusStatus, type UnifiedBusStatusOptions } from './bus-status.js';

export interface UnifiedBusStatusChannelHealthDeps {
  /** The shared owner-channel health projection; default `readChannelHealth`.
   * Tests inject a fixed report — the composition's own contract is that
   * whatever the projection returns rides verbatim, so a fake needs only
   * the `ChannelHealthReport` shape. */
  channelHealth?: typeof readChannelHealth;
  /** The shared agent-session census; default `inspectAgentSessions`.
   * Tests inject a fixed inspection — the composition's own contract is
   * that whatever the census returns is counted verbatim, so a fake
   * needs only the `SessionInspection` shape. */
  agentSessions?: typeof inspectAgentSessions;
}

type AgentSessionsSection = NonNullable<UnifiedBusStatus['agentSessions']>;

const AGENT_SESSIONS_UNAVAILABLE: AgentSessionsSection = {
  source: 'unavailable', sessions: null, rescheduling: null, degraded: null,
};

/**
 * Count the `inspectAgentSessions` census into the probe's
 * `agentSessions` section. A verified-missing store reports real zeros;
 * an uninspectable store, a throwing census or a malformed result
 * reports `unavailable` with null counts — never an invented healthy
 * report. `degraded` applies the same `errors + queueError` formula
 * `work mine`'s agentSessions section reports, so the two surfaces can
 * never disagree about what counts as degraded evidence.
 */
async function probeAgentSessionsSection(
  options: UnifiedBusStatusOptions,
  deps: UnifiedBusStatusChannelHealthDeps,
): Promise<AgentSessionsSection> {
  const read = deps.agentSessions ?? inspectAgentSessions;
  try {
    const inspection = await read({ dir: options.agentSessions?.dir });
    if (inspection.state === 'unavailable' ||
        !Array.isArray(inspection.sessions) || !Array.isArray(inspection.errors)) {
      return AGENT_SESSIONS_UNAVAILABLE;
    }
    return {
      source: inspection.state === 'missing' ? 'missing' : 'available',
      sessions: inspection.sessions.length,
      rescheduling: inspection.sessions.filter(session => session.status === 'rescheduling').length,
      degraded: inspection.errors.length +
        inspection.sessions.filter(session => session.queueError !== undefined).length,
    };
  } catch {
    return AGENT_SESSIONS_UNAVAILABLE;
  }
}

/**
 * Compose the synchronous bus probe with the async owner-channel health
 * read and the async agent-session census into one `UnifiedBusStatus`.
 * The health read resolves its runs dir exactly as the probe's other
 * runs-root sections do — `options.runsRoot` (`ASHLR_RUNS_DIR` or
 * `~/.ashlr-runs` by default inside `readChannelHealth`'s own sources) —
 * and its clock from the probe's `now` seam so both halves of the
 * report share one read time; the session census resolves its store
 * from `options.agentSessions.dir` exactly as `work mine`'s
 * agentSessions section and the unified inbox agent-sessions source do.
 * The per-channel rows pass through untouched: `source` 'available'
 * carries them verbatim and 'unavailable' reports `channels: null` when
 * the projection itself could not complete — never zeroed, never
 * guessed. The two async reads run independently: one section's failure
 * reports only its own `unavailable`, never the other's.
 */
export async function readUnifiedBusStatusWithChannelHealth(
  options: UnifiedBusStatusOptions = {},
  deps: UnifiedBusStatusChannelHealthDeps = {},
): Promise<UnifiedBusStatus> {
  const status = readUnifiedBusStatus(options);
  const read = deps.channelHealth ?? readChannelHealth;
  const [channelHealth, agentSessions] = await Promise.all([
    (async (): Promise<UnifiedBusStatus['channelHealth']> => {
      try {
        const report: ChannelHealthReport = await read({
          now: () => new Date((options.now ?? Date.now)()),
          ...(options.runsRoot === undefined ? {} : { runsDir: options.runsRoot }),
        });
        return Array.isArray(report?.channels)
          ? { source: 'available', channels: report.channels }
          : { source: 'unavailable', channels: null };
      } catch {
        return { source: 'unavailable', channels: null };
      }
    })(),
    probeAgentSessionsSection(options, deps),
  ]);
  return { ...status, channelHealth, agentSessions };
}
