/**
 * The async `channelHealth`, `agentSessions` and `commsAgent` sections of
 * `agents bus status`: the owner-channel bridge transport verdicts —
 * `slack` and `iMessage` — behind `phm fleet channel-health`, `phm
 * channels`, the unified inbox `channel-health` source and
 * `ashlr_comms_channel_health`, all served by the same
 * `readChannelHealth` projection, so this probe and those surfaces can
 * never disagree about whether owner-bound mail actually lands; the
 * resumable `agent-session.v1` census behind `phm sessions list`,
 * `work mine`'s `agentSessions` section and the unified inbox
 * `agent-sessions` source, all served by the same
 * `inspectAgentSessions` read, so this probe and those surfaces can
 * never disagree about whether a session is stuck rescheduling; and the
 * Comms role's store health behind `phm comms-agent status` and
 * `fleet_comms_agent_status`, served by the same `commsStatus` read, so
 * this probe and those surfaces can never disagree about whether the
 * role's passes complete or its stores are sick.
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
 * The commsAgent gap this closes: the unified inbox already itemizes
 * pending comms mail, pending drafts and the standing-approvals send
 * gate, but the run journal (`runs.jsonl`), the completed-send ledger
 * (`send-log.jsonl`) and the owner-notice journal (`owner-thread.jsonl`)
 * had no fleet-health surface — a Comms pass that stopped completing
 * left `lastRun` stale or the journal unreadable while every bus
 * section read green, and pending replies piled up drafted with no
 * probe naming the cause. `commsStatus` — the read `phm comms-agent
 * status` and `fleet_comms_agent_status` serve — now rides the probe
 * projected to counts and verdicts: pending inbox and draft depths,
 * the send-log and owner-notice ledger depths, the approvals gate's
 * trust verdict, the last completed pass's summary (its per-message
 * triage `summaries` stay with `phm comms-agent runs` — mail-derived
 * text never enters the probe) and each tolerant store's damaged-row
 * count — never recipients, owners, handles or message text.
 *
 * All three reads are async (process checks, journal reads, per-session
 * queue joins, private-store reads), so they are a composition over the
 * synchronous `readUnifiedBusStatus` rather than sections inside it:
 * the sync read leaves `channelHealth`/`agentSessions`/`commsAgent`
 * absent rather than reporting sections it never ran — the same
 * optional-section contract `work mine`'s `seats`/`forum`/`peers`/
 * `peerDispatch`/`trail` reads keep. The `status` verb and both
 * bus-status MCP tools serve this composition, so the CLI and MCP
 * surfaces stay identical.
 *
 * Read-only: the probe takes no writer lock, writes nothing, sends
 * nothing and grants nothing; the health projection itself never reads
 * a credential value, the session census observes queues without
 * appending, and the comms status read opens the same private files
 * `phm comms-agent status` opens. A throwing read reports `unavailable`
 * with null fields — never an invented healthy report — and one
 * section's failure cannot hide the others' verdicts or the thirty
 * sync sections' verdicts.
 */
import { readChannelHealth, type ChannelHealthReport } from '../fleet/channel-health.js';
import { inspectAgentSessions } from './session.js';
import { commsStatus } from '../comms-agent/run.js';
import { commsRunsRoot } from '../comms-agent/store.js';
import { readUnifiedBusStatus, type UnifiedBusStatus, type UnifiedBusStatusOptions } from './bus-status.js';
import type { CommsRunSummary, CommsStandingApprovals } from '../comms-agent/run.js';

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
  /** The shared Comms-role status read; default `commsStatus`. Tests
   * inject a fixed read — the composition's own contract is that
   * whatever the status read returns is projected verbatim onto the
   * section's count/verdict fields, so a fake needs only the fields the
   * section keeps (`inbox`, `drafts`, `sendsLogged`, `ownerNotices`,
   * `standingApprovals`, `lastRun`, `skipped`). */
  commsAgent?: (runsDir: string) => Promise<UnifiedBusCommsAgentRead>;
}

/** The `commsStatus` fields the `commsAgent` section projects — the
 * pending depths, ledger depths, approvals verdict, last-run summary and
 * per-store skipped counts; `kill`/`paused` stay with the `sendGate`
 * section, `adapters` with `channels`, and `role`/`ok`/`schema` are
 * constants the probe does not repeat. */
export type UnifiedBusCommsAgentRead = Pick<
  Awaited<ReturnType<typeof commsStatus>>,
  'inbox' | 'drafts' | 'sendsLogged' | 'ownerNotices' | 'standingApprovals' | 'lastRun' | 'skipped'
>;

type AgentSessionsSection = NonNullable<UnifiedBusStatus['agentSessions']>;
type CommsAgentSection = NonNullable<UnifiedBusStatus['commsAgent']>;

const AGENT_SESSIONS_UNAVAILABLE: AgentSessionsSection = {
  source: 'unavailable', sessions: null, rescheduling: null, degraded: null,
};

const COMMS_AGENT_UNAVAILABLE: CommsAgentSection = {
  source: 'unavailable', inbox: null, drafts: null, sendsLogged: null,
  ownerNotices: null, standingApprovals: null,
  lastRun: { source: 'unavailable', run: null },
  skipped: { drafts: null, sendLog: null, runJournal: null, ownerNotices: null },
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

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Project one `commsStatus` standing-approvals verdict — `accepted`,
 * the fixed `reason` code and the two config counts — or null when the
 * verdict is not the shape the read contract guarantees (unknown stays
 * unknown, never an invented verdict). */
function commsApprovals(value: unknown): CommsStandingApprovals | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const verdict = value as Record<string, unknown>;
  const approvalCount = count(verdict.approvalCount);
  const ownerCount = count(verdict.ownerCount);
  if (typeof verdict.accepted !== 'boolean' || typeof verdict.reason !== 'string'
      || approvalCount === null || ownerCount === null) return null;
  return { accepted: verdict.accepted, reason: verdict.reason as CommsStandingApprovals['reason'],
    approvalCount, ownerCount };
}

/** Project one `CommsRunSummary` to the probe's run shape — the pass's
 * `at`, lane verdict, triage counts and send-outcome counts, minus the
 * per-message `summaries` whose text is mail-derived and stays with
 * `phm comms-agent runs`. Null when the record is not the shape the
 * read contract guarantees. */
function commsRunSummary(run: unknown): Omit<CommsRunSummary, 'summaries'> | null {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) return null;
  const record = run as Record<string, unknown>;
  const outcomes = record.sendOutcomes;
  if (typeof record.at !== 'string'
      || (record.lane !== null && typeof record.lane !== 'string')
      || typeof record.laneReason !== 'string'
      || outcomes === null || typeof outcomes !== 'object' || Array.isArray(outcomes)) return null;
  const sent = count((outcomes as Record<string, unknown>).sent);
  const drafted = count((outcomes as Record<string, unknown>).drafted);
  const refused = count((outcomes as Record<string, unknown>).refused);
  const kept = count(record.kept);
  const archived = count(record.archived);
  const triaged = count(record.drafted);
  if (sent === null || drafted === null || refused === null
      || kept === null || archived === null || triaged === null) return null;
  return { at: record.at, lane: record.lane as string | null,
    laneReason: record.laneReason, kept, archived, drafted: triaged,
    sendOutcomes: { sent, drafted, refused } };
}

/**
 * Count the `commsStatus` read into the probe's `commsAgent` section.
 * The read resolves its store root exactly as `phm comms-agent status`
 * does — `commsRunsRoot(options.runsRoot)`, the same runs root the
 * wake, session-handoff and channel-health probes resolve
 * (`options.runsRoot`, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs`). Every
 * projected field coerces independently: a count that is not a safe
 * integer reads null (unknown), a verdict that is not its contract
 * shape reads null, and a `lastRun` whose source says 'available' but
 * whose record cannot be projected degrades to 'unavailable' — a pass
 * may have run, the answer is unknown, never reported as never-ran or
 * as a fabricated summary. A throwing or non-object read reports the
 * whole section `unavailable` — never an invented healthy report.
 */
async function probeCommsAgentSection(
  options: UnifiedBusStatusOptions,
  deps: UnifiedBusStatusChannelHealthDeps,
): Promise<CommsAgentSection> {
  const read = deps.commsAgent ?? commsStatus;
  try {
    const raw: unknown = await read(commsRunsRoot(options.runsRoot));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return COMMS_AGENT_UNAVAILABLE;
    }
    const status = raw as Record<string, unknown>;
    const lastRunRaw = status.lastRun;
    const lastRunSource = lastRunRaw !== null && typeof lastRunRaw === 'object' && !Array.isArray(lastRunRaw)
      ? (lastRunRaw as Record<string, unknown>).source : undefined;
    const run = lastRunSource === 'available'
      ? commsRunSummary((lastRunRaw as Record<string, unknown>).run) : null;
    const lastRun: CommsAgentSection['lastRun'] = {
      source: lastRunSource === 'missing' || lastRunSource === 'unavailable'
        ? lastRunSource
        : lastRunSource === 'available' && run !== null ? 'available' : 'unavailable',
      run,
    };
    const skippedRaw = status.skipped;
    const skipped = skippedRaw !== null && typeof skippedRaw === 'object' && !Array.isArray(skippedRaw)
      ? skippedRaw as Record<string, unknown>
      : {};
    return {
      source: 'available',
      inbox: count(status.inbox),
      drafts: count(status.drafts),
      sendsLogged: count(status.sendsLogged),
      ownerNotices: count(status.ownerNotices),
      standingApprovals: commsApprovals(status.standingApprovals),
      lastRun,
      skipped: {
        drafts: count(skipped.drafts),
        sendLog: count(skipped.sendLog),
        runJournal: count(skipped.runJournal),
        ownerNotices: count(skipped.ownerNotices),
      },
    };
  } catch {
    return COMMS_AGENT_UNAVAILABLE;
  }
}

/**
 * Compose the synchronous bus probe with the async owner-channel health
 * read, the async agent-session census and the async Comms-role status
 * read into one `UnifiedBusStatus`. The health read resolves its runs
 * dir exactly as the probe's other runs-root sections do —
 * `options.runsRoot` (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` by default
 * inside `readChannelHealth`'s own sources) — and its clock from the
 * probe's `now` seam so both halves of the report share one read time;
 * the session census resolves its store from `options.agentSessions.dir`
 * exactly as `work mine`'s agentSessions section and the unified inbox
 * agent-sessions source do; the comms status read resolves its store
 * through `commsRunsRoot(options.runsRoot)` — the same runs root the
 * comms-agent verbs and the unified inbox's comms sources resolve.
 * The per-channel rows pass through untouched: `source` 'available'
 * carries them verbatim and 'unavailable' reports `channels: null` when
 * the projection itself could not complete — never zeroed, never
 * guessed. The three async reads run independently: one section's
 * failure reports only its own `unavailable`, never the others'.
 */
export async function readUnifiedBusStatusWithChannelHealth(
  options: UnifiedBusStatusOptions = {},
  deps: UnifiedBusStatusChannelHealthDeps = {},
): Promise<UnifiedBusStatus> {
  const status = readUnifiedBusStatus(options);
  const read = deps.channelHealth ?? readChannelHealth;
  const [channelHealth, agentSessions, commsAgent] = await Promise.all([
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
    probeCommsAgentSection(options, deps),
  ]);
  return { ...status, channelHealth, agentSessions, commsAgent };
}
