/**
 * The `agentSessions` section of `agents bus work mine`: resumable
 * `agent-session.v1` sessions whose folded status is `rescheduling` —
 * the last observed queue job sits BLOCKED awaiting
 * `phm sessions resume <id>`. This is the pending-work class the unified
 * inbox's `agent-sessions` source itemizes (`kind:
 * 'agent-session-rescheduling'`, acts `phm sessions resume|show`) but the
 * digest never carried: an agent polling `work mine` for "what is pending
 * for me" saw feed jobs, claims, seat handoffs, subagent plans and trail
 * markers yet had to run `phm sessions` or `phm comms inbox --source
 * agent-sessions` to discover its own blocked turns — exactly the extra
 * look the digest exists to remove.
 *
 * The read is the same `inspectAgentSessions` census `phm sessions
 * list`, `agents bus status`'s `agentSessions` probe and the unified
 * inbox's `agent-sessions` source share — read-only, no locks, no queue
 * writes, queue documents read once per `queueDir` — so those surfaces
 * can never disagree. Only `rescheduling` lists: `idle`/`running`
 * sessions are live work and `terminated` is settled, neither pending.
 * The slice is fleet-wide like `sessions`/`subagents`/`orgOutbox`: a
 * session names an agent profile and environment, never a bus identity
 * label, so no per-agent narrowing is honest — every rescheduling
 * session lists and the row's own `agentId`/`environmentId` say who runs
 * it. Each row keeps the session's own fields: `id` the
 * `phm sessions resume|show` act handle, `agentId`/`agentVersion`/
 * `environmentId` the runner, `turn`/`jobId`/`queueStatus` the last
 * recorded turn (the `--job` citation and the `--key` feed join's seat),
 * `at` the `updatedAt` stamp `since`/`before` bound, and `queueError`
 * marking last-observed state when the queue could not be read.
 *
 * The section applies the filters a session can honestly answer: `job`
 * keeps sessions whose last recorded turn names that queue `jobId` (a
 * session with no recorded turn cites no job and never matches — the
 * same rule the unified inbox's `agent-sessions` `jobIds` citation
 * follows), `id` keeps the session whose `sesn_…` id equals the value —
 * the session id is the item's own id evidence, this store's analog of
 * an envelope wire id — `contains` searches the scrubbed descriptive
 * text — agent/environment labels, last-turn job id and queue status —
 * never the session id, which keeps its own field and the `id` filter,
 * `since`/`before` bound `updatedAt` on the shared `[since, before)`
 * window (an unparseable stamp never matches, the same "unknown stays
 * out" rule every bus read applies), and `key` keeps only sessions whose
 * last turn's `jobId` names a feed job the claim key provably blocks —
 * the same `busWorkFeedJobIdsBlockedByKey` join the unified inbox's
 * `agent-sessions` items cite through their `jobIds`, resolved lazily
 * over one feed read under the digest's frozen clock so a feed that
 * cannot complete leaves every session unproven under `key`. Every
 * other filter leaves the section whole: a session record is not a bus
 * envelope and carries no wire band, room, topic, sender pair, reply
 * citation, body kind, result outcome, thread label or exchange
 * endpoint the digest could prove.
 *
 * `matched` counts rescheduling sessions matching the filters;
 * `sessions` shows the newest `WORK_MINE_AGENT_SESSIONS_MAX` by
 * `updatedAt` (id breaks ties) and `truncated` marks the row cap.
 * `degraded` counts session logs that failed to fold plus sessions whose
 * queue could not be read — each could hide a rescheduling verdict the
 * digest cannot prove, so `matched` is a stated floor, never a proven
 * total, while `degraded` is above zero (the same honesty the unified
 * inbox's `agent-sessions` source keeps as its degraded state). An
 * absent store is `source: 'missing'` — no session was ever created; a
 * symlinked, non-directory or unreadable store, a throwing census or an
 * unclassifiable read is `unavailable`, never an empty list passed off
 * as fact. The session store is host-enrolled under
 * `$ASHLR_HOME/agent-sessions` like the peer plane — never relocated by
 * the digest's `root` override — with `options.agentSessions.dir` the
 * scratch-root seam tests and callers use, the same resolution the
 * unified inbox's `agentSessionsDir` option applies. Read-only like
 * every digest section: sessions coordinate resumable work and grant no
 * execution, claim, merge, push or dispatch authority; this section
 * reports, it never resumes, terminates or rewrites a session.
 */
import { inspectAgentSessions, type AgentSession, type SessionInspection } from './session.js';
import { busWorkFeedJobIdsBlockedByKey, busWorkFeedJobIdsInRepo, readBusWorkFeed } from './bus-work-feed-read.js';
import { scrubSecrets } from '../util/scrub.js';
import { busWorkMineRepoKey, type BusWorkMineAgentSessions, type BusWorkMineAgentSession, type BusWorkMineOptions } from './bus-work-mine.js';

/** Rescheduling agent sessions a digest shows, newest update first; `matched` keeps the true total. */
const WORK_MINE_AGENT_SESSIONS_MAX = 20;

/**
 * The `agentSessions` section alone: the `inspectAgentSessions` census
 * under the digest's frozen clock and `options.agentSessions.dir` store
 * seam, filtered to `rescheduling` and shaped into digest rows. A
 * throwing or unclassifiable census reports `unavailable`, never an
 * empty backlog passed off as fact; a verified-absent sessions dir is
 * `source: 'missing'` with a verified-empty section. The section is
 * fleet-wide — a session names no bus identity — and takes only the
 * filters a session record can prove (`job`/`id`/`contains`/`since`/
 * `before`/`key`); every other filter leaves it whole. The section is
 * asynchronous where the synchronous `readBusWorkMine` sections are
 * not — the census folds every session log against its queue — so
 * `readBusWorkMineWithSeats` composes it beside `forum`/`peers`/`trail`,
 * leaving `agentSessions` absent on the bare synchronous
 * `readBusWorkMine` result.
 */
export async function readBusWorkMineAgentSessions(
  options: BusWorkMineOptions = {},
): Promise<BusWorkMineAgentSessions> {
  const unavailable = (reason: string): BusWorkMineAgentSessions => ({ status: 'unavailable', reason });
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable('agent-sessions-clock-invalid');

  let inspection: SessionInspection;
  try { inspection = await inspectAgentSessions({ dir: options.agentSessions?.dir }); }
  catch { return unavailable('agent-sessions-unreadable'); }
  if (inspection.state === 'unavailable') return unavailable('agent-sessions-unreadable');
  if (inspection.state === 'missing') {
    return { status: 'ok', source: 'missing', matched: 0, sessions: [], truncated: false, degraded: 0 };
  }

  const needle = options.contains === undefined ? undefined
    : options.contains.toLowerCase().replace(/\s+/g, ' ').trim();

  // The `--key`/`--repo` join is lazy: the feed read fires once, on the
  // first rescheduling session whose last turn names a job id, under the
  // digest's frozen clock — the same citation `seatHandoffFeedCitation`
  // and the unified inbox's `agent-sessions` `jobIds` join run, with the
  // repo leg decided by the same feed's `repo` field. A feed that cannot
  // complete leaves both job-id sets empty, so every session stays
  // unproven under either scope filter — the same "unknown stays out"
  // rule the feed-dependent sections follow; both filters compose
  // conjunctively.
  const repoKey = busWorkMineRepoKey(options);
  let scopeJobIds: { key?: ReadonlySet<string>; repo?: ReadonlySet<string> } | undefined;
  const scopeBlocked = (jobId: string | null): boolean => {
    if (options.key === undefined && repoKey === undefined) return true;
    if (jobId === null) return false;
    if (scopeJobIds === undefined) {
      try {
        const feed = readBusWorkFeed({ root: options.root, now: () => nowMs });
        scopeJobIds = feed.status === 'ok'
          ? {
              ...(options.key === undefined ? {} : { key: new Set(busWorkFeedJobIdsBlockedByKey(feed.jobs, options.key)) }),
              ...(repoKey === undefined ? {} : { repo: busWorkFeedJobIdsInRepo(feed.jobs, repoKey) }),
            }
          : {};
      } catch { scopeJobIds = {}; }
    }
    return (options.key === undefined || scopeJobIds.key?.has(jobId) === true) &&
      (repoKey === undefined || scopeJobIds.repo?.has(jobId) === true);
  };

  const matched: BusWorkMineAgentSession[] = [];
  for (const session of inspection.sessions) {
    if (session.status !== 'rescheduling') continue;
    const last = session.turns.at(-1);
    const jobId = last?.jobId ?? null;
    if (options.job !== undefined && jobId !== options.job) continue;
    if (options.id !== undefined && session.id !== options.id) continue;
    if (!scopeBlocked(jobId)) continue;
    const at = Date.parse(session.updatedAt);
    if (options.since !== undefined && !(Number.isFinite(at) && at >= options.since)) continue;
    if (options.before !== undefined && !(Number.isFinite(at) && at < options.before)) continue;
    const row = agentSessionRow(session, last?.turn ?? 0, jobId, last?.queueStatus ?? null);
    if (needle !== undefined && needle !== '' && !agentSessionContains(row, needle)) continue;
    matched.push(row);
  }
  // Newest last-activity first — the recency order a pending-work digest
  // wants — with the session id breaking ties so the order is
  // deterministic.
  matched.sort((a, b) => (b.at > a.at ? 1 : b.at < a.at ? -1 :
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sessions = matched.slice(0, WORK_MINE_AGENT_SESSIONS_MAX);
  const degraded = inspection.errors.length +
    inspection.sessions.filter(session => session.queueError !== undefined).length;
  return { status: 'ok', source: 'available', matched: matched.length, sessions,
    truncated: matched.length > sessions.length, degraded };
}

/** Shape one rescheduling session into the digest row — sparse facts absent rather than invented. */
function agentSessionRow(session: AgentSession, turn: number, jobId: string | null,
  queueStatus: string | null): BusWorkMineAgentSession {
  return {
    id: session.id,
    agentId: session.agent.id,
    agentVersion: session.agent.version,
    environmentId: session.environmentId,
    turn,
    jobId,
    queueStatus,
    at: session.updatedAt,
    queueError: session.queueError !== undefined,
    act: 'session-resume',
  };
}

/** The `contains` haystack — the session's scrubbed descriptive text (agent/environment labels, last-turn job id and queue status), never the session id that keeps its own field and the `id` filter, the same "no ids, keys or routing labels" rule every section's `--contains` shares. */
function agentSessionContains(row: BusWorkMineAgentSession, needle: string): boolean {
  const haystack = scrubSecrets([row.agentId, `v${row.agentVersion}`, row.environmentId,
    row.jobId ?? '', row.queueStatus ?? ''].join(' '))
    .toLowerCase().replace(/\s+/g, ' ').trim();
  return haystack.includes(needle);
}
