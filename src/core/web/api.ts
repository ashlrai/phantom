import { agentChatResponse } from './agent-chat-route.js';
import { handleWbAction, WB_ACTION_PATH } from './wb-action-api.js';
import { passesMutationGate, readBody, sendJson } from './api-http-helpers.js';
/**
 * core/web/api.ts — M14 JSON API handler.
 *
 * Handles all /api/* routes for the local web dashboard. Returns true if it
 * handled the request (so server.ts does NOT fall through to static serving),
 * false otherwise.
 *
 * Read-only routes (the server boundary authenticates these before dispatch;
 * direct handleApi callers are responsible for establishing read authority):
 *   GET /api/snapshot          -> buildSnapshot(cfg)
 *   GET /api/config/effective  -> effective autonomy/daemon/foundry/backend config
 *   GET /api/portfolio         -> buildSnapshot(cfg).portfolio | null (read-only; M29)
 *   GET /api/runs              -> listRuns()
 *   GET /api/run/:id           -> loadRun(id) | 404
 *   GET /api/run/:id/events    -> per-run SSE tail (run-stream.ts) | 400/404
 *   GET /api/swarms            -> listSwarms()
 *   GET /api/swarm/:id         -> loadSwarm(id) | 404
 *   GET /api/pulse?window=7d   -> buildRollup(window, cfg)
 *   GET /api/genome[?q=...]    -> recall(q, cfg) | loadGenome(cfg)
 *   GET /api/inbox             -> listProposals({status:'pending'}) (read-only; M23)
 *   GET /api/autonomy/evidence -> list autonomy evidence packs (metadata only)
 *   GET /api/daemon            -> strict provenance-bearing daemon observation
 *   GET /api/agent-os          -> authenticated observation-only Agent OS snapshot
 *   GET /api/host              -> read-only console, inference bind and Stop summary
 *   GET /api/bots/templates    -> starter bot templates; GET /api/bots -> bots created from them
 *   GET /api/bots/seats        -> external bot seats, quota evidence, claims and recent handoffs (no dispatch)
 *   GET /api/events            -> Server-Sent Events stream
 *
 * Mutating routes (ONLY when ctx.allowDispatch === true + token header):
 *   POST /api/run              -> runGoal (budget-capped, local-first)
 *   POST /api/open             -> openInEditor/openInFinder for an enrolled repo path (M100)
 *   POST /api/fleet/pause      -> engage the fleet kill switch
 *   POST /api/fleet/resume     -> clear the fleet kill switch
 *   POST /api/bots             -> create a bot from a template (profile, doctrine, memory seed, disabled crons)
 *   POST /api/daemon/service/repair -> fail closed pending signed repair authority
 *
 * SECURITY:
 *  - Never throws (500 on internal error).
 *  - Metadata only — no secret values ever serialised.
 *  - No outward/SSRF calls.
 *  - POST /api/run: 404 when !allowDispatch; constant-time token compare;
 *    requires Content-Type: application/json (415 otherwise); budget clamped,
 *    allowCloud:false always.
 *  - SSE: bounded poll, capped concurrent connections, timers cleared on
 *    client disconnect AND on server close() via the returned cleanup registry
 *    (tracked by server.ts).
 */

import { handleTeamInvites } from '../../api/team-invites.js';
import { handleFrictionFeedback } from '../verse/feedback-api.js';
import { CHANGE_REQUEST_PATH, CHANGE_REQUESTS_PATH, handleChangeRequestApi } from '../verse/change-request-api.js';
import { COMMS_CONFIRM_PATH, handleCommsConfirmRoute } from './comms-confirm-route.js';
import { watchLeaderThread } from './leader-thread-watch.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { basename, resolve as resolvePath, sep as pathSep } from 'node:path';
import { realpathSync } from 'node:fs';

/**
 * M341c (win32): canonicalize a path for COMPARISON only. Windows paths can
 * differ by 8.3 short names (RUNNER~1 vs runneradmin) and case while naming
 * the same directory — exact string equality 403'd every /api/open there.
 * POSIX is untouched (identity) so existing behavior stays byte-identical.
 */
function canonForCompare(p: string): string {
  if (process.platform !== 'win32') return p;
  let out = p;
  try {
    out = realpathSync.native(p);
  } catch {
    // nonexistent path — compare the resolved spelling
  }
  return out.toLowerCase();
}

import type { AshlrConfig, DaemonState, ProposalStatus } from '../types.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import { buildSnapshot, type DashboardSnapshotWithSourceQuality } from '../dashboard.js';
import { currentThroughputLevel, noteThroughputSample } from '../daemon/count-preferences.js';
import { loadEffectiveConfigSnapshot } from '../effective-config.js';
import { listRuns, loadRun, runGoal } from '../run/orchestrator.js';
import { listSwarms, loadSwarm } from '../swarm/store.js';
import { buildRollup } from '../observability/rollup.js';
import { loadGenome } from '../genome/store.js';
import { recall } from '../genome/recall.js';
import { buildApprovalsProjection, decideTeamApproval } from '../approvals/surface.js';
import {
  HumanPresenceRequired, agentActorForToken, approvalPresenceBytes, humanActorForPresence, verifyPresenceSignature,
} from '../approvals/actor.js';
import { DEFAULT_TEAM } from '../teams/index.js';
import { decideApprovalRequest, listProposals, loadProposal, setStatus } from '../inbox/store.js';
import { approvalRequestForProposal, isApprovalRequestRevision } from '../inbox/pending-authority.js';
import {
  readPublicDaemonObservation,
  type PublicDaemonObservation,
} from '../daemon/public-observation.js';
import { serviceStatus } from '../daemon/service.js';
import { daemonServiceInstallOptions } from '../daemon/service-config.js';
import { buildNodesSnapshot } from '../nodes/view.js';
import type { NodeProfile } from '../drive/nodes/profiles.js';
import { buildFleetStatus, readFleetDaemonStatus } from '../fleet/status.js';
import { getCachedFleetStatus, primeFleetStatusCache } from './fleet-status-cache.js';
// M61: Mission Control aggregator.
import { buildControlSnapshot } from './control.js';
// M90: Fleet-Activity panel.
import { buildFleetActivity } from './control.js';
// M100: desktop-open actions — reuse CLI launchers (read-only import; no mutation).
import { openInEditor, openInFinder } from '../../cli/open.js';
import { listEnrolled, setKill } from '../sandbox/policy.js';
import { listGoals } from '../goals/store.js';
import { progressOf } from '../goals/advance.js';
import { sanitizePublicJson } from '../util/public-json.js';
import { ReadProjectionError, type ReadProjectionReader } from './read-projections.js';
import type { MissionShadowObservation } from '../vision/mission-shadow-observer.js';
import { readAgentOsRuntimeSnapshotV1 } from '../vision/agent-os-runtime-read.js';
import { readUniverseOverview } from '../universe/overview.js';
import { readUniverseGraph } from '../universe/graph-reader.js';
import type { ProposalsReadResult } from '../inbox/store.js';
import { handleRunEventsSse, RUN_EVENTS_PATH_RE } from './run-stream.js';
import { buildHostSummary, HOST_SUMMARY_PATH } from './host-summary.js';
import { handleUiSettingsApi, UI_SETTINGS_PATH } from './ui-settings-api.js';
import { handleVerseApi, isVerseApiPath, verseSessionsDigest, verseSessionsSnapshot, verseAccountReadingsDigest } from '../verse/verse-api.js';
import { fleetBoardDigest } from '../fleet/leader-journal.js';
import { createSsePollHub, type SsePollFrame, type SsePollHub, type SsePollSubscriber } from './sse-poll-hub.js';
import { handleIdeasDraftApi, isIdeasDraftPath } from './ideas-draft-route.js';
// V2 autonomy control plane (mounted BEFORE handleVerseApi — see handleApi).
import { handleVerseControlApi, isVerseControlPath } from '../verse/control-api.js';
// GitHub, reachable from Verse (docs/VERSE-WORKSPACES.md §2) — also BEFORE handleVerseApi.
import { handleVerseGithubApi, isVerseGithubPath } from '../verse/github-api.js';
import { handleObserveApi, isObservePath } from '../verse/observe-api.js';
import { handleGrowthApi, isGrowthPath } from '../verse/growth-api.js';
// MCP + per-account CLI management (mounted BEFORE both — see handleApi).
import { handleVerseMcpApi, isVerseMcpPath } from '../verse/mcp-control-api.js';
// Desktop native-shell read API (GET /api/wb/v1/*).
import { handleWbApi, isWbApiPath } from './wb-read-api.js';

export { DEFAULT_MAX_BODY_BYTES, passesMutationGate, readBody, sendJson } from './api-http-helpers.js';

// ---------------------------------------------------------------------------
// SSE registry — shared across all open SSE connections so server.ts can
// drain them on close(). Module-level so the close() callback in server.ts
// can import and call drainSseConnections().
// ---------------------------------------------------------------------------

/** Active SSE cleanup functions, keyed by a random connection id. */
const _sseCleanups = new Map<string, { cleanup: () => void; sessionId: string }>();

/**
 * Register a cleanup callback for an SSE connection.
 * Returns the id so it can be deregistered on close.
 *
 * Exported so src/core/web/run-stream.ts (the per-run SSE tail) shares the
 * exact same connection registry/cap as the general /api/events stream —
 * one pool of "how many live SSE sockets does this process hold open",
 * not two independently-capped pools.
 */
export function registerSse(cleanup: () => void, sessionId: string): string {
  const id = randomBytes(8).toString('hex');
  _sseCleanups.set(id, { cleanup, sessionId });
  return id;
}

/** Remove a registered SSE cleanup. */
export function deregisterSse(id: string): void {
  _sseCleanups.delete(id);
}

/** True once the shared SSE connection pool is at capacity. */
export function sseConnectionCapReached(): boolean {
  return _sseCleanups.size >= SSE_MAX_CONNECTIONS;
}

/**
 * Drain all open SSE connections (called by server.ts close()).
 * Each cleanup clears the interval and ends the response.
 */
export function drainSseConnections(): void {
  for (const { cleanup } of _sseCleanups.values()) {
    try {
      cleanup();
    } catch {
      // Best-effort.
    }
  }
  _sseCleanups.clear();
  sseHistoryProjection = null;
}

/** Revoke only streams authenticated by one exact browser session. */
export function drainSseSession(sessionId: string): void {
  for (const [id, entry] of _sseCleanups) {
    if (entry.sessionId !== sessionId) continue;
    try { entry.cleanup(); } catch { /* best effort */ }
    _sseCleanups.delete(id);
  }
}

// ---------------------------------------------------------------------------
// SSE poll interval — bounded, not configurable by callers.
// ---------------------------------------------------------------------------

const SSE_POLL_MS = 1500;
const SSE_HISTORY_CACHE_MS = 1000;
/**
 * Slowest shared poll while nothing in the polled groups changes (or their
 * reads keep failing): the hub doubles 1.5 → 3 → 6 → 12 s and returns to
 * SSE_POLL_MS on the first change, a new client, or a mutation.
 */
const SSE_IDLE_MAX_POLL_MS = 12_000;
/** An unchanged polled frame is still re-sent to a client this often. */
const SSE_UNCHANGED_RESEND_MS = 15_000;

/**
 * Maximum concurrent SSE connections. Each connection holds a socket + a
 * bounded poll timer; cap the total so a scripted local client (or non-browser
 * process on the loopback interface) cannot open an unbounded number of
 * EventSource connections for a local resource-exhaustion DoS. Browsers
 * self-limit to ~6 per origin, but the server must not rely on that.
 */
const SSE_MAX_CONNECTIONS = 64;

interface SseHistoryProjection {
  runs: unknown;
  swarms: unknown;
  expiresAt: number;
}

let sseHistoryProjection: SseHistoryProjection | null = null;

// ---------------------------------------------------------------------------
// SSE topics + immediate Verse sidebar push (3.10)
// ---------------------------------------------------------------------------

/**
 * Named event groups on /api/events. A client may subscribe to a subset with
 * `?topics=a,b` — the Verse app needs only `verse-sessions`, and every other
 * group costs a dashboard snapshot build plus ~73 KB per tick it discards.
 * No `topics` parameter means every group (the historical behaviour).
 */
export const SSE_TOPICS = [
  'verse-sessions', 'verse-account-readings', 'runs', 'swarms', 'inbox', 'daemon', 'fleet-activity', 'fleet-compute', 'snapshot', 'leader-thread', 'fleet-board',
] as const;
export type SseTopic = typeof SSE_TOPICS[number];

/** Parse `topics`; unknown names are ignored, and nothing valid means "all". */
export function parseSseTopics(raw: string | undefined): ReadonlySet<SseTopic> {
  const all = new Set<SseTopic>(SSE_TOPICS);
  if (raw === undefined || raw.length === 0 || raw.length > 256) return all;
  const picked = new Set<SseTopic>();
  for (const part of raw.split(',')) {
    const name = part.trim();
    if ((SSE_TOPICS as readonly string[]).includes(name)) picked.add(name as SseTopic);
  }
  return picked.size > 0 ? picked : all;
}

/** Per-connection "push verse-sessions now if the list changed" callbacks. */
const verseSessionPushers = new Set<() => void>();
let verseNotifyScheduled = false;

/**
 * Push the Verse session list to every open /api/events stream NOW (coalesced
 * to one push per event-loop turn), instead of waiting for the next poll tick.
 *
 * PERF (3.10): the sidebar used to update only when the 1.5 s poll got past
 * the dashboard-snapshot build it was queued behind — 12–14 s gaps were
 * measured. handleApi calls this after every mutating /api/verse request; the
 * session engine should call it whenever a session's status, title, or turn
 * count changes (turn start/end), which no request marks.
 */
export function notifyVerseSessionsChanged(): void {
  if (verseNotifyScheduled || verseSessionPushers.size === 0) return;
  verseNotifyScheduled = true;
  setImmediate(() => {
    verseNotifyScheduled = false;
    for (const push of [...verseSessionPushers]) {
      try { push(); } catch { /* one broken stream must not starve the rest */ }
    }
  });
}

const SNAPSHOT_CACHE_MS = 5_000;

interface SnapshotCacheEntry {
  value: DashboardSnapshotWithSourceQuality | null;
  expiresAt: number;
  inFlight: Promise<DashboardSnapshotWithSourceQuality> | null;
}

const snapshotCache = new WeakMap<AshlrConfig, SnapshotCacheEntry>();

function buildCachedSnapshot(
  cfg: AshlrConfig,
  projections?: ReadProjectionReader,
): Promise<DashboardSnapshotWithSourceQuality> {
  const now = Date.now();
  let entry = snapshotCache.get(cfg);
  if (!entry) {
    entry = { value: null, expiresAt: 0, inFlight: null };
    snapshotCache.set(cfg, entry);
  }
  if (entry.value && now < entry.expiresAt) return Promise.resolve(entry.value);
  if (entry.inFlight) return entry.inFlight;

  entry.inFlight = (projections ? projections.read('snapshot') : buildSnapshot(cfg)).then((value) => {
    entry!.value = value;
    entry!.expiresAt = Date.now() + SNAPSHOT_CACHE_MS;
    return value;
  }).finally(() => {
    entry!.inFlight = null;
  });
  return entry.inFlight;
}

/** Discard read projections after an authenticated mutation attempt. */
export function invalidateWebReadCaches(cfg: AshlrConfig): void {
  snapshotCache.delete(cfg);
  sseHistoryProjection = null;
  // The operator's own change should reach open streams on the next tick,
  // not after an idle backoff.
  for (const hub of sseHubs.get(cfg)?.values() ?? []) hub.requestPoll({ reset: true });
}

function legacyDaemonProjection(
  observation: PublicDaemonObservation,
): DaemonState {
  return {
    running: observation.running === true,
    pid: observation.pid,
    startedAt: observation.startedAt,
    lastTickAt: observation.lastTickAt,
    todayDate: observation.todayDate,
    todaySpentUsd: observation.todaySpentUsd ?? 0,
    itemsProcessed: observation.itemsProcessed ?? 0,
    ticks: observation.ticks ?? [],
    ...(observation.automaticDrainOrdinaryTurnDue !== undefined
      ? { automaticDrainOrdinaryTurnDue: observation.automaticDrainOrdinaryTurnDue }
      : {}),
    ...(observation.lastPulseExportAt !== undefined
      ? { lastPulseExportAt: observation.lastPulseExportAt }
      : {}),
  };
}

async function readFreshDaemonObservation(projections?: ReadProjectionReader): Promise<PublicDaemonObservation> {
  // Await this only after the enclosing snapshot so authority is observed last.
  if (projections) {
    try { return await projections.read('daemon-observation'); }
    catch { return readPublicDaemonObservation(undefined); }
  }
  try {
    const read = await readFleetDaemonStatus();
    return readPublicDaemonObservation(read.daemon);
  } catch {
    return readPublicDaemonObservation(undefined);
  }
}

function withFreshDaemonObservation(
  snapshot: DashboardSnapshotWithSourceQuality,
  observation: PublicDaemonObservation,
): DashboardSnapshotWithSourceQuality {
  const pendingProposals = snapshot.inbox?.pending ?? 0;
  return {
    ...snapshot,
    daemon: {
      running: observation.running === true,
      todaySpentUsd: observation.todaySpentUsd ?? 0,
      pendingProposals,
    },
    daemonObservation: {
      ...observation,
      pendingProposals,
    },
  };
}

type VisionMissionSourceState = 'missing' | 'healthy' | 'degraded';

interface VisionMissionSourceStatus {
  sourceState: VisionMissionSourceState;
  sourcePresent: boolean;
  complete: boolean;
  reason: string;
}

const PUBLIC_MISSION_SHADOW_EFFECTS = Object.freeze({
  goals: false,
  milestones: false,
  repositories: false,
  agents: false,
  proposals: false,
  merges: false,
  releases: false,
  deployments: false,
  publications: false,
  externalMutations: false,
  policy: false,
  budgets: false,
});
const PUBLIC_MISSION_SHADOW_STATES = new Set(['would-create', 'held', 'missing', 'withheld']);
const PUBLIC_MISSION_NODE_KEY_RE = /^[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?$/;

function publicMissionShadowUnavailable(
  reason: string,
  state: 'unavailable' | 'withheld' = 'unavailable',
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    mode: 'shadow',
    authority: 'observation-only',
    state,
    reason: publicMissionText(reason, 80),
    decision: null,
    effects: PUBLIC_MISSION_SHADOW_EFFECTS,
  };
}

function publicMissionProposalSource(proposals: ProposalsReadResult): Record<string, unknown> {
  return {
    sourceState: proposals.sourceState,
    sourcePresent: proposals.sourcePresent,
    complete: proposals.complete,
    filesRead: proposals.filesRead,
    unreadableFiles: proposals.unreadableFiles,
    invalidFiles: proposals.invalidFiles,
    stopReasons: proposals.stopReasons.slice(0, 8),
    limitExceeded: proposals.stopReasons.some((reason) =>
      reason === 'file-limit' || reason === 'byte-limit' || reason === 'per-file-byte-limit'),
  };
}

function publicMissionShadow(
  observation: MissionShadowObservation,
  nodeKinds: ReadonlyMap<string, 'work' | 'human-gate'>,
): Record<string, unknown> {
  const rawDecision = observation.suggestion?.decision;
  const rawNodeKey = rawDecision?.nodeKey;
  const nodeKey = typeof rawNodeKey === 'string' && PUBLIC_MISSION_NODE_KEY_RE.test(rawNodeKey)
    ? rawNodeKey
    : null;
  const disposition = rawDecision?.disposition === 'would-create' || rawDecision?.disposition === 'hold'
    ? rawDecision.disposition
    : null;
  const decision = disposition === null
    ? null
    : {
        disposition,
        reason: publicMissionText(rawDecision?.reason, 80),
        nodeKey,
        kind: nodeKey === null ? null : nodeKinds.get(nodeKey) ?? null,
      };
  const state = PUBLIC_MISSION_SHADOW_STATES.has(observation.state)
    ? observation.state
    : 'withheld';
  return {
    schemaVersion: 1,
    mode: 'shadow',
    authority: 'observation-only',
    state,
    reason: publicMissionText(observation.reason, 80),
    decision,
    effects: PUBLIC_MISSION_SHADOW_EFFECTS,
  };
}

function publicMissionRepo(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const normalized = value.trim().replace(/\\/g, '/');
  return basename(normalized).slice(0, 128) || null;
}

function publicMissionText(value: unknown, max = 1_000): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, max) : null;
}

function publicMissionTextList(value: unknown, maxItems = 8, maxText = 500): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const text = publicMissionText(entry, maxText);
    return text === null ? [] : [text];
  }).slice(0, maxItems);
}

const PUBLIC_MISSION_GRAPH_STATUSES = new Set([
  'blocked', 'ready', 'in-progress', 'awaiting-human', 'complete', 'failed',
]);
const PUBLIC_MISSION_NODE_STATUSES = new Set([
  'blocked', 'ready', 'active', 'proposed', 'awaiting-human', 'complete', 'failed',
]);

function publicMissionGraph(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const graph = value as Record<string, unknown>;
  if (graph['state'] !== 'valid' && graph['state'] !== 'invalid') return null;
  const rawNodes = Array.isArray(graph['nodes']) ? graph['nodes'] : [];
  const nodes = rawNodes.slice(0, 24).flatMap((rawNode) => {
    if (typeof rawNode !== 'object' || rawNode === null || Array.isArray(rawNode)) return [];
    const node = rawNode as Record<string, unknown>;
    const key = publicMissionText(node['key'], 80);
    const status = typeof node['status'] === 'string' && PUBLIC_MISSION_NODE_STATUSES.has(node['status'])
      ? node['status']
      : null;
    if (key === null || status === null) return [];
    return [{
      key,
      status,
      blockedBy: publicMissionTextList(node['blockedBy'], 8, 80),
    }];
  });
  const status = typeof graph['status'] === 'string' && PUBLIC_MISSION_GRAPH_STATUSES.has(graph['status'])
    ? graph['status']
    : null;
  const digest = typeof graph['digest'] === 'string' && /^[a-f0-9]{64}$/.test(graph['digest'])
    ? graph['digest']
    : null;
  return {
    state: graph['state'],
    digest,
    issues: publicMissionTextList(graph['issues'], 12, 160),
    ...(status === null ? {} : { status }),
    nodes,
  };
}

function publicMissionBriefing(briefing: Record<string, unknown>): Record<string, unknown> {
  const rawGoals = Array.isArray(briefing['proposedGoals']) ? briefing['proposedGoals'] : [];
  return {
    generatedAt: publicMissionText(briefing['generatedAt'], 40),
    project: publicMissionRepo(briefing['project']),
    currentState: publicMissionText(briefing['currentState'], 4_000),
    gapToVision: publicMissionText(briefing['gapToVision'], 4_000),
    recommendedDirection: publicMissionTextList(briefing['recommendedDirection'], 8, 1_000),
    newProblems: publicMissionTextList(briefing['newProblems'], 8, 1_000),
    questionsForMason: publicMissionTextList(briefing['questionsForMason'], 8, 1_000),
    proposedGoals: rawGoals.slice(0, 3).map((goal) => {
      const entry = typeof goal === 'object' && goal !== null
        ? goal as Record<string, unknown>
        : {};
      return {
        key: publicMissionText(entry['key'], 80),
        objective: publicMissionText(entry['objective'], 4_000),
        rationale: publicMissionText(entry['rationale'], 4_000),
        specPriority: publicMissionText(entry['specPriority'], 200),
        targetRepo: publicMissionRepo(entry['targetRepo']),
        dependsOn: publicMissionTextList(entry['dependsOn'], 8, 80),
        deliverable: publicMissionText(entry['deliverable'], 1_000),
        acceptanceEvidence: publicMissionTextList(entry['acceptanceEvidence'], 8, 500),
        riskClass: entry['riskClass'] === 'low' || entry['riskClass'] === 'medium' || entry['riskClass'] === 'high'
          ? entry['riskClass']
          : null,
        humanGate: typeof entry['humanGate'] === 'boolean' ? entry['humanGate'] : null,
        outcome: typeof entry['outcome'] === 'object' && entry['outcome'] !== null && !Array.isArray(entry['outcome'])
          ? {
              desiredOutcome: publicMissionText((entry['outcome'] as Record<string, unknown>)['desiredOutcome'], 1_000),
              successSignals: publicMissionTextList((entry['outcome'] as Record<string, unknown>)['successSignals'], 8, 500),
              guardrails: publicMissionTextList((entry['outcome'] as Record<string, unknown>)['guardrails'], 8, 500),
            }
          : null,
      };
    }),
  };
}

async function buildVisionMissionSnapshot(cfg: AshlrConfig): Promise<Record<string, unknown>> {
  let briefing: Record<string, unknown> | null = null;
  let briefingSource: VisionMissionSourceStatus;
  let strategistModule: typeof import('../vision/strategist.js') | null = null;
  try {
    strategistModule = await import('../vision/strategist.js');
    const read = strategistModule.readLatestBriefingDetailed();
    briefing = read.briefing as unknown as Record<string, unknown> | null;
    briefingSource = {
      sourceState: read.sourceState,
      sourcePresent: read.sourcePresent,
      complete: read.complete,
      reason: read.reason,
    };
  } catch {
    briefingSource = {
      sourceState: 'degraded', sourcePresent: true, complete: false,
      reason: 'briefing-reader-unavailable',
    };
  }

  if (briefing === null) {
    return {
      schemaVersion: 1,
      state: briefingSource.sourceState,
      authority: 'planning-only',
      briefing: null,
      preview: null,
      shadow: publicMissionShadowUnavailable('briefing-missing'),
      sources: {
        briefing: briefingSource,
        goals: null,
        enrollment: null,
        proposals: null,
      },
    };
  }

  try {
    const [strategist, goals, completion, focus, policy, inbox, shadowObserver] = await Promise.all([
      strategistModule ?? import('../vision/strategist.js'),
      import('../goals/store.js'),
      import('../goals/completion.js'),
      import('../goals/focus.js'),
      import('../sandbox/policy.js'),
      import('../inbox/store.js'),
      import('../vision/mission-shadow-observer.js'),
    ]);
    const inventory = goals.listGoalsDetailed();
    const proposals = inbox.listProposalsDetailed({ requireComplete: true });
    const enrollment = policy.readEnrollmentRegistry();
    if (enrollment.state === 'degraded') {
      return {
        schemaVersion: 1,
        state: 'degraded',
        authority: 'planning-only',
        briefing: publicMissionBriefing(briefing),
        preview: null,
        shadow: publicMissionShadowUnavailable('enrollment-source-incomplete', 'withheld'),
        sources: {
          briefing: briefingSource,
          goals: {
            sourceState: inventory.sourceState,
            sourcePresent: inventory.sourcePresent,
            complete: inventory.complete,
            scannedFiles: inventory.scannedFiles,
            unreadableFiles: inventory.unreadableFiles,
            limitExceeded: inventory.limitExceeded,
          },
          enrollment: {
            sourceState: 'degraded', sourcePresent: true, complete: false,
            reason: enrollment.reason,
          },
          proposals: publicMissionProposalSource(proposals),
        },
      };
    }
    const enrolledRepos = enrollment.repos;
    const proposalById = new Map(proposals.proposals.map((proposal) => [proposal.id, proposal]));
    const preview = strategist.previewBriefingAdoption(
      briefing as unknown as Parameters<typeof strategist.previewBriefingAdoption>[0],
      {
        enrolledRepos,
        existingGoals: inventory.goals,
        goalSourceState: inventory.sourceState,
        activeThreshold: focus.goalFocusActiveThreshold(cfg),
        goalRealized: (goal) => {
          const required = goal.milestones.filter((milestone) => milestone.status !== 'skipped');
          return required.length > 0 && required.every((milestone) =>
            milestone.proposalId !== null &&
            completion.proposalCompletesGoalMilestone(proposalById.get(milestone.proposalId)),
          );
        },
      },
    );
    const graphResult = strategist.compileBriefingMissionGraph(
      briefing as unknown as Parameters<typeof strategist.compileBriefingMissionGraph>[0],
      enrolledRepos,
    );
    let shadow = publicMissionShadowUnavailable('mission-graph-invalid', 'withheld');
    if (graphResult?.ok) {
      try {
        shadow = publicMissionShadow(shadowObserver.observeMissionReconcileShadow({
          recordedAt: new Date().toISOString(),
          graph: graphResult.graph,
          briefing: briefing as unknown as Parameters<typeof strategist.compileBriefingMissionGraph>[0],
          briefingQuality: {
            sourceState: briefingSource.sourceState,
            sourcePresent: briefingSource.sourcePresent,
            complete: briefingSource.complete,
          },
          enrollment,
          goals: inventory,
          proposals,
          preview,
        }), new Map(graphResult.graph.nodes.map((node) => [node.key, node.kind])));
      } catch {
        shadow = publicMissionShadowUnavailable('shadow-observer-unavailable');
      }
    }
    const goalSource = {
      sourceState: inventory.sourceState,
      sourcePresent: inventory.sourcePresent,
      complete: inventory.complete,
      scannedFiles: inventory.scannedFiles,
      unreadableFiles: inventory.unreadableFiles,
      limitExceeded: inventory.limitExceeded,
    };
    const state = briefingSource.sourceState === 'healthy' && inventory.sourceState !== 'degraded' &&
      proposals.sourceState !== 'degraded' && proposals.complete === true &&
      preview.missionGraph?.state !== 'invalid'
      ? 'healthy'
      : 'degraded';
    return {
      schemaVersion: 1,
      state,
      authority: 'planning-only',
      briefing: publicMissionBriefing(briefing),
      shadow,
      preview: {
        briefingGeneratedAt: publicMissionText(preview.briefingGeneratedAt, 40),
        goalSourceState: preview.goalSourceState,
        activeThreshold: preview.activeThreshold,
        openGoalCount: preview.openGoalCount,
        availableSlots: preview.availableSlots,
        proposedCount: preview.proposedCount,
        createCount: preview.createCount,
        skippedCount: preview.skippedCount,
        entries: preview.entries.map((entry) => ({
          index: entry.index,
          objective: entry.objective,
          targetRepo: publicMissionRepo(entry.targetRepo),
          disposition: entry.disposition,
          reason: entry.reason,
        })),
        ...(preview.missionGraph ? { missionGraph: publicMissionGraph(preview.missionGraph) } : {}),
      },
      sources: {
        briefing: briefingSource,
        goals: goalSource,
        enrollment: {
          sourceState: 'healthy',
          sourcePresent: enrolledRepos.length > 0,
          complete: true,
          enrolledRepos: enrolledRepos.length,
          reason: enrollment.reason,
        },
        proposals: publicMissionProposalSource(proposals),
      },
    };
  } catch {
    return {
      schemaVersion: 1,
      state: 'degraded',
      authority: 'planning-only',
      briefing: publicMissionBriefing(briefing),
      preview: null,
      shadow: publicMissionShadowUnavailable('shadow-observer-unavailable'),
      sources: {
        briefing: briefingSource,
        goals: {
          sourceState: 'degraded', sourcePresent: true, complete: false,
          reason: 'mission-preview-unavailable',
        },
        enrollment: null,
        proposals: null,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Write a 500 JSON error. Never throws. */
function send500(res: ServerResponse, msg = 'internal error'): void {
  void msg; // retained at call sites for private diagnostics; never disclose it.
  sendJson(res, 500, { code: 'INTERNAL_ERROR', error: 'internal server error' });
}

/**
 * Parse and validate the `window` query param for /api/pulse.
 * Allowed: '1d' | '7d' | '30d'; default '7d'.
 */
function parseWindow(raw: string | undefined): '1d' | '7d' | '30d' {
  if (raw === '1d' || raw === '7d' || raw === '30d') return raw;
  return '7d';
}

/**
 * Extract the value of a query parameter from a URL (or URL path string).
 * Returns undefined if not present.
 */
function getQueryParam(url: string, name: string): string | undefined {
  try {
    // URL may be just a path+query — prepend a dummy base so URL() can parse.
    const parsed = new URL(url, 'http://localhost');
    const v = parsed.searchParams.get(name);
    return v === null ? undefined : v;
  } catch {
    return undefined;
  }
}

/**
 * Extract the path from the request URL, without query string.
 * Never throws; falls back to '/'.
 */
function reqPath(req: IncomingMessage): string {
  try {
    const raw = req.url ?? '/';
    const parsed = new URL(raw, 'http://localhost');
    return parsed.pathname;
  } catch {
    return '/';
  }
}

// ---------------------------------------------------------------------------
// SSE handler
// ---------------------------------------------------------------------------

/** Build the current runs slice payload for SSE. */
function buildSseRunsPayload(runs = listRuns({ limit: 20 })): unknown {
  return runs.slice(0, 20).map((r) => ({
    id: r.id,
    goal: r.goal,
    status: r.status,
    tokens: (r.usage?.tokensIn ?? 0) + (r.usage?.tokensOut ?? 0),
    updatedAt: r.updatedAt,
  }));
}

/** Build the current swarms slice payload for SSE. */
function buildSseSwarmsPayload(swarms = listSwarms({ limit: 20 })): unknown {
  return swarms.slice(0, 20).map((s) => ({
    id: s.id,
    goal: s.goal,
    status: s.status,
    tasksDone: s.tasks.filter(
      (t) => t.status === 'done' || t.status === 'skipped',
    ).length,
    tasksTotal: s.tasks.length,
    updatedAt: s.updatedAt,
  }));
}

/** Share one bounded history projection across every SSE client in a poll window. */
async function cachedSseHistoryProjection(projections?: ReadProjectionReader): Promise<SseHistoryProjection> {
  const now = Date.now();
  if (sseHistoryProjection && now < sseHistoryProjection.expiresAt) {
    return sseHistoryProjection;
  }
  const history = projections
    ? await Promise.all([projections.read('runs'), projections.read('swarms')])
    : undefined;
  sseHistoryProjection = {
    runs: buildSseRunsPayload(history?.[0]),
    swarms: buildSseSwarmsPayload(history?.[1]),
    expiresAt: Date.now() + SSE_HISTORY_CACHE_MS,
  };
  return sseHistoryProjection;
}

/** One NAMED SSE frame, sanitised for the public wire. */
function serializeSseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(sanitizePublicJson(payload))}\n\n`;
}

/**
 * The leader-board fingerprint, sampled at most once per half tick for every
 * open stream together (each stream used to open+fstat+close the file itself
 * on its own timer).
 */
let fleetBoardDigestShared: { at: number; value: Promise<string | null> } | null = null;
function sharedFleetBoardDigest(): Promise<string | null> {
  const now = Date.now();
  if (fleetBoardDigestShared && now - fleetBoardDigestShared.at < SSE_POLL_MS / 2) return fleetBoardDigestShared.value;
  const value = fleetBoardDigest();
  fleetBoardDigestShared = { at: now, value };
  return value;
}

/**
 * Emit the polled /api/events frames for the union of the open streams'
 * topics, in the historical per-tick order, each as soon as it is read. Runs
 * once per shared poll, not once per client.
 */
async function pollSseFrames(
  cfg: AshlrConfig,
  allowDispatch: boolean,
  projections: ReadProjectionReader | undefined,
  topics: ReadonlySet<SseTopic>,
  emit: (frame: SsePollFrame<SseTopic>) => void,
): Promise<void> {
  const wantsHistory = topics.has('runs') || topics.has('swarms');
  const wantsDaemon = topics.has('daemon') || topics.has('fleet-activity') || topics.has('snapshot');
  if (wantsHistory) {
    try {
      const history = await cachedSseHistoryProjection(projections);
      if (topics.has('runs')) emit({ topic: 'runs', event: 'runs', payload: history.runs });
      if (topics.has('swarms')) emit({ topic: 'swarms', event: 'swarms', payload: history.swarms });
    } catch { /* Keep sending explicit daemon provenance if history is unavailable. */ }
  }
  // M32: live inbox + daemon state for the web command center. Metadata
  // only — the inbox event carries id/title/kind, never diffs.
  if (topics.has('inbox')) {
    try {
      const pending = projections
        ? (await projections.read('proposals')).filter((proposal) => proposal.status === 'pending')
        : listProposals({ status: 'pending' });
      emit({
        topic: 'inbox',
        event: 'inbox',
        payload: {
          pending: pending.length,
          proposals: pending.slice(0, 20).map((p) => ({
            id: p.id,
            title: p.title,
            kind: p.kind,
            repo: p.repo,
            origin: p.origin,
            createdAt: p.createdAt,
          })),
        },
      });
    } catch { /* inbox slice is best-effort */ }
  }
  if (!wantsDaemon) return;
  let snap: DashboardSnapshotWithSourceQuality | null = null;
  if (topics.has('snapshot')) {
    try {
      snap = await buildCachedSnapshot(cfg, projections);
    } catch {
      // Keep the event stream alive with explicit unavailable provenance.
    }
  }
  const daemon = await readFreshDaemonObservation(projections);
  if (topics.has('daemon')) {
    emit({ topic: 'daemon', event: 'daemon', payload: legacyDaemonProjection(daemon) });
    emit({ topic: 'daemon', event: 'daemon-observation', payload: daemon });
  }
  // M90: fleet-activity liveness pulse — carry daemon tick count so the
  // Fleet Activity tab can update its "last tick" indicator in real-time
  // without a full /api/fleet-activity poll.
  if (topics.has('fleet-activity')) {
    emit({
      topic: 'fleet-activity',
      event: 'fleet-activity-ping',
      payload: {
        running: daemon.running === true,
        lastTickAt: daemon.lastTickAt,
        tickCount: Array.isArray(daemon.ticks) ? daemon.ticks.length : 0,
      },
    });
    emit({
      topic: 'fleet-activity',
      event: 'fleet-activity-observation',
      payload: {
        runtimeState: daemon.runtimeState,
        sourceQuality: daemon.sourceQuality,
        running: daemon.running,
        lastTickAt: daemon.lastTickAt,
        tickCount: Array.isArray(daemon.ticks) ? daemon.ticks.length : null,
      },
    });
  }
  // M213: dashboard snapshot push — lets fleet-dashboard update without polling.
  if (snap) {
    emit({
      topic: 'snapshot',
      event: 'snapshot',
      payload: { ...withFreshDaemonObservation(snap, daemon), dispatchEnabled: allowDispatch },
    });
  }
}

/**
 * One shared poll hub per (config, dispatch flag, read-projection reader):
 * the snapshot carries `dispatchEnabled` and the reader decides where reads
 * run, so streams that differ in either cannot share frames. A hub exists
 * only while it has a subscriber.
 */
const sseHubs = new WeakMap<AshlrConfig, Map<string, SsePollHub<SseTopic>>>();
const sseProjectionIds = new WeakMap<ReadProjectionReader, number>();
let nextSseProjectionId = 1;

function sseHubFor(cfg: AshlrConfig, allowDispatch: boolean, projections: ReadProjectionReader | undefined): SsePollHub<SseTopic> {
  let projectionId = 0;
  if (projections) {
    projectionId = sseProjectionIds.get(projections) ?? 0;
    if (projectionId === 0) {
      projectionId = nextSseProjectionId++;
      sseProjectionIds.set(projections, projectionId);
    }
  }
  const key = `${allowDispatch ? 1 : 0}:${projectionId}`;
  let byKey = sseHubs.get(cfg);
  if (!byKey) {
    byKey = new Map();
    sseHubs.set(cfg, byKey);
  }
  const existing = byKey.get(key);
  if (existing) return existing;
  const owner = byKey;
  const hub = createSsePollHub<SseTopic>({
    baseMs: SSE_POLL_MS,
    maxIntervalMs: SSE_IDLE_MAX_POLL_MS,
    quietResendMs: SSE_UNCHANGED_RESEND_MS,
    poll: (topics, emit) => pollSseFrames(cfg, allowDispatch, projections, topics, emit),
    serialize: (frame) => serializeSseFrame(frame.event, frame.payload),
    onIdle: () => { if (owner.get(key) === hub) owner.delete(key); },
  });
  byKey.set(key, hub);
  return hub;
}

/**
 * Handle GET /api/events: stream run/swarm/snapshot updates as Server-Sent Events (M213).
 *
 * On each shared poll, re-reads listRuns() + listSwarms() and emits NAMED SSE
 * events — `event: runs` and `event: swarms` — each carrying its own JSON
 * payload. The named events match the client's EventSource listeners
 * (es.addEventListener('runs'|'swarms', ...)) so live burndown patches the
 * views without a full reload. (An unnamed `data:` frame would dispatch only
 * to es.onmessage, which the client does not register.)
 *
 * Every stream subscribes to ONE shared poll (sse-poll-hub.ts): runs, swarms,
 * inbox, daemon and snapshot frames are read, sanitised and serialised once
 * per poll for all clients; a client is not re-sent a frame it already has
 * (except every SSE_UNCHANGED_RESEND_MS); the poll backs off from SSE_POLL_MS
 * to SSE_IDLE_MAX_POLL_MS while nothing changes; and it stops when the last
 * stream leaves. A stream leaves on:
 *   (a) client disconnect (req 'close' event)
 *   (b) server shutdown (drainSseConnections())
 *
 * Concurrent connections are capped (SSE_MAX_CONNECTIONS) to bound timer/
 * socket growth; excess connections get a 503.
 */
function handleSseEvents(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: AshlrConfig,
  allowDispatch: boolean,
  readSession: { id: string; expiresAt: number },
  projections?: ReadProjectionReader,
): void {
  const topics = parseSseTopics(getQueryParam(req.url ?? '', 'topics'));

  // Cap concurrent SSE connections to bound timer/socket growth.
  if (_sseCleanups.size >= SSE_MAX_CONNECTIONS) {
    sendJson(res, 503, { error: 'too many live connections' });
    return;
  }

  // Install the response error listener before the first header/body write.
  // The indirection observes the fully wired cleanup once registration is
  // complete, while also preventing an early EventEmitter 'error' crash.
  let cleanup: () => void = () => {};
  if (typeof res.on === 'function') res.on('error', () => cleanup());

  // SSE headers — no buffering, keep-alive.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store',
    'Connection': 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
  });

  // Write an initial comment to flush headers to client.
  try {
    res.write(': connected\n\n');
  } catch {
    return; // Socket already gone.
  }

  // Helper: write one SSE frame / NAMED event so the client's per-name
  // listeners fire. A full socket buffer pauses this stream (and the shared
  // poll then skips it) until 'drain'; 10 s without drain closes it.
  let backpressured = false;
  let backpressureTimer: ReturnType<typeof setTimeout> | undefined;
  let cleaned = false;
  function writeFrame(line: string): boolean {
    if (cleaned || backpressured) return false;
    try {
      if (!res.write(line)) {
        backpressured = true;
        // Resolve cleanup when the timer fires; the initial snapshot can
        // backpressure before the fully-wired cleanup closure is assigned.
        backpressureTimer = setTimeout(() => cleanup(), 10_000);
        res.once('drain', () => {
          backpressured = false;
          if (backpressureTimer) clearTimeout(backpressureTimer);
          backpressureTimer = undefined;
        });
      }
      return true;
    } catch {
      // Socket closed; cleanup will be triggered by 'close' event.
      return false;
    }
  }
  function sendNamed(event: string, payload: unknown): void {
    if (cleaned || backpressured) return;
    let line: string;
    try { line = serializeSseFrame(event, payload); } catch { return; }
    writeFrame(line);
  }

  // Verse: per-connection digest of the session list so `verse-sessions` is
  // pushed only when something changed (the sidebar refreshes on it). Starts
  // at '' (= "no engine / no sessions") so servers that never touch Verse
  // emit nothing extra on this stream.
  let lastVerseDigest = '';

  // Verse session list (src/core/verse/verse-api.ts). Metadata only —
  // VerseSession records carry no launcher/env. Synchronous and cheap, so it
  // runs on every base tick, OUTSIDE the shared poll: a slow snapshot build
  // must never hold the sidebar back (it used to, for up to 14 s).
  function pushVerseSessionsIfChanged(): void {
    if (cleaned || !topics.has('verse-sessions')) return;
    try {
      const digest = verseSessionsDigest();
      if (digest !== lastVerseDigest) {
        lastVerseDigest = digest;
        sendNamed('verse-sessions', { sessions: verseSessionsSnapshot() });
      }
    } catch { /* verse slice is best-effort */ }
  }

  let lastAccountReadingsDigest: string | null = null;
  function pushAccountReadingsIfChanged(): void {
    if (cleaned || backpressured || !topics.has('verse-account-readings')) return;
    try {
      const digest = verseAccountReadingsDigest(cfg);
      if (digest === null) { lastAccountReadingsDigest = null; return; }
      if (digest !== lastAccountReadingsDigest) {
        lastAccountReadingsDigest = digest;
        // Invalidation only: no account identifiers, balances, timestamps or digest.
        sendNamed('verse-account-readings', { changed: true });
      }
    } catch { /* unavailable publications never imply a completed reading */ }
  }

  // Fleet board: the Leader rewrites coordination/leader-board.json once per
  // tick from another process, so the file's size:mtime digest is the cheap
  // per-tick check fleetBoardDigest was written for. The payload is
  // invalidation-only ({changed:true}) — the pane refetches /api/fleet/board,
  // which carries the board itself; the digest never leaves the process. The
  // first sample sets the baseline silently: the pane's own mount fetch
  // already holds the current board, so an immediate invalidation would only
  // force a duplicate read. undefined = not yet sampled; null is a real
  // digest state (absent/unreadable board) and diffs against it push like any
  // other change. The stat itself is shared by every stream in a tick.
  let fleetBoardDigestState: string | null | undefined;
  let fleetBoardDigestInFlight = false;
  function pushFleetBoardIfChanged(): void {
    if (cleaned || backpressured || fleetBoardDigestInFlight || !topics.has('fleet-board')) return;
    fleetBoardDigestInFlight = true;
    void sharedFleetBoardDigest()
      .then((digest) => {
        if (cleaned || backpressured) return;
        if (fleetBoardDigestState !== undefined && digest !== fleetBoardDigestState) {
          sendNamed('fleet-board', { changed: true });
        }
        fleetBoardDigestState = digest;
      })
      .catch(() => { /* a failed stat is not a change */ })
      .finally(() => { fleetBoardDigestInFlight = false; });
  }

  // Leader thread: written by other processes (leader tick, Telegram, iMessage),
  // so the file system says when it changed. No message bodies: the client
  // refetches through the authenticated thread route.
  const unwatchLeaderThread = topics.has('leader-thread')
    ? watchLeaderThread(() => sendNamed('leader-thread', { at: new Date().toISOString() }))
    : () => {};
  let lastComputePulse = 0;

  // Send the Verse slice immediately; the shared hub polls the rest
  // (runs, swarms, inbox, daemon, snapshot) right away for a new subscriber.
  pushVerseSessionsIfChanged();
  pushAccountReadingsIfChanged();

  // The Verse list check is also a push target for notifyVerseSessionsChanged().
  verseSessionPushers.add(pushVerseSessionsIfChanged);
  const subscriber: SsePollSubscriber<SseTopic> = {
    topics,
    write: (frame) => writeFrame(frame),
    tick: () => {
      pushVerseSessionsIfChanged();
      pushAccountReadingsIfChanged();
      pushFleetBoardIfChanged();
      // External dispatchd and node workers don't share this process. The
      // console resamples its local observations on this bounded cadence.
      if (topics.has('fleet-compute') && !cleaned && !backpressured && Date.now() - lastComputePulse >= 3 * SSE_POLL_MS) {
        lastComputePulse = Date.now();
        sendNamed('fleet-compute', { refresh: true });
      }
    },
  };
  const unsubscribe = sseHubFor(cfg, allowDispatch, projections).subscribe(subscriber);

  // Cleanup: leave the shared poll and end the response.
  cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    verseSessionPushers.delete(pushVerseSessionsIfChanged);
    unwatchLeaderThread();
    unsubscribe();
    if (backpressureTimer) clearTimeout(backpressureTimer);
    if (expiryTimer) clearTimeout(expiryTimer);
    deregisterSse(sseId);
    try {
      res.end();
    } catch {
      // Already ended.
    }
  };

  const sseId = registerSse(cleanup, readSession.id);

  const expiryDelay = readSession.expiresAt - Date.now();
  const expiryTimer = setTimeout(() => {
    sendNamed('session-expired', { expired: true });
    cleanup();
  }, Math.max(0, expiryDelay));

  // Clear on client disconnect.
  req.on('close', cleanup);
  req.on('error', cleanup);
}

// ---------------------------------------------------------------------------
// Dispatch route (token-guarded, ONLY when allowDispatch === true)
// ---------------------------------------------------------------------------

/**
 * Handle POST /api/run — launch `runGoal` with budget-capped, local-first opts.
 *
 * Security:
 *  - Route does not exist (404) when ctx.allowDispatch is false.
 *  - Requires `x-ashlr-token` header equal to ctx.token (constant-time compare).
 *    Missing/wrong token -> 401.
 *  - Requires `Content-Type: application/json` -> 415 otherwise (defence in
 *    depth against simple-request form-POST CSRF; the token check is the
 *    actual control).
 *  - Body is JSON { goal, budget?, maxSteps?, parallel? }.
 *  - allowCloud is always false; maxTokens and maxSteps are clamped to sane
 *    local-first ceilings (never higher than the CLI defaults).
 */
async function handleDispatch(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: AshlrConfig,
  ctx: { token: string },
): Promise<void> {
  // Token (constant-time) + JSON Content-Type gate — blocks simple-request
  // form-POST CSRF before body parsing (the token is the real control).
  if (!passesMutationGate(req, res, ctx.token)) {
    return;
  }

  // Parse body.
  let body: unknown;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: 'invalid JSON body' });
    return;
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    sendJson(res, 400, { error: 'body must be a JSON object' });
    return;
  }

  const obj = body as Record<string, unknown>;
  const goal = typeof obj['goal'] === 'string' ? obj['goal'].trim() : '';
  if (!goal) {
    sendJson(res, 400, { error: '"goal" (string) is required' });
    return;
  }

  // Local-first budget ceilings — never elevated by caller input.
  const MAX_TOKENS_CEILING = 200_000;
  const MAX_STEPS_CEILING = 40;

  const rawMaxTokens =
    typeof obj['maxTokens'] === 'number' ? obj['maxTokens'] : MAX_TOKENS_CEILING;
  const rawMaxSteps =
    typeof obj['maxSteps'] === 'number' ? obj['maxSteps'] : MAX_STEPS_CEILING;
  const throughput = currentThroughputLevel();
  const rawParallel =
    typeof obj['parallel'] === 'number' ? obj['parallel'] : throughput.level;

  const maxTokens = Math.min(Math.max(1, Math.floor(rawMaxTokens)), MAX_TOKENS_CEILING);
  const maxSteps = Math.min(Math.max(1, Math.floor(rawMaxSteps)), MAX_STEPS_CEILING);
  const requestedParallel = Math.max(1, Math.floor(rawParallel));
  const parallel = throughput.measuredLimit === null
    ? Math.min(requestedParallel, throughput.level)
    : Math.min(requestedParallel, throughput.measuredLimit);

  // Run goal (local-first, never cloud).
  try {
    const runState = await runGoal(goal, cfg, {
      budget: {
        maxTokens,
        maxSteps,
        allowCloud: false, // NEVER allow cloud via the dispatch endpoint
      },
      parallel,
      allowCloud: false,
      json: true,
    });

    noteThroughputSample({ saturated: false });
    sendJson(res, 200, {
      id: runState.id,
      status: runState.status,
      goal: runState.goal,
      usage: runState.usage,
      result: runState.result,
    });
  } catch (err) {
    noteThroughputSample({ saturated: true });
    const msg = err instanceof Error ? err.message : String(err);
    send500(res, `run failed: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// Main handleApi export
// ---------------------------------------------------------------------------

/**
 * Handle a single request if its URL matches an /api/* route.
 *
 * @returns true if the request was an /api/* route and a response was written;
 *          false otherwise (server.ts falls through to static serving).
 *
 * Never throws — all errors are caught and returned as JSON 500 responses.
 */
export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: AshlrConfig,
  ctx: {
    token: string;
    allowDispatch: boolean;
    readSession?: { id: string; expiresAt: number };
    readProjections?: ReadProjectionReader;
    usageResourcesApi?: import('../verse/api-modules.js').ApiModule;
    mergeLatencyApi?: import('../verse/api-modules.js').ApiModule;
    /**
     * Injected by server.ts so the Tier-1 import closure does not absorb the bot template
     * store or the live node capacity readers (test/authority-tier1-closure-310b.test.ts).
     */
    botTemplatesApi?: (req: IncomingMessage, res: ServerResponse, ctx: { token: string; allowDispatch: boolean }) => Promise<boolean>;
    nodeProfiles?: readonly NodeProfile[];
  },
): Promise<boolean> {
  const path = reqPath(req);

  // Only handle /api/* paths.
  if (!path.startsWith('/api/') && path !== '/api') {
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();

  try {
    if (path === '/api/repos' && method === 'GET') {
      const { listManagedRepos } = await import('../fleet/repos-manager.js');
      sendJson(res, 200, await listManagedRepos());
      return true;
    }

    if (path === '/api/repos/priority' && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let body: { repo?: unknown; priority?: unknown } | null;
      try { body = JSON.parse(await readBody(req)); }
      catch { body = null; }
      const { canonicalMarketRepo, isRepoPriority } = await import('../fleet/repo-market.js');
      const repo = typeof body?.repo === 'string' ? canonicalMarketRepo(body.repo) : null;
      if (!repo || !body || !isRepoPriority(body.priority)) {
        sendJson(res, 400, { error: 'Use a GitHub owner/name and a priority of boost, normal, or pause.' });
        return true;
      }
      const { requestRepoPriority } = await import('../fleet/repos-manager.js');
      if (!requestRepoPriority(repo, body.priority)) {
        sendJson(res, 403, { error: 'Request priority changes on the fleet leader.', code: 'priority-leader-only' });
        return true;
      }
      sendJson(res, 202, { repo, priority: body.priority, status: 'pending-scheduler' });
      return true;
    }

    if (path === '/api/agents/chat') {
      const response = agentChatResponse(method, req.url ?? '');
      sendJson(res, response.code, response.body);
      return true;
    }
    if (path.startsWith('/api/teams/') && await handleTeamInvites(req, res, ctx)) return true;
    if (path.startsWith('/api/bots') && ctx.botTemplatesApi && await ctx.botTemplatesApi(req, res, ctx)) return true;
    if (path === '/api/usage/lanes' && method === 'GET') {
      const { readLaneAllowance } = await import('../usage/lane-allowance.js');
      sendJson(res, 200, await readLaneAllowance());
      return true;
    }
    if (path === '/api/usage/spend' && method === 'GET') {
      const { readUsageSpend } = await import('../usage/spend.js');
      sendJson(res, 200, await readUsageSpend());
      return true;
    }
    if (path === '/api/usage/burn' && method === 'GET') {
      // Same report as `phm fleet burn --json` (usage.burn.v1).
      const { readBurnWho } = await import('../usage/burn-who.js');
      sendJson(res, 200, await readBurnWho());
      return true;
    }
    if (path === '/api/fleet/pace' && method === 'GET') {
      // Same report as `phm fleet pace --json` (fleet.pace.v1).
      const { readFleetPace } = await import('../fleet/pace-verdict.js');
      sendJson(res, 200, await readFleetPace());
      return true;
    }
    if (path === '/api/usage/runway' && method === 'GET') {
      // Same snapshot as `phm pool runway --json` (pool.runway.v1).
      const { readPoolRunway } = await import('../usage/runway-read.js');
      sendJson(res, 200, await readPoolRunway());
      return true;
    }
    if (path === HOST_SUMMARY_PATH) {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method not allowed' });
      } else {
        sendJson(res, 200, await buildHostSummary(cfg, req.socket));
      }
      return true;
    }

    // ── GET /api/snapshot ───────────────────────────────────────────────────
    if (path === '/api/resource' && method === 'GET') {
      const { readResourceView } = await import('../fabric/resource-view-store.js');
      sendJson(res, 200, await readResourceView());
      return true;
    }

    if (path === '/api/snapshot' && method === 'GET') {
      const snapshot = await buildCachedSnapshot(cfg, ctx.readProjections);
      // Read authority after the potentially slow snapshot build so the
      // serialized daemon verdict is the final observation in this response.
      const daemonObservation = await readFreshDaemonObservation(ctx.readProjections);
      // M32: additive field so the frontend can show (not guess) whether the
      // dispatch/approve surfaces exist on this server instance.
      sendJson(res, 200, {
        ...withFreshDaemonObservation(snapshot, daemonObservation),
        dispatchEnabled: ctx.allowDispatch,
      });
      return true;
    }

    // ── GET /api/config/effective ───────────────────────────────────────────
    // Read-only operator config visibility. Re-reads raw config metadata so
    // source labels can distinguish configured values from defaults.
    if (path === '/api/config/effective' && method === 'GET') {
      sendJson(res, 200, loadEffectiveConfigSnapshot());
      return true;
    }

    // ── GET/PUT /api/ui-settings ────────────────────────────────────────────
    // The operator's appearance + layout preferences, stored in ~/.ashlr/ui.json
    // (src/core/ui-settings.ts). The file is the source of truth; the UI and
    // agents edit the same document.
    if (path === UI_SETTINGS_PATH) {
      return handleUiSettingsApi(ctx, req, res, method);
    }

    // ── GET /api/portfolio ────────────────────────────────────────────────────
    // M29: read-only org-level portfolio projection. Reuses buildSnapshot (the
    // same enrollment/index-scoped read as /api/snapshot) and surfaces ONLY the
    // optional `.portfolio` section, or null when it was not populated (older
    // producer / empty enrollment). NO mutation endpoint — there is no apply/
    // approve/dispatch here; aggregation only. Never throws (caught below).
    if (path === '/api/portfolio' && method === 'GET') {
      const snapshot = await buildCachedSnapshot(cfg, ctx.readProjections);
      sendJson(res, 200, snapshot.portfolio ?? null);
      return true;
    }

    // Read-only Mission Outcome Room. This compiles the latest persisted
    // strategist briefing against current goal-focus and enrollment snapshots;
    // it never runs the strategist, adopts a briefing, creates a goal, or grants
    // execution authority.
    if (path === '/api/vision/mission' && method === 'GET') {
      sendJson(res, 200, await buildVisionMissionSnapshot(cfg));
      return true;
    }

    // Recorded readiness is advisory. Keep filesystem projection in the bounded
    // worker even when a caller has intentionally disabled the general reader.
    if (path === '/api/universe/campaign-readiness' && method === 'GET') {
      const params = new URL(req.url ?? '', 'http://localhost').searchParams;
      const ids = params.getAll('campaignId');
      if (ids.length !== 1 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(ids[0]!) ||
          [...params.keys()].some((key) => key !== 'campaignId')) {
        sendJson(res, 400, { error: 'Expected exactly one campaignId and no other query parameters' });
        return true;
      }
      if (!ctx.readProjections) throw new ReadProjectionError('Universe campaign readiness requires the bounded reader');
      let readiness;
      try { readiness = await ctx.readProjections.read('universe-campaign-readiness', { campaignId: ids[0]! }); }
      catch { throw new ReadProjectionError('Universe campaign readiness is unavailable'); }
      sendJson(res, 200, readiness);
      return true;
    }

    // The graph reads a single selected universe. It never accepts a filesystem
    // root from browser input, and the server requires read authority first.
    if (path === '/api/universe/graph' && method === 'GET') {
      const params = new URL(req.url ?? '', 'http://localhost').searchParams;
      const ids = params.getAll('universeId');
      if (ids.length !== 1 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(ids[0]!) ||
          [...params.keys()].some((key) => key !== 'universeId')) {
        sendJson(res, 400, { error: 'Expected exactly one universeId and no other query parameters' });
        return true;
      }
      sendJson(res, 200, readUniverseGraph(ids[0]!));
      return true;
    }

    // The server authenticates this persisted experiment projection before
    // dispatch. Reading the population never starts a run or mutates its store.
    if (path === '/api/universe' && method === 'GET') {
      const overview = readUniverseOverview();
      // Evaluator messages are explicitly shared with the local generator, not
      // implicitly republished to browser clients. Codes remain useful in UI.
      const redactRun = (run: (typeof overview.universes)[number]['runs'][number]) => ({ ...run,
        trials: run.trials.map((trial) => ({ ...trial, ...(trial.diagnostics ? {
          diagnostics: trial.diagnostics.map(({ code }) => ({ code, message: '[omitted from web view]' })),
        } : {}) })),
      });
      sendJson(res, 200, { ...overview, universes: overview.universes.map((universe) => ({ ...universe,
        runs: universe.runs.map(redactRun), activeRun: universe.activeRun ? redactRun(universe.activeRun) : null,
      })) });
      return true;
    }

    // Authenticated by server.ts before dispatch. This route is deliberately
    // read-only and independent from the control snapshot and daemon. The
    // public projection withholds private envelopes and all snapshot values
    // unless the append-only source is complete and authenticated.
    if (path === '/api/agent-os' && method === 'GET') {
      sendJson(res, 200, readAgentOsRuntimeSnapshotV1());
      return true;
    }

    // ── GET /api/runs ────────────────────────────────────────────────────────
    if (path === '/api/runs' && method === 'GET') {
      const runs = ctx.readProjections
        ? await ctx.readProjections.read('runs')
        : listRuns({ limit: 200 });
      sendJson(res, 200, runs);
      return true;
    }

    // ── GET /api/run/:id/events ──────────────────────────────────────────────
    // Per-run SSE tail — genuine live streaming for one run, distinct from
    // /api/events' fleet-wide fanout. Must be matched BEFORE
    // the /api/run/:id prefix check below, which would otherwise treat
    // "<id>/events" as a (nonexistent) run id. See src/core/web/run-stream.ts.
    {
      const eventsMatch = RUN_EVENTS_PATH_RE.exec(path);
      if (eventsMatch && method === 'GET') {
        if (!ctx.readSession || ctx.readSession.expiresAt <= Date.now()) {
          sendJson(res, 401, { code: 'SESSION_REQUIRED', error: 'valid read session required' });
          return true;
        }
        handleRunEventsSse(req, res, eventsMatch[1] ?? '', ctx.readSession);
        return true;
      }
    }

    // ── GET /api/run/:id ─────────────────────────────────────────────────────
    if (path.startsWith('/api/run/') && method === 'GET') {
      const id = path.slice('/api/run/'.length);
      if (!id) {
        sendJson(res, 400, { error: 'run id required' });
        return true;
      }
      const run = loadRun(id);
      if (!run) {
        sendJson(res, 404, { error: `run not found: ${id}` });
        return true;
      }
      sendJson(res, 200, run);
      return true;
    }

    // ── GET /api/swarms ──────────────────────────────────────────────────────
    if (path === '/api/swarms' && method === 'GET') {
      const swarms = ctx.readProjections
        ? await ctx.readProjections.read('swarms')
        : listSwarms({ limit: 200 });
      sendJson(res, 200, swarms);
      return true;
    }

    // ── GET /api/swarm/:id ───────────────────────────────────────────────────
    if (path.startsWith('/api/swarm/') && method === 'GET') {
      const id = path.slice('/api/swarm/'.length);
      if (!id) {
        sendJson(res, 400, { error: 'swarm id required' });
        return true;
      }
      const swarm = loadSwarm(id);
      if (!swarm) {
        sendJson(res, 404, { error: `swarm not found: ${id}` });
        return true;
      }
      sendJson(res, 200, swarm);
      return true;
    }

    // ── GET /api/pulse ───────────────────────────────────────────────────────
    if (path === '/api/pulse' && method === 'GET') {
      const rawWindow = getQueryParam(req.url ?? '', 'window');
      const window = parseWindow(rawWindow);
      const rollup = ctx.readProjections
        ? await ctx.readProjections.read('pulse', { window })
        : buildRollup(window, cfg);
      sendJson(res, 200, rollup);
      return true;
    }

    // ── GET /api/queue/stats ────────────────────────────────────────────────
    // RQ-QUEUE-5: the live station graph's feed — the same estimateQueueStats
    // over the private queue-visit journal that `phm queue stats --json`
    // prints. ?window=<seconds> selects a single window (default 3600),
    // mirroring the CLI's --window flag. Read-only; same read-authority class
    // as /api/pulse (the server boundary requires a read session).
    if (path === '/api/queue/stats' && method === 'GET') {
      const rawSeconds = getQueryParam(req.url ?? '', 'window');
      const seconds = rawSeconds === undefined ? 3600 : Number(rawSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        sendJson(res, 400, { error: 'window must be a positive number of seconds' });
        return true;
      }
      const { readQueueVisits } = await import('../queue/journal.js');
      const { estimateQueueStats } = await import('../queue/stats.js');
      sendJson(res, 200, estimateQueueStats(await readQueueVisits(), Date.now(), [seconds * 1000]));
      return true;
    }

    // ── GET /api/models ──────────────────────────────────────────
    // M335: joined per-model economics — ROI (M322) + real-world outcomes
    // (M332) + best-of-N win rates (M333). Read-only. ?window=7d|30d|all
    // (default 30d).
    if (path === '/api/models' && method === 'GET') {
      const rawW = getQueryParam(req.url ?? '', 'window');
      const statsWindow = rawW === '7d' ? '7d' : rawW === 'all' ? 'all' : '30d';
      const { computeModelStatsDetailed } = await import('../fleet/model-stats.js');
      const stats = computeModelStatsDetailed(statsWindow);
      sendJson(res, 200, { window: statsWindow, ...stats });
      return true;
    }

    // ── GET /api/scorecard ────────────────────────────────────────────────────
    // M356: fleet self-evaluation scorecard — velocity/quality/capability,
    // computed strictly from evidence stores (proposal store + decisions
    // ledger + persisted eval reports). Read-only, additive route mirroring
    // the /api/models pattern above. ?window=7d|30d (default 7d).
    if (path === '/api/scorecard' && method === 'GET') {
      const rawWindow = getQueryParam(req.url ?? '', 'window');
      const scWindow = rawWindow === '30d' ? '30d' : '7d';
      const { computeFleetScorecard } = await import('../fleet/scorecard.js');
      const scorecard = computeFleetScorecard(scWindow);
      sendJson(res, 200, scorecard);
      return true;
    }

    // ── GET /api/genome ──────────────────────────────────────────────────────
    if (path === '/api/genome' && method === 'GET') {
      const q = getQueryParam(req.url ?? '', 'q');
      if (q && q.trim()) {
        // Query mode: use recall.
        const hits = await recall(q, cfg);
        sendJson(res, 200, hits);
      } else {
        // List mode: load all genome entries.
        const entries = loadGenome(cfg);
        sendJson(res, 200, entries);
      }
      return true;
    }

    // ── GET /api/autonomy/evidence[/:id] ────────────────────────────────────
    // Read-only, metadata-only autonomy evidence. Evidence packs intentionally
    // do not contain raw diffs or command output; this endpoint mirrors that.
    if (path === '/api/autonomy/evidence' && method === 'GET') {
      const rawLimit = Number(getQueryParam(req.url ?? '', 'limit') ?? '20');
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 20;
      const { listAutonomyEvidencePacks } = await import('../autonomy/evidence-pack.js');
      const packs = listAutonomyEvidencePacks(limit);
      sendJson(res, 200, {
        total: packs.length,
        evidence: packs,
      });
      return true;
    }

    if (path.startsWith('/api/autonomy/evidence/') && method === 'GET') {
      const id = path.slice('/api/autonomy/evidence/'.length);
      if (!id || id.includes('/') || !/^[\w.-]+$/.test(id)) {
        sendJson(res, 400, { error: 'valid evidence proposal id required' });
        return true;
      }
      const { readAutonomyEvidencePack } = await import('../autonomy/evidence-pack.js');
      const pack = readAutonomyEvidencePack(id);
      if (!pack) {
        sendJson(res, 404, { error: `evidence pack not found: ${id}` });
        return true;
      }
      sendJson(res, 200, pack);
      return true;
    }

    // Valid `?status=` values for GET /api/inbox — mirrors INBOX_STATUS_FILTERS
    // in src/cli/inbox.ts exactly. `?limit=` beyond the default is capped at
    // INBOX_LIST_HARD_MAX_LIMIT regardless of what the caller asks for.
    const INBOX_STATUS_QUERY_VALUES = new Set<string>([
      'pending', 'approved', 'rejected', 'awaiting-host-merge', 'applied', 'failed', 'all',
    ]);
    const INBOX_LIST_DEFAULT_LIMIT = 200;
    const INBOX_LIST_HARD_MAX_LIMIT = 1000;

    // ── GET /api/inbox ───────────────────────────────────────────────────────
    // M23: read-only proposals view. Defaults to pending-only, byte-identical
    // to the original response, unless an explicit status/since/limit opts
    // into the "history" view — mirrors `ashlr inbox --status/--since/--limit`
    // (src/cli/inbox.ts) so the web surface can finally browse rejected/
    // approved/etc, not just pending. listProposals never throws; every param
    // is validated against a fixed set / parsed strictly, and the history
    // response is capped (INBOX_LIST_DEFAULT_LIMIT / hard max) so opting into
    // filtering can never hand the browser an unbounded JSON payload.
    if (path === '/api/inbox' && method === 'GET') {
      const statusParam = getQueryParam(req.url ?? '/', 'status');
      const sinceParam = getQueryParam(req.url ?? '/', 'since');
      const limitParam = getQueryParam(req.url ?? '/', 'limit');

      if (statusParam !== undefined && !INBOX_STATUS_QUERY_VALUES.has(statusParam)) {
        sendJson(res, 400, {
          error: `status must be one of: ${[...INBOX_STATUS_QUERY_VALUES].join(', ')}; got: ${statusParam}`,
        });
        return true;
      }
      let sinceMs: number | undefined;
      if (sinceParam !== undefined) {
        const parsed = Date.parse(sinceParam);
        if (Number.isNaN(parsed)) {
          sendJson(res, 400, { error: `since must be an ISO timestamp or YYYY-MM-DD, got: ${sinceParam}` });
          return true;
        }
        sinceMs = parsed;
      }
      let limit: number | undefined;
      if (limitParam !== undefined) {
        const n = /^[0-9]+$/.test(limitParam) ? Number.parseInt(limitParam, 10) : NaN;
        if (!Number.isFinite(n) || n <= 0) {
          sendJson(res, 400, { error: `limit must be a positive integer, got: ${limitParam}` });
          return true;
        }
        limit = Math.min(n, INBOX_LIST_HARD_MAX_LIMIT);
      }

      // No query params at all -> the exact original call/shape (pending
      // only, unbounded). Any explicit status/since/limit opts into history.
      const filtering = statusParam !== undefined || sinceMs !== undefined || limit !== undefined;
      const effectiveStatus: ProposalStatus | 'all' =
        (statusParam as ProposalStatus | 'all' | undefined) ?? (sinceMs !== undefined ? 'all' : 'pending');

      // Offload the full-directory read; filtering/response shape stay identical.
      const all = ctx.readProjections
        ? await ctx.readProjections.read('proposals')
        : listProposals();
      let matched = effectiveStatus === 'all' ? all : all.filter((p) => p.status === effectiveStatus);
      if (sinceMs !== undefined) {
        const floor = sinceMs;
        matched = matched.filter((p) => {
          const t = Date.parse(p.createdAt);
          return !Number.isNaN(t) && t >= floor;
        });
      }

      const shown = filtering ? matched.slice(0, limit ?? INBOX_LIST_DEFAULT_LIMIT) : matched;

      sendJson(res, 200, {
        pending: filtering ? all.filter((p) => p.status === 'pending').length : shown.length,
        total: all.length,
        proposals: shown,
        truncated: matched.length > shown.length,
        filters: { status: effectiveStatus, since: sinceParam ?? null, limit: limit ?? null },
      });
      return true;
    }

    // ── GET /api/inbox/:id — full proposal detail incl. diff (read-only; M32).
    if (path.startsWith('/api/inbox/') && method === 'GET') {
      const id = path.slice('/api/inbox/'.length);
      if (!id || id.includes('/')) {
        sendJson(res, 400, { error: 'proposal id required' });
        return true;
      }
      const proposal = loadProposal(id);
      if (!proposal) {
        sendJson(res, 404, { error: `proposal not found: ${id}` });
        return true;
      }

      // Join the decisions ledger (read-only, additive) so the operator can
      // see the judge's actual verdict/reasonCode for this proposal — a
      // judge-parse-failure/judge-network-failure is an infra failure, NOT a
      // considered judgment, and the ledger is the only place that
      // distinction lives (Proposal itself never carries judgeReasonCode).
      // Never invents a verdict: when the ledger read is degraded or no
      // decision row matches this id, sourceQuality says exactly that so the
      // UI's Epistemic primitive renders "unknown" instead of guessing.
      let decisionEvidence: {
        sourceQuality: { sourceState: 'healthy' | 'degraded' | 'missing'; complete: boolean; reason?: string };
        decisions: unknown[];
      };
      try {
        const { readDecisionsDetailed } = await import('../fleet/decisions-ledger.js');
        const read = readDecisionsDetailed({ proposalId: id, limit: 25 });
        decisionEvidence = {
          sourceQuality: {
            sourceState: read.sourceState,
            complete: read.complete,
            ...(read.stopReasons.length > 0 ? { reason: read.stopReasons.join(', ') } : {}),
          },
          decisions: read.decisions,
        };
      } catch {
        decisionEvidence = {
          sourceQuality: { sourceState: 'degraded', complete: false, reason: 'ledger read failed' },
          decisions: [],
        };
      }

      sendJson(res, 200, { ...proposal, decisionEvidence, approvalRequest: approvalRequestForProposal(proposal) });
      return true;
    }

    // ── POST /api/inbox/:id/approve|reject (M32) ─────────────────────────
    // The web approval surface. Gated IDENTICALLY to POST /api/run — the
    // routes do not exist (404) unless `ashlr serve --allow-dispatch`, and
    // every request needs the constant-time-compared x-ashlr-token + JSON
    // Content-Type. Approve mirrors the CLI flow (src/cli/inbox.ts):
    // setStatus('approved') → applyProposal(id, {confirmed:true}); apply
    // failure is reported in the ApplyResult (apply.ts owns failed-state).
    if (path.startsWith('/api/inbox/') && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      const sub = path.slice('/api/inbox/'.length); // "<id>/approve" | "<id>/reject"
      const parts = sub.split('/');
      const id = parts[0] ?? '';
      const action = parts[1] ?? '';
      if (!id || !['approve', 'reject', 'decision'].includes(action) || parts.length > 2) {
        sendJson(res, 404, { error: `not found: ${method} ${path}` });
        return true;
      }

      // Same token + Content-Type gate as handleDispatch.
      if (!passesMutationGate(req, res, ctx.token)) {
        return true;
      }

      // Approval cards persist consent only. They must never fall through to
      // the legacy approve-and-apply route below.
      if (action === 'decision') {
        let body: unknown;
        try {
          body = JSON.parse(await readBody(req, 4096));
        } catch {
          sendJson(res, 400, { error: 'expected a bounded JSON approval decision' });
          return true;
        }
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'revision' && key !== 'decision') ||
          !('revision' in body) || !isApprovalRequestRevision(body.revision) ||
          !('decision' in body) || (body.decision !== 'approve' && body.decision !== 'deny')) {
          sendJson(res, 400, { error: 'expected revision and decision (approve or deny)' });
          return true;
        }
        const result = decideApprovalRequest(id, body.revision, body.decision);
        const statusCode = result.ok ? 200 : result.code === 'not-found' ? 404 : result.code === 'conflict' ? 409 : 503;
        sendJson(res, statusCode, result.ok ? result : {
          ...result, error: result.code === 'conflict'
            ? 'This approval request changed or was already decided. Reload it before deciding.'
            : 'Approval decision unavailable.',
        });
        return true;
      }

      const proposal = loadProposal(id);
      if (!proposal) {
        sendJson(res, 404, { error: `proposal not found: ${id}` });
        return true;
      }
      if (proposal.status !== 'pending') {
        sendJson(res, 409, { error: `proposal is ${proposal.status}, not pending` });
        return true;
      }

      if (action === 'reject') {
        if (!setStatus(id, 'rejected')) {
          sendJson(res, 503, { error: 'proposal rejection unavailable; queued recovery could not be revoked' });
          return true;
        }
        sendJson(res, 200, { ok: true, id, status: 'rejected' });
        return true;
      }

      // approve → apply (the ONLY outward path; applyProposal owns its gates:
      // enrollment, kill switch, confirm — all still enforced inside).
      setStatus(id, 'approved');
      const { applyProposal } = await import('../inbox/apply.js');
      const result = await applyProposal(id, { confirmed: true });
      sendJson(res, result.ok ? 200 : 500, result);
      return true;
    }

    // ── GET /api/daemon ─────────────────────────────────────────────────────
    // M24: legacy read-only daemon state. Keep the established response shape;
    // first-party and autonomous consumers use /api/daemon-observation.
    if (path === '/api/daemon' && method === 'GET') {
      sendJson(res, 200, legacyDaemonProjection(await readFreshDaemonObservation(ctx.readProjections)));
      return true;
    }

    if (path === '/api/daemon-observation' && method === 'GET') {
      sendJson(res, 200, await readFreshDaemonObservation(ctx.readProjections));
      return true;
    }

    // ── GET /api/daemon/service ────────────────────────────────────────────
    // Read-only OS service health: installed/running/platform/path. This does
    // not start, stop, install, or mutate anything.
    if (path === '/api/daemon/service' && method === 'GET') {
      const service = serviceStatus(daemonServiceInstallOptions(cfg));
      sendJson(res, 200, service);
      return true;
    }

    // ── POST /api/daemon/service/repair ────────────────────────────────────
    // The web mutation token is not daemon install/repair authority. Keep the
    // legacy route fail-closed until a distinct signed, scoped repair contract
    // exists, while returning read-only state to help the operator diagnose it.
    if (path === '/api/daemon/service/repair' && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) {
        return true;
      }

      const fleet = await buildFleetStatus(cfg);
      const service = serviceStatus(daemonServiceInstallOptions(cfg));
      sendJson(res, 409, {
        ok: false,
        action: 'repair',
        error: 'daemon service repair requires distinct signed repair authority',
        service,
        activation: fleet.daemon.activation,
      });
      return true;
    }

    // ── POST /api/fleet/pause|resume ─────────────────────────────────────────
    // Local operator controls: hidden unless the server was explicitly started
    // with --allow-dispatch, then guarded by the same token + JSON gate as the
    // other mutation routes.
    if ((path === '/api/fleet/pause' || path === '/api/fleet/resume') && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) {
        return true;
      }

      const paused = path.endsWith('/pause');
      const mutation = setKill(paused, { actor: 'mason', via: paused ? 'web fleet pause' : 'web fleet resume' });
      // `undefined` preserves compatibility with older test doubles. Production
      // policy mutators always return a structured result.
      if (mutation !== undefined && (!mutation.ok || !mutation.quiesced)) {
        const unsafeStorage = /unsafe/i.test(mutation.reason);
        const retryable = !unsafeStorage && !mutation.quiesced && (mutation.ok ||
          /fence unavailable|has not quiesced|outward mutation.*active|\bbusy\b/i.test(mutation.reason));
        const fleet = await buildFleetStatus(cfg);
        // Prime the shared cache with this freshly-computed value so a
        // GET /api/fleet right after this mutation observes it immediately
        // instead of a pre-mutation cached value (see fleet-status-cache.ts).
        primeFleetStatusCache(cfg, fleet);
        sendJson(res, retryable ? 409 : 500, {
          ok: false,
          action: paused ? 'pause' : 'resume',
          error: unsafeStorage
            ? `unsafe policy storage: ${mutation.reason}`
            : retryable
              ? `policy mutation busy: ${mutation.reason}`
              : `policy storage degraded: ${mutation.reason}`,
          retryable,
          mutation,
          fleet,
        });
        return true;
      }
      const fleet = await buildFleetStatus(cfg);
      // See comment above — keep the shared cache in sync with the mutation.
      primeFleetStatusCache(cfg, fleet);
      const service = serviceStatus(daemonServiceInstallOptions(cfg));
      sendJson(res, 200, {
        ok: true,
        action: paused ? 'pause' : 'resume',
        ...(mutation ? { mutation } : {}),
        service,
        activation: fleet.daemon.activation,
        fleet,
      });
      return true;
    }

    // ── GET /api/fleet ───────────────────────────────────────────────────────
    // M49: fleet snapshot (daemon + per-backend dispatches/quota + queue +
    // proposals + merges + paused state). buildFleetStatus never throws; same
    // no-auth read class as /api/daemon and /api/pulse.
    if (path === '/api/fleet' && method === 'GET') {
      // M516: serve the cached FleetStatus VERBATIM. Freshness is deliberately
      // NOT spread in here: test/build-identity.test.ts pins that this route
      // performs no API-side recomposition, because a caller verifying
      // buildIdentity must be able to trust that what it received is exactly
      // what buildFleetStatus produced. Freshness is still reported on the
      // snapshot and control payloads, where their builders attach it.
      const cached = ctx.readProjections
        ? await ctx.readProjections.read('fleet')
        : await getCachedFleetStatus(cfg);
      sendJson(res, 200, cached.status);
      return true;
    }

    if (path === '/api/fleet/release-chain' && method === 'GET') {
      const { releaseChainResponse } = await import('./release-chain-api.js');
      const { getLocalReleaseStatus } = await import('../fleet/release-chain-status.js');
      sendJson(res, 200, { ...releaseChainResponse(), release: await getLocalReleaseStatus() });
      return true;
    }

    if (path === '/api/fleet/releases' && method === 'GET') {
      // Legacy PR cadence plus the commit status shared with `phm release status --json`.
      const { getReleases } = await import('../release/status.js');
      const { readReleaseRepos } = await import('../release/release-repos.js');
      sendJson(res, 200, { ...getReleases(), releaseRepos: await readReleaseRepos() });
      return true;
    }

    if (path === '/api/fleet/empty-jobs' && method === 'GET') {
      const { readEmptyJobs } = await import('../fleet/empty-jobs.js');
      const report = await readEmptyJobs();
      sendJson(res, report ? 200 : 503, report ?? { error: 'Jobs ledger is unreadable.' });
      return true;
    }

    if (path === '/api/fleet/outcomes' && method === 'GET') {
      // What each finished job produced (fleet.job-outcomes.v1), the report `phm fleet outcomes --lane <lane> --json` prints.
      const hoursText = getQueryParam(req.url ?? '', 'hours') ?? '';
      const hours = hoursText ? Number(hoursText) : 24;
      if (!/^\d*\.?\d*$/.test(hoursText) || !Number.isFinite(hours) || hours <= 0 || hours > 2160) { sendJson(res, 400, { error: 'Use hours from 1 to 2160.' }); return true; }
      const lane = getQueryParam(req.url ?? '', 'lane');
      const { readJobOutcomes } = await import('../fleet/job-outcomes.js');
      sendJson(res, 200, await readJobOutcomes({ hours, ...(lane && lane !== 'all' ? { lane } : {}) }));
      return true;
    }

    if (path === '/api/fleet/worklog' && method === 'GET') {
      // The numbers per hour and per day (fleet.worklog.v1), the report `phm fleet worklog --json` prints.
      const { readFleetWorklog, worklogOptions } = await import('../fleet/worklog-numbers.js');
      const options = worklogOptions(getQueryParam(req.url ?? '', 'hours') || undefined, getQueryParam(req.url ?? '', 'by') || undefined);
      if (!options) { sendJson(res, 400, { error: 'Use hours from 1 to 168 and by=hour or by=day.' }); return true; }
      sendJson(res, 200, sanitizePublicJson(await readFleetWorklog(options)));
      return true;
    }

    if (path === '/api/fleet/empties' && method === 'GET') {
      // Why each empty run ended empty (fleet.empties.why.v1), the `why` block of `phm fleet empties --json`.
      const { readEmptiesWhy } = await import('../fleet/empties-why.js');
      const raw = getQueryParam(req.url ?? '', 'hours') ?? '24';
      const hours = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
      if (!(hours > 0 && hours <= 2160)) { sendJson(res, 400, { error: 'Use a number of hours up to 2160, for example 24.' }); return true; }
      const report = await readEmptiesWhy({ hours });
      sendJson(res, report.known ? 200 : 503, report);
      return true;
    }

    if (path === '/api/fleet/stranded' && method === 'GET') {
      // Finished work that never became a PR (fleet.stranded.work.v1), the report inside `phm fleet stranded --json`.
      const { readStrandedWork, STRANDED_MAX_DAYS } = await import('../fleet/stranded-work.js');
      const raw = getQueryParam(req.url ?? '', 'days') ?? '3';
      const days = /^\d{1,2}$/.test(raw) ? Number(raw) : NaN;
      const verify = getQueryParam(req.url ?? '', 'verify');
      if (!(days >= 1 && days <= STRANDED_MAX_DAYS) || !['1', '0', undefined].includes(verify)) {
        sendJson(res, 400, { error: `Use days from 1 to ${STRANDED_MAX_DAYS} and verify=1 to compare with the local main branch.` }); return true;
      }
      const report = await readStrandedWork({ days, verify: verify === '1' });
      sendJson(res, report.known ? 200 : 503, report);
      return true;
    }

    if (path === '/api/log' && method === 'GET') {
      // One row per job (joblog.v1), the report `phm log --json` prints.
      const { readJobLog } = await import('../fleet/job-log.js');
      const { worklogHours } = await import('../fleet/worklog.js');
      const param = (name: string) => getQueryParam(req.url ?? '', name) || undefined;
      let hours: number;
      try { hours = worklogHours(param('since') ?? param('hours')); }
      catch { sendJson(res, 400, { error: 'Use a positive number of hours, for example 6h.' }); return true; }
      try { sendJson(res, 200, await readJobLog(hours, { repo: param('repo'), lane: param('lane') })); }
      catch { sendJson(res, 503, { error: 'Jobs ledger is unreadable.' }); }
      return true;
    }

    if (path === '/api/worklog' && method === 'GET') {
      const { readWorklog, filterWorklog, worklogHours, WORKLOG_KINDS } = await import('../fleet/worklog.js');
      const param = (name: string) => getQueryParam(req.url ?? '', name);
      const kind = param('kind');
      let hours: number;
      try { hours = worklogHours(param('hours') ?? param('since')); }
      catch { sendJson(res, 400, { error: 'Use a positive number of hours, for example 6.' }); return true; }
      if (kind && !(WORKLOG_KINDS as readonly string[]).includes(kind)) { sendJson(res, 400, { error: `Use one kind: ${WORKLOG_KINDS.join(', ')}.` }); return true; }
      try {
        const report = await readWorklog(hours);
        report.rows = filterWorklog(report.rows, param('repo'), param('lane'), kind);
        report.entries = filterWorklog(report.entries, param('repo'), param('lane'));
        sendJson(res, 200, report);
      }
      catch { sendJson(res, 503, { error: 'Jobs ledger is unreadable.' }); }
      return true;
    }

    if (path === '/api/fleet/machine' && method === 'GET') {
      const { readFleetMachine } = await import('../fleet/machine.js');
      sendJson(res, 200, await readFleetMachine());
      return true;
    }

    if (path === '/api/fleet/machines' && method === 'GET') {
      const { readFleetMachines } = await import('./fleet-machines-route.js');
      sendJson(res, 200, readFleetMachines());
      return true;
    }

    // ── GET /api/fleet/board ─────────────────────────────────────────────
    // RQ-SWE3-BOARDUI-1: the Leader-as-CEO board the last Leader tick
    // recorded at <runs>/coordination/leader-board.json — lanes, READY depth
    // by tier, merges in the last hour, the conflicting-PR trend and what is
    // blocked on Mason, in the same {schema, status, ageSeconds, board}
    // envelope `phm fleet board --json` prints. READ-ONLY bounded fs read;
    // a missing/corrupt recording reports 'missing'/'unavailable' with a
    // null board, never a synthesized one. Same no-auth read class as
    // /api/fleet/lanes.
    if (path === '/api/fleet/board' && method === 'GET') {
      const { defaultFleetBoardRunsDir, fleetBoardResponse, readFleetBoard } = await import('../fleet/leader-journal.js');
      const read = await readFleetBoard({ runsDir: defaultFleetBoardRunsDir() })
        .catch((): { status: 'unavailable'; board: null } => ({ status: 'unavailable', board: null }));
      sendJson(res, 200, fleetBoardResponse(read, Date.now()));
      return true;
    }

    // ── GET /api/fleet/lanes ─────────────────────────────────────────────
    // RQ-PHANTOM-ENG-CONSOLE: per-lane engineering console projection —
    // credit left, queue depth, live jobs and merges/hour per router lane,
    // from the host queue dir (ready.tsv/queue.v1.json/jobs.jsonl) and the
    // local usage readers. READ-ONLY bounded fs reads; never throws on
    // absent/degraded inputs; same no-auth read class as /api/fleet.
    if (path === '/api/fleet/lanes' && method === 'GET') {
      const [{ getFleetLaneSnapshot }, { fleetLaneEmptyNotes }] = await Promise.all([
        import('../fleet/lane-console.js'), import('../fleet/lane-empty-notes.js')]);
      sendJson(res, 200, await getFleetLaneSnapshot({ emptyNotes: fleetLaneEmptyNotes }));
      return true;
    }

    // ── GET /api/fleet/local-capacity ────────────────────────────────────
    // How many local-model workers fit in free memory (local.capacity.v1), the same answer as
    // `phm local capacity`. Read-only (vm_stat and the process table); unknown is workers: null.
    if (path === '/api/fleet/local-capacity' && method === 'GET') {
      const { readLocalCapacity } = await import('../fleet/local-capacity.js');
      sendJson(res, 200, await readLocalCapacity());
      return true;
    }

    // ── GET /api/fleet/lane-yield[?hours=24] ─────────────────────────────
    // Merged PRs per launch for every lane (fleet.lane-yield.v1), the same report as
    // `phm fleet yield --by lane`. Read-only; an unreadable ledger is known: false.
    if (path === '/api/fleet/lane-yield' && method === 'GET') {
      const [{ readLaneYield }, { runsRoot }, { join }] = await Promise.all([import('../fleet/lane-yield-board.js'), import('../metrics/loop-collect.js'), import('node:path')]);
      const raw = Number(new URL(req.url ?? '', 'http://localhost').searchParams.get('hours') ?? 24);
      const hours = Number.isFinite(raw) && raw > 0 && raw <= 168 ? raw : 24;
      sendJson(res, 200, await readLaneYield(join(runsRoot(), 'metrics', 'jobs.jsonl'), hours, Date.now()));
      return true;
    }

    // ── GET /api/fleet/activity ─────────────────────────────────────────
    // RQ-SWE3-OBSERVABILITY-2: per-job launch->finish->publish lifecycle and
    // timing folded from the host metrics ledger (metrics/jobs.jsonl) — the
    // structured feed the UI renders live agent activity from instead of
    // scraping worker logs. READ-ONLY bounded tail read; never throws on
    // absent/degraded inputs; same no-auth read class as /api/fleet/lanes.
    if (path === '/api/fleet/activity' && method === 'GET') {
      const { readAgentActivity } = await import('../fleet/agent-activity.js');
      const rawHours = Number(getQueryParam(req.url ?? '', 'hours'));
      const rawLimit = Number(getQueryParam(req.url ?? '', 'limit'));
      sendJson(res, 200, await readAgentActivity({
        windowMs: Number.isFinite(rawHours) && rawHours > 0 ? Math.min(rawHours, 168) * 3_600_000 : undefined,
        limit: Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : undefined,
      }));
      return true;
    }

    // ── GET /api/fleet/verified-completion ──────────────────────────────
    // Verified-completion-rate metric: completed tasks passing an
    // independent outcome check (reconciled PR state) vs eligible claims,
    // plus coordination failures (duplicates, false completions,
    // unauthorized actions). Same bounded jobs.jsonl tail read as
    // /api/fleet/activity; read-only, never throws on absent/degraded input.
    if (path === '/api/fleet/verified-completion' && method === 'GET') {
      const { readVerifiedCompletion } = await import('../fleet/agent-activity.js');
      const rawHours = Number(getQueryParam(req.url ?? '', 'hours'));
      sendJson(res, 200, await readVerifiedCompletion({
        verifiedWindowMs: Number.isFinite(rawHours) && rawHours > 0 ? Math.min(rawHours, 168) * 3_600_000 : undefined,
      }));
      return true;
    }

    // ── GET /api/fleet/message-graph ─────────────────────────────────────
    // Recent agent messages as edges grouped by organization
    // (fleet.message-graph.v1), the read behind `phm fleet message-graph
    // --json` and the Fleet map's Messages list. READ-ONLY bus read; names,
    // counts and times only, never message text. Same no-auth read class as
    // /api/fleet/lanes; an unreadable bus is 503 with the typed unknown graph.
    if (path === '/api/fleet/message-graph' && method === 'GET') {
      const { messageGraphResponse } = await import('../fleet/message-graph.js');
      let response: ReturnType<typeof messageGraphResponse>;
      try { response = messageGraphResponse(req.url ?? path); }
      catch { response = { status: 503, body: { error: 'Message graph unavailable.' } }; }
      sendJson(res, response.status, response.body);
      return true;
    }

    // ── GET /api/fleet/map/messages ──────────────────────────────────────
    // The last agent-to-agent messages (fleet.map-messages.v1) for the live
    // edges on the fleet map and the phone list; the read behind `phm fleet
    // map messages --json`. READ-ONLY bus read; short scrubbed summaries, never
    // bodies. Same no-auth read class as /api/fleet/message-graph.
    if (path === '/api/fleet/map/messages' && method === 'GET') {
      const { mapMessagesResponse } = await import('../fleet/map-messages.js');
      let response: ReturnType<typeof mapMessagesResponse>;
      try { response = mapMessagesResponse(req.url ?? path); }
      catch { response = { status: 503, body: { error: 'Map messages unavailable.' } }; }
      sendJson(res, response.status, response.body);
      return true;
    }

    // ── GET /api/fleet/sessions ──────────────────────────────────────────
    // Unified agent-session list (fleet.sessions.v1): queued/parked/
    // launching/running/publishing/exited/stale sessions plus a bounded
    // finished tail, assembled read-only from the dispatchd runs dir
    // (queue/ready.tsv, queue/run/*.line markers, metrics/jobs.jsonl tail,
    // sanitized ps join). VALUE-BLIND: prompt paths, env, secrets and raw
    // command lines never leave the projection. Same no-auth read class as
    // /api/fleet/lanes; never throws on absent/degraded inputs.
    if (path === '/api/fleet/sessions' && method === 'GET') {
      const { getFleetSessions } = await import('../fleet/runs-sessions.js');
      sendJson(res, 200, await getFleetSessions());
      return true;
    }

    // RQ-PHX-SLACKBRIDGEDESK671: offline Slack bridge state; same read class as /api/fleet/job.
    if (path === '/api/fleet/slack-bridge' && method === 'GET') {
      (await import('./slack-bridge-read-api.js')).handleSlackBridgeRead(res);
      return true;
    }

    // ── GET /api/fleet/job ───────────────────────────────────────────────
    // RQ-PHX-JOBDETAIL: single-job detail from the dispatchd runs dir —
    // state, lane/model provenance, publish outcome and a scrubbed bounded
    // log tail. READ-ONLY; never throws on absent/degraded inputs; same
    // no-auth read class as /api/fleet/lanes.
    if (path === '/api/fleet/job' && method === 'GET') {
      const { getFleetJobDetail, isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const id = getQueryParam(req.url ?? '', 'id');
      if (!id || !isFleetJobId(id)) {
        sendJson(res, 400, { error: 'valid job id required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobDetail(id));
      return true;
    }

    // Read-only, on-demand worker brief and published notes.
    if (path === '/api/fleet/job/text' && method === 'GET') {
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const { getFleetJobText } = await import('../fleet/runs-job-texts.js');
      const id = getQueryParam(req.url ?? '', 'id');
      const kind = getQueryParam(req.url ?? '', 'kind');
      if (!id || !isFleetJobId(id) || (kind !== 'notes' && kind !== 'prompt')) {
        sendJson(res, 400, { error: 'valid job id and kind (notes or prompt) required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobText(id, kind));
      return true;
    }

    if (path === '/api/fleet/job/changes' && method === 'GET') {
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const { getFleetJobChanges } = await import('../fleet/runs-job-changes.js');
      const id = getQueryParam(req.url ?? '', 'id');
      if (!id || !isFleetJobId(id)) {
        sendJson(res, 400, { error: 'valid job id required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobChanges(id));
      return true;
    }

    // ── GET /api/fleet/job/activity ──────────────────────────────────────
    // RQ-RADAR-DESKTOP-ACTIVITY: one merged, searchable activity stream per
    // job — ledger events, commands seen in the worker log, changed files and
    // the worker's reports. READ-ONLY; same no-auth read class as the rest
    // of /api/fleet/job*.
    if (path === '/api/fleet/job/activity' && method === 'GET') {
      const { getFleetJobActivity } = await import('../fleet/runs-job-activity.js');
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const id = getQueryParam(req.url ?? '', 'id');
      if (!id || !isFleetJobId(id)) {
        sendJson(res, 400, { error: 'valid job id required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobActivity(id));
      return true;
    }

    // fleet.job.tail.v1 — the `phm job tail` snapshot (status words, header,
    // ledger events, redacted last N log lines). Same read class as above.
    if (path === '/api/fleet/job/tail' && method === 'GET') {
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const { getFleetJobTail } = await import('../fleet/runs-job-tail.js');
      const id = getQueryParam(req.url ?? '', 'id');
      const lines = Number(getQueryParam(req.url ?? '', 'lines') ?? 40);
      if (!id || !isFleetJobId(id) || !Number.isInteger(lines) || lines < 1 || lines > 200) {
        sendJson(res, 400, { error: 'valid job id and lines (1..200) required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobTail(id, { lines }));
      return true;
    }

    // fleet.job.window.v1 — one job as one window (`phm job show`): plain
    // state line and reason, facts with null for unknown, redacted log lines
    // and a tail cursor. `after=<cursor>` returns only lines written since.
    if (path === '/api/fleet/job/window' && method === 'GET') {
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const { getFleetJobWindow } = await import('../fleet/runs-job-window.js');
      const id = getQueryParam(req.url ?? '', 'id');
      const lines = Number(getQueryParam(req.url ?? '', 'lines') ?? 40);
      const rawAfter = getQueryParam(req.url ?? '', 'after');
      const after = rawAfter === undefined ? null : /^\d{1,15}$/.test(rawAfter) ? Number(rawAfter) : NaN;
      if (!id || !isFleetJobId(id) || !Number.isInteger(lines) || lines < 1 || lines > 200 || Number.isNaN(after)) {
        sendJson(res, 400, { error: 'valid job id, lines (1..200) and after (a cursor) required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobWindow(id, { lines, after }));
      return true;
    }

    if (path === '/api/fleet/job/cost' && method === 'GET') {
      const { isFleetJobId } = await import('../fleet/runs-job-detail.js');
      const { getFleetJobCost } = await import('../fleet/runs-job-cost.js');
      const id = getQueryParam(req.url ?? '', 'id');
      if (!id || !isFleetJobId(id)) {
        sendJson(res, 400, { error: 'valid job id required' });
        return true;
      }
      sendJson(res, 200, await getFleetJobCost(id));
      return true;
    }

    // ── GET /api/estimate ───────────────────────────────────────────────────
    // M32: read-only pre-flight cost estimate (pure local computation over
    // persisted history — no token needed; same class as /api/pulse).
    if (path === '/api/estimate' && method === 'GET') {
      const kind = getQueryParam(req.url ?? '', 'kind') ?? 'run';
      const goal = getQueryParam(req.url ?? '', 'goal') ?? '';
      const rawMax = getQueryParam(req.url ?? '', 'maxTokens');
      const maxTokens = rawMax !== undefined && /^\d+$/.test(rawMax) ? Number(rawMax) : undefined;
      if (!goal.trim()) {
        sendJson(res, 400, { error: 'goal query parameter required' });
        return true;
      }
      const { estimateRun, estimateSwarm } = await import('../observability/estimate.js');
      const est = kind === 'swarm'
        ? await estimateSwarm(goal, { maxTokens }, cfg)
        : await estimateRun(goal, { maxTokens }, cfg);
      sendJson(res, 200, est);
      return true;
    }

    // ── GET /api/orient ─────────────────────────────────────────────────────
    // M31: read-only composite session-start context (genome + health +
    // backlog + inbox + attention). Same no-auth read class as /api/snapshot.
    if (path === '/api/orient' && method === 'GET') {
      const { buildOrientation } = await import('../orient.js');
      const repo = getQueryParam(req.url ?? '', 'repo');
      const result = await buildOrientation(cfg, repo);
      sendJson(res, 200, result);
      return true;
    }

    if (path === '/api/onboard/ecosystem' && method === 'GET') {
      const { detectEcosystem } = await import('../onboard/ecosystem.js');
      sendJson(res, 200, await detectEcosystem());
      return true;
    }
    if (path === '/api/onboard/ecosystem/grant' && method === 'POST') {
      if (!ctx.allowDispatch) { sendJson(res, 404, { error: 'not found' }); return true; }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      const { grantEcosystem, EcosystemGrantError } = await import('../onboard/ecosystem-grant.js');
      try {
        const receipt = await grantEcosystem(JSON.parse(await readBody(req)));
        sendJson(res, 200, receipt);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof EcosystemGrantError ? error.message : 'Onboarding grant unavailable. Check local file permissions and retry.' });
      }
      return true;
    }

    // ── GET /api/onboard/status ── RQ-ONB-2 DETECT + RQ-ONB-7: per-catalog rows,
    // this computer's scheduled agents, and the resource-balancer summary.
    // `which` resolves binaries; the CLI's OWN status command supplies login
    // verdicts (never token files or ~/.codex contents); usage reports only
    // real-source readings. Read-only like /api/orient; probes are bounded.
    if (path === '/api/onboard/status' && method === 'GET') {
      const { buildOnboardStatusReport } = await import('../onboard.js');
      try {
        sendJson(res, 200, await buildOnboardStatusReport(loadConfigReadOnlyStrict(), ctx.allowDispatch));
      } catch {
        sendJson(res, 500, { error: 'Could not read Connect settings' });
      }
      return true;
    }

    // POST /api/onboard/{plan-tier,local-models} saves Connect settings.
    // Same posture as every mutation route: 404 w/o dispatch, token + JSON required.
    if ((path === '/api/onboard/plan-tier' || path === '/api/onboard/local-models') && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return true;
      }
      const { persistOnboardLocalModels, persistOnboardPlanTier } = await import('../onboard.js');
      const result = path === '/api/onboard/local-models' ? persistOnboardLocalModels(body) : persistOnboardPlanTier(body);
      if (!result.ok) {
        sendJson(res, 400, { error: result.error });
        return true;
      }
      sendJson(res, 200, result);
      return true;
    }

    // ── GET /api/health ─────────────────────────────────────────────────────
    // M31: read-only — the latest PERSISTED health report (never re-scans).
    if (path === '/api/health' && method === 'GET') {
      const { loadPreviousReport } = await import('../quality/store.js');
      const report = loadPreviousReport();
      sendJson(res, 200, report ?? null);
      return true;
    }

    if (path === '/api/ideas' && method === 'GET') {
      const { readIdeas } = await import('../fleet/ideas.js');
      sendJson(res, 200, await readIdeas());
      return true;
    }

    // ── GET /api/backlog ────────────────────────────────────────────────────
    // M31: read-only — the persisted backlog (never triggers a scan).
    // RQ-PHX-IDEANOTNOW94: items carry their latest idea verdict, when one is
    // on file, so the Ideas view can hide "never" and recent "not now" rows
    // (and label the ones that came back). Additive field, same read class.
    if (path === '/api/backlog' && method === 'GET') {
      const { loadBacklog } = await import('../portfolio/backlog.js');
      const backlog = loadBacklog();
      if (backlog && backlog.items.length > 0) {
        const { readIdeaVerdicts } = await import('../ideas/idea-verdicts.js');
        const verdicts = readIdeaVerdicts();
        if (verdicts.size > 0) {
          backlog.items = backlog.items.map((item) => {
            const entry = verdicts.get(item.id);
            return entry ? { ...item, verdict: { verdict: entry.verdict, reason: entry.reason, at: entry.at } } : item;
          });
        }
      }
      sendJson(res, 200, backlog ?? null);
      return true;
    }

    // ── POST /api/ideas/verdict ─────────────────────────────────────────────
    // RQ-PHX-IDEANOTNOW94: record Mason's "not now" / "never" on one backlog
    // idea. Same posture as every mutation route: 404 w/o dispatch, token +
    // JSON required; the append-only store never deletes lines.
    if (path === '/api/ideas/verdict' && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return true;
      }
      const { parseIdeaVerdict, recordIdeaVerdict } = await import('../ideas/idea-verdicts.js');
      const parsed = parseIdeaVerdict(body);
      if (!parsed.ok) {
        sendJson(res, 400, { error: parsed.error });
        return true;
      }
      const entry = recordIdeaVerdict(parsed);
      if (!entry) {
        sendJson(res, 500, { error: 'could not record the verdict' });
        return true;
      }
      sendJson(res, 200, { ok: true, entry });
      return true;
    }

    // ── POST /api/ideas/draft (Ideas pane → one drop-job draft) ─────────────
    // Gated inside the handler: --allow-dispatch + token + JSON Content-Type.
    if (isIdeasDraftPath(path)) {
      return handleIdeasDraftApi(ctx, req, res, method);
    }

    // ── GET /api/impact ─────────────────────────────────────────────────────
    // M31: read-only knowledge-graph impact for ?target=<file|symbol>.
    if (path === '/api/impact' && method === 'GET') {
      const target = getQueryParam(req.url ?? '', 'target');
      if (!target || !target.trim()) {
        sendJson(res, 400, { error: 'target query parameter required' });
        return true;
      }
      const { impact } = await import('../knowledge/graph.js');
      sendJson(res, 200, impact(target));
      return true;
    }

    // ── GET /api/events (SSE) ────────────────────────────────────────────────
    if (path === '/api/events' && method === 'GET') {
      if (!ctx.readSession || ctx.readSession.expiresAt <= Date.now()) {
        sendJson(res, 401, { code: 'SESSION_REQUIRED', error: 'valid read session required' });
        return true;
      }
      handleSseEvents(req, res, cfg, ctx.allowDispatch, ctx.readSession, ctx.readProjections);
      return true;
    }

    // ── POST /api/run ────────────────────────────────────────────────────────
    if (path === '/api/run' && method === 'POST') {
      if (!ctx.allowDispatch) {
        // Route does not exist when dispatch is disabled.
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      await handleDispatch(req, res, cfg, ctx);
      return true;
    }

    // ── GET /api/control ────────────────────────────────────────────────────
    // RQ-DESK-APPROVALS-1: the human "needs you" projection (same JSON as
    // `phm approvals --json`). Read class, behind the read-session gate.
    if (path === '/api/approvals' && method === 'GET') {
      const team = getQueryParam(req.url ?? '/', 'team');
      sendJson(res, 200, await buildApprovalsProjection(team || undefined));
      return true;
    }

    // RQ-NEEDSYOUN19NQ8: what truly waits on Mason (same JSON as
    // `phm needs-you --json`) plus the auto-resolve audit records. GET is read
    // class; POST /api/needs-you/resolve {dryRun?} resolves auto items only and
    // is gated like every dispatch mutation.
    if (path === '/api/needs-you' && method === 'GET') {
      const { listNeedsYou, readNeedsYouAudit } = await import('../needs-you/index.js');
      sendJson(res, 200, { ...listNeedsYou(), audit: readNeedsYouAudit().slice(-50) });
      return true;
    }
    if (path === '/api/needs-you/resolve' && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let b: unknown = null;
      try { b = JSON.parse(await readBody(req, 256)); } catch { /* refused below */ }
      const body = b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : null;
      if (!body || Object.keys(body).some((k) => k !== 'dryRun') || (body['dryRun'] !== undefined && typeof body['dryRun'] !== 'boolean')) {
        sendJson(res, 400, { error: 'expected {dryRun?: boolean}' });
        return true;
      }
      const { resolveAutoNeedsYou } = await import('../needs-you/index.js');
      sendJson(res, 200, resolveAutoNeedsYou({ dryRun: body['dryRun'] === true }));
      return true;
    }

    // RQ-CHANNELSN18BQ8: the messaging-channel overview (same JSON as
    // `phm channels --json`, schema phantom.channels.v1). Read class, behind
    // the read-session gate; addresses arrive masked and no secret is read.
    if (path === '/api/channels' && method === 'GET') {
      const { readChannelsOverview } = await import('../fleet/channels-overview.js');
      sendJson(res, 200, await readChannelsOverview());
      return true;
    }

    // RQ-NOTIFYROUTEN18JQ8: the owner's update rules (same JSON as
    // `phm notify rules --json`, schema phantom.notify.rules.v1). GET is read
    // class; POST {type, channel} changes one rule and is gated like every
    // dispatch mutation.
    if (path === '/api/notify/rules' && (method === 'GET' || method === 'POST')) {
      const rules = await import('../comms/notify-rules.js');
      if (method === 'GET') {
        sendJson(res, 200, rules.readNotifyRules());
        return true;
      }
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let b: Record<string, unknown> | null = null;
      try { b = JSON.parse(await readBody(req, 1024)) as Record<string, unknown> | null; } catch { /* refused below */ }
      if (!b || typeof b !== 'object' || Object.keys(b).some((k) => k !== 'type' && k !== 'channel')
        || !rules.isNotifyRuleType(b['type']) || !rules.isNotifyChannel(b['channel'])) {
        sendJson(res, 400, { error: 'expected {type, channel}: an update type and one of imessage, email, desktop' });
        return true;
      }
      sendJson(res, 200, rules.setNotifyRule(b['type'], b['channel']));
      return true;
    }

    // POST /api/approvals/team/:id/decision {decision, team?, assertion?}.
    // Gated like every dispatch mutation (404 without --allow-dispatch, token
    // + JSON). The actor is the authenticated principal, never a body field
    // and never the server process. A bare token is an agent. A human
    // decision needs a custody presence assertion over this id and decision.
    if (path.startsWith('/api/approvals/team/') && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }
      const parts = path.slice('/api/approvals/team/'.length).split('/');
      const id = decodeURIComponent(parts[0] ?? '');
      if (!id || parts[1] !== 'decision' || parts.length !== 2) {
        sendJson(res, 404, { error: `not found: ${method} ${path}` });
        return true;
      }
      if (!passesMutationGate(req, res, ctx.token)) return true;
      let body: unknown;
      try {
        body = JSON.parse(await readBody(req, 4096));
      } catch {
        sendJson(res, 400, { error: 'expected a bounded JSON decision' });
        return true;
      }
      const b = body as Record<string, unknown> | null;
      const decision = b?.['decision'];
      if (!b || typeof b !== 'object' || Array.isArray(b)
        || Object.keys(b).some((k) => k !== 'decision' && k !== 'team' && k !== 'assertion')
        || (decision !== 'approve' && decision !== 'deny')
        || (b['team'] !== undefined && typeof b['team'] !== 'string')
        || (b['assertion'] !== undefined && typeof b['assertion'] !== 'string')) {
        sendJson(res, 400, { error: 'expected decision (approve or deny), optional team, and optional assertion' });
        return true;
      }
      try {
        const team = (b['team'] as string | undefined) || DEFAULT_TEAM;
        const assertion = b['assertion'];
        if (typeof assertion === 'string') {
          const ok = await verifyPresenceSignature(approvalPresenceBytes(id, decision), assertion);
          if (!ok) {
            sendJson(res, 403, { error: 'human-presence-required', code: 'human-presence-required' });
            return true;
          }
          sendJson(res, 200, decideTeamApproval(team, id, decision, humanActorForPresence(ctx.token), { presenceProven: true }));
        } else {
          sendJson(res, 200, decideTeamApproval(team, id, decision, agentActorForToken(ctx.token)));
        }
      } catch (e) {
        if (e instanceof HumanPresenceRequired) {
          sendJson(res, 403, { error: e.message, code: e.code });
        } else {
          // Non-owner/admin, stale or already-decided: refusals, none applied.
          sendJson(res, 403, { error: e instanceof Error ? e.message : 'approval refused' });
        }
      }
      return true;
    }

    // M61: unified Mission Control snapshot. No auth — same read class as
    // /api/fleet and /api/daemon. Never throws; each section degrades independently.
    if (path === '/api/control' && method === 'GET') {
      const snapshot = ctx.readProjections
        ? await ctx.readProjections.read('control')
        : await buildControlSnapshot(cfg);
      sendJson(res, 200, snapshot);
      return true;
    }

    // ── GET /api/fleet/leader-bets ───────────────────────────────────────────
    // fleet.leader-bets.v1: the same read as `phm bets`; feeds the Feed's "Leader bets" card.
    if (path === '/api/fleet/leader-bets' && method === 'GET') {
      const { LEADER_BETS_MAX_HOURS, readLeaderBets } = await import('../fleet/leader-batches.js');
      const raw = new URL(req.url ?? '', 'http://localhost').searchParams.get('hours');
      const hours = raw === null ? undefined : /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (hours !== undefined && !(hours >= 1 && hours <= LEADER_BETS_MAX_HOURS)) sendJson(res, 400, { error: 'Use hours 1 to 8760.' });
      else sendJson(res, 200, await readLeaderBets({ hours }));
      return true;
    }

    if (path === '/api/feed' && method === 'GET') {
      const { FEED_QUERY_ERROR, parseFeedQuery, readFeedShared } = await import('../feed.js');
      const params = new URL(req.url ?? '', 'http://localhost').searchParams;
      const query = parseFeedQuery({ limit: params.get('limit') ?? undefined, since: params.get('since') ?? undefined, kind: params.get('kind') ?? undefined });
      if (!query) sendJson(res, 400, { error: FEED_QUERY_ERROR });
      else sendJson(res, 200, await readFeedShared(query));
      return true;
    }

    // ── GET /api/nodes ───────────────────────────────────────────────────────
    // phantom.nodes.v1: nodes, caps, heartbeat age, live jobs, leader. Read-only
    // and secret-free by construction (src/core/nodes/view.ts); same read class
    // as /api/control.
    if (path === '/api/nodes' && method === 'GET') {
      sendJson(res, 200, buildNodesSnapshot({ profiles: ctx.nodeProfiles ?? [] }));
      return true;
    }

    // ── GET /api/fleet-activity ──────────────────────────────────────────────
    // M90: Fleet Activity panel — per-repo digest, recent merges, engine
    // readiness (throttled 10s), subscription burn-down, cooldown count, recent
    // ticks. No auth — same read class as /api/control.
    if (path === '/api/fleet-activity' && method === 'GET') {
      const activity = ctx.readProjections
        ? await ctx.readProjections.read('fleet-activity')
        : await buildFleetActivity(cfg);
      sendJson(res, 200, activity);
      return true;
    }

    // ── GET /api/models ──────────────────────────────────────────────────────
    // M61: live local-model provider probe (Ollama/LM Studio). Returns the
    // `models` section of the control snapshot only.
    if (path === '/api/models' && method === 'GET') {
      const snapshot = ctx.readProjections
        ? await ctx.readProjections.read('control')
        : await buildControlSnapshot(cfg);
      sendJson(res, 200, snapshot.models);
      return true;
    }

    // ── GET /api/logs ────────────────────────────────────────────────────────
    // M61: most-recent-first daemon tick/merge log. ?tail=N (default 50, cap 200).
    if (path === '/api/logs' && method === 'GET') {
      const rawTail = getQueryParam(req.url ?? '', 'tail');
      const tail = rawTail !== undefined && /^\d+$/.test(rawTail)
        ? Math.min(Number(rawTail), 200)
        : 50;
      const snapshot = ctx.readProjections
        ? await ctx.readProjections.read('control')
        : await buildControlSnapshot(cfg);
      sendJson(res, 200, (snapshot.logs ?? []).slice(0, tail));
      return true;
    }

    // Additive provenance-bearing log contract. The legacy /api/logs route
    // remains an array for existing clients.
    if (path === '/api/logs-observation' && method === 'GET') {
      const rawTail = getQueryParam(req.url ?? '', 'tail');
      const tail = rawTail !== undefined && /^\d+$/.test(rawTail)
        ? Math.min(Number(rawTail), 200)
        : 50;
      const snapshot = ctx.readProjections
        ? await ctx.readProjections.read('control')
        : await buildControlSnapshot(cfg);
      sendJson(res, 200, {
        entries: snapshot.logsSourceQuality.sourceState === 'healthy' &&
          snapshot.logsSourceQuality.complete
          ? snapshot.logs.slice(0, tail)
          : null,
        sourceQuality: snapshot.logsSourceQuality,
      });
      return true;
    }

    // ── POST /api/open ────────────────────────────────────────────────────────
    // M100: open a repo or file on the local desktop (editor / Finder).
    //
    // Security model:
    //  - Route does not exist (404) unless allowDispatch is true.
    //  - Requires x-ashlr-token + Content-Type: application/json (same gate as
    //    approve/reject inbox routes).
    //  - Body: { repo: string, file?: string, action: 'editor' | 'finder' }
    //  - `repo` MUST exactly match one of listEnrolled() (absolute, resolved).
    //    Unknown or non-enrolled paths → 403 (not arbitrary open).
    //  - If `file` is provided, resolve(repo, file) must be WITHIN the repo
    //    (path-traversal check). Opens the file; otherwise opens the repo dir.
    //  - Only 'editor' and 'finder' actions are accepted — no shell exec.
    //  - Never opens paths from untrusted input outside enrolled repos.
    if (path === '/api/open' && method === 'POST') {
      if (!ctx.allowDispatch) {
        sendJson(res, 404, { error: 'not found' });
        return true;
      }

      if (!passesMutationGate(req, res, ctx.token)) {
        return true;
      }

      let body: unknown;
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: 'invalid JSON body' });
        return true;
      }

      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        sendJson(res, 400, { error: 'body must be a JSON object' });
        return true;
      }

      const obj = body as Record<string, unknown>;
      const rawRepo = typeof obj['repo'] === 'string' ? obj['repo'].trim() : '';
      const rawFile = typeof obj['file'] === 'string' ? obj['file'].trim() : '';
      const action = typeof obj['action'] === 'string' ? obj['action'] : 'editor';

      if (!rawRepo) {
        sendJson(res, 400, { error: '"repo" (string) is required' });
        return true;
      }

      if (action !== 'editor' && action !== 'finder') {
        sendJson(res, 400, { error: '"action" must be "editor" or "finder"' });
        return true;
      }

      // Resolve the requested repo path and verify it is enrolled.
      const resolvedRepo = resolvePath(rawRepo);
      const enrolled = listEnrolled();
      const repoCanon = canonForCompare(resolvedRepo);
      if (!enrolled.some((e) => canonForCompare(e) === repoCanon)) {
        sendJson(res, 403, { error: 'path not in an enrolled repo' });
        return true;
      }

      // If a file path was provided, ensure it resolves WITHIN the repo root.
      let targetPath = resolvedRepo;
      if (rawFile) {
        const resolvedFile = resolvePath(resolvedRepo, rawFile);
        // Path-traversal guard: the resolved file must be under the repo root.
        // M341c: native separator (a hardcoded '/' rejected every win32 file)
        // + canonical comparison for 8.3/case variance.
        const fileCanon = canonForCompare(resolvedFile);
        const repoWithSep = repoCanon.endsWith(pathSep) ? repoCanon : repoCanon + pathSep;
        if (fileCanon !== repoCanon && !fileCanon.startsWith(repoWithSep)) {
          sendJson(res, 403, { error: 'file path escapes the repo root' });
          return true;
        }
        targetPath = resolvedFile;
      }

      try {
        if (action === 'finder') {
          openInFinder(targetPath);
        } else {
          openInEditor(targetPath, cfg);
        }
        sendJson(res, 200, { ok: true, action, path: targetPath });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        send500(res, `open failed: ${msg}`);
      }
      return true;
    }

    // ── GET /api/goals ────────────────────────────────────────────────────────
    // M104: read-only goal list with progress roll-up. listGoals + progressOf
    // are both read-only and never throw — wrapped defensively anyway so a
    // corrupt goal file cannot bring down the whole endpoint.
    if (path === '/api/goals' && method === 'GET') {
      try {
        const goals = listGoals();
        const result = goals.map((g) => {
          try {
            const progress = progressOf(g);
            return {
              id: g.id,
              objective: g.objective,
              status: g.status,
              milestones: g.milestones.map((m) => ({ title: m.title, status: m.status, order: m.order })),
              progress: {
                fractionDone: progress.fractionDone,
                counts: progress.byStatus,
                nextActionableId: progress.nextActionableId,
              },
            };
          } catch {
            return {
              id: g.id,
              objective: g.objective,
              status: g.status,
              milestones: [],
              progress: { fractionDone: 0, counts: {}, nextActionableId: null },
            };
          }
        });
        sendJson(res, 200, result);
      } catch {
        sendJson(res, 200, []);
      }
      return true;
    }

    // ── GET /api/usage ───────────────────────────────────────────────────────
    // M194: per-engine frontier usage (calls/tokens/cost/window-state).
    // Read-only; same no-auth class as /api/daemon and /api/fleet.
    // Never throws; degrades to empty engines array on any source failure.
    if (path === '/api/usage' && method === 'GET') {
      const { getFrontierUsage } = await import('../usage/frontier-usage.js') as {
        getFrontierUsage: (cfg: AshlrConfig) => Promise<unknown>;
      };
      const usage = await getFrontierUsage(cfg);
      sendJson(res, 200, usage);
      return true;
    }

    // ── GET /api/fleet-state ────────────────────────────────────────────────
    // M129: agent-readable combined fleet surface — daemon status + quality
    // scorecard + full oversight snapshot + recent routing decisions.
    // Read-only; same no-auth class as /api/daemon and /api/fleet.
    // Never throws; each section degrades independently.
    if (path === '/api/fleet-state' && method === 'GET') {
      const { buildFleetDigest } = await import('../fleet/digest.js');
      const { computeQualityMetrics } = await import('../fleet/quality-metrics.js');
      const { buildOversightSnapshot } = await import('../fleet/oversight-export.js');

      // daemon + digest (parallel)
      const daemon = await readFreshDaemonObservation(ctx.readProjections);
      let daemonSection: unknown = {
        runtimeState: daemon.runtimeState,
        sourceQuality: daemon.sourceQuality,
        running: daemon.running,
        pid: daemon.pid,
        startedAt: daemon.startedAt,
        lastTickAt: daemon.lastTickAt,
        todaySpentUsd: daemon.todaySpentUsd,
        itemsProcessed: daemon.itemsProcessed,
        recentTicks: daemon.ticks === null ? null : daemon.ticks.slice(-20),
        pendingProposals: null,
        digest: null,
      };
      try {
        const digest = await buildFleetDigest('7d');
        daemonSection = {
          runtimeState: daemon.runtimeState,
          sourceQuality: daemon.sourceQuality,
          running: daemon.running,
          pid: daemon.pid,
          startedAt: daemon.startedAt,
          lastTickAt: daemon.lastTickAt,
          todaySpentUsd: daemon.todaySpentUsd,
          itemsProcessed: daemon.itemsProcessed,
          recentTicks: daemon.ticks === null ? null : daemon.ticks.slice(-20),
          pendingProposals: digest.totalPending,
          digest: {
            totalProposed: digest.totalProposed,
            totalAutoMerged: digest.totalAutoMerged,
            totalDeclined: digest.totalDeclined,
            repos: digest.repos.slice(0, 10),
          },
        };
      } catch { /* degrade gracefully */ }

      let scorecardSection: unknown = null;
      try {
        scorecardSection = computeQualityMetrics('7d');
      } catch { /* degrade gracefully */ }

      let oversightSection: unknown = null;
      try {
        oversightSection = buildOversightSnapshot(cfg as { pulse?: { enabled?: boolean; endpoint?: string } });
      } catch { /* degrade gracefully */ }

      let routingSection: { recent: unknown[]; modelSplit: Record<string, number> } = { recent: [], modelSplit: {} };
      try {
        const { deriveRoutingData } = await import('../mcp-native.js');
        routingSection = deriveRoutingData(50);
      } catch { /* degrade gracefully */ }

      let workspaceSection: unknown = null;
      try {
        const { readAgentWorkspace } = await import('../fleet/agent-action-ledger.js');
        workspaceSection = readAgentWorkspace({ limit: 500, recentLimit: 20 });
      } catch { /* degrade gracefully */ }

      sendJson(res, 200, {
        generatedAt: new Date().toISOString(),
        daemon: daemonSection,
        scorecard: scorecardSection,
        oversight: oversightSection,
        routing: routingSection,
        workspace: workspaceSection,
      });
      return true;
    }

    // ── GET /api/app/fleet-usage (fleet-usage.v1, Resources > Lane usage) ──
    // Read-only projection of the runs dir; same read class as GET /api/resource.
    if (path === '/api/app/fleet-usage') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const { readFleetUsageFeed } = await import('../resources/fleet-usage.js');
      sendJson(res, 200, await readFleetUsageFeed());
      return true;
    }

    // ── GET /api/app/codemode (codemode.v1, Resources > Code mode; same data as `phm codemode status --json`) ──
    // Read-only projection of the runs dir's compiled scripts and replay ledger.
    if (path === '/api/app/codemode') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const { readCodemodeFeed } = await import('../codemode/feed.js');
      sendJson(res, 200, readCodemodeFeed());
      return true;
    }

    // ── GET /api/app/pools (pools.v1, the Pools pane; same data as `phm pools`) ──
    if (path === '/api/app/pools') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const [{ readResourceLedger }, { buildPoolsView }, { readUsageSamples }] = await Promise.all([
        import('../fleet/runs-resource-ledger.js'), import('../fleet/pools-view.js'), import('../fleet/usage-history.js'),
      ]);
      const now = Date.now();
      const { readLiveCaps } = await import('../fleet/model-caps.js');
      sendJson(res, 200, buildPoolsView(await readResourceLedger({ now: () => now }), now, await readUsageSamples({ nowMs: now }), await readLiveCaps(now)));
      return true;
    }

    // ── GET /api/app/pools/spenddown (pools.spenddown.v1, the spend-down chart; same data as `phm pools spenddown`) ──
    if (path === '/api/app/pools/spenddown') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const [{ readResourceLedger }, { buildPoolsView }, { readSpendDown }, { readUsageSamples }] = await Promise.all([
        import('../fleet/runs-resource-ledger.js'), import('../fleet/pools-view.js'), import('../fleet/pools-spenddown.js'), import('../fleet/usage-history.js'),
      ]);
      const now = Date.now();
      sendJson(res, 200, await readSpendDown(buildPoolsView(await readResourceLedger({ now: () => now }), now, await readUsageSamples({ nowMs: now })), { nowMs: now }));
      return true;
    }

    // ── GET /api/wb/v1/{snapshot,gh,budget} (desktop native shell reads) ────
    // Versioned loopback read surface for desktop/src-tauri fleet ops.
    // GET-only; already behind the read-session boundary like every /api/* GET.
    if (path === WB_ACTION_PATH) return handleWbAction(req, res, ctx);
    if (isWbApiPath(path)) {
      return handleWbApi(req, res, cfg, path, { readSession: ctx.readSession });
    }

    // ── /api/verse/mcp[/...] (MCP + per-account CLI management) ─────────────
    // MUST come before BOTH verse handlers below. isVerseApiPath() matches
    // every /api/verse/* path and 404s what it does not recognize, and the
    // control handler's own route Set does not contain these paths — so an
    // MCP request would never be reached if this sat any later. GETs ride the
    // read-session boundary; every POST is behind ctx.allowDispatch +
    // passesMutationGate inside handleVerseMcpApi, including the one that
    // spawns provider CLIs to read their versions.
    if (isVerseMcpPath(path)) {
      return handleVerseMcpApi(
        { cfg, token: ctx.token, allowDispatch: ctx.allowDispatch, readSession: ctx.readSession },
        req,
        res,
        path,
        method,
      );
    }

    if (path === '/api/verse/feedback') {
      return handleFrictionFeedback(ctx, req, res);
    }

    if (path === CHANGE_REQUEST_PATH || path === CHANGE_REQUESTS_PATH) {
      return handleChangeRequestApi(ctx, req, res, path);
    }

    // Before the V1 catch-all, which 404s every /api/verse/* path it does not know.
    if (path === COMMS_CONFIRM_PATH) {
      return handleCommsConfirmRoute(ctx, req, res, method);
    }

    // ── /api/verse/{control,caps,scope,audit,daemon,safety} (V2 control) ────
    // MUST come before the V1 verse handler below: isVerseApiPath() matches
    // every /api/verse/* path and 404s what it does not recognize, so the
    // control routes would never be reached if this were second. Same posture
    // as the V1 handler — GETs behind the read-session boundary, POSTs behind
    // ctx.allowDispatch + passesMutationGate inside handleVerseControlApi.
    if (isVerseControlPath(path)) {
      return handleVerseControlApi(
        {
          cfg,
          token: ctx.token,
          allowDispatch: ctx.allowDispatch,
          readSession: ctx.readSession,
          // PERF: lets /control and /usage-series refresh on the worker thread.
          ...(ctx.readProjections ? { readProjections: ctx.readProjections } : {}),
        },
        req,
        res,
        path,
        method,
      );
    }

    // ── /api/verse/github{,/pr-plan} (docs/VERSE-WORKSPACES.md §2) ──────────
    // Same ordering rule as the control plane above: the V1 handler below
    // matches every /api/verse/* path and 404s what it does not recognize.
    // Both routes are GET-only reads behind the read-session boundary; there
    // is no POST half, so no dispatch gate is needed here.
    if (isVerseGithubPath(path)) {
      return handleVerseGithubApi({ readSession: ctx.readSession }, req, res, path, method);
    }

    if (isObservePath(path)) {
      return handleObserveApi(req, res, path, method);
    }

    if (isGrowthPath(path)) {
      return handleGrowthApi(req, res, path, method);
    }

    // ── /api/verse/* (Ashlr Verse — src/core/verse/verse-api.ts) ────────────
    // GETs are already behind the read-session boundary (server.ts); POSTs
    // apply ctx.allowDispatch + passesMutationGate inside handleVerseApi.
    if (isVerseApiPath(path)) {
      const verseCtx = { cfg, token: ctx.token, allowDispatch: ctx.allowDispatch, readSession: ctx.readSession,
        usageResourcesApi: ctx.usageResourcesApi,
        ...(ctx.readProjections ? { readProjections: ctx.readProjections } : {}) };
      // Merge-latency report (GET /api/verse/fleet/merge-latency): injected by
      // the composition root and served before the mounted module table, so the
      // frozen mount order and the Tier-1 import closure are both untouched.
      if (path === '/api/verse/fleet/merge-latency' || path.startsWith('/api/verse/fleet/merge-latency/')) {
        if (path !== '/api/verse/fleet/merge-latency') { sendJson(res, 404, { error: 'Merge latency route not found.' }); return true; }
        if (ctx.mergeLatencyApi) return ctx.mergeLatencyApi(verseCtx, req, res, path, method);
        sendJson(res, 503, { error: 'Merge latency is unavailable.' });
        return true;
      }
      const handled = await handleVerseApi(
        verseCtx,
        req,
        res,
        path,
        method,
      );
      // A create/rename/delete/send changed the session list: push the
      // sidebar now rather than on the next poll tick.
      if (method !== 'GET' && method !== 'HEAD') notifyVerseSessionsChanged();
      return handled;
    }

    // ── Method not allowed on known /api/ routes ─────────────────────────────
    // If path starts with /api/ but matched none of the above, it's either
    // a wrong method or an unknown sub-path. Return 404.
    sendJson(res, 404, { error: `not found: ${method} ${path}` });
    return true;
  } catch (err) {
    if (err instanceof ReadProjectionError) {
      sendJson(res, 503, { code: 'READ_PROJECTION_UNAVAILABLE', error: 'read projection temporarily unavailable' });
      return true;
    }
    // Catch-all: never let an unhandled error escape.
    const msg = err instanceof Error ? err.message : String(err);
    send500(res, msg);
    return true;
  }
}
