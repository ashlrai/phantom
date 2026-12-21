/**
 * core/fleet/fleet-recheck.ts: one read-only verdict joining the four runtime
 * readers behind `ashlr fleet recheck` — runtime identity, the claims ledger,
 * channel health and the work board — so a single answer can say which host is
 * answering, whether shared state is fresh, which bridge is missing and which
 * authorized task is running. A live owner-held FleetClaim can bind an item
 * through exactly one [board:<id>] token in claim.task (claim-board-ref.ts).
 * Owner equality alone is never task identity. The task section also accepts
 * the separately written claim-store binding
 * (recheck-coordination-bind.ts): the item's claimReceipt
 * `bus-claim:<id>:<cursor>:<receivedAt>` must match a message-origin
 * claim-store row keyed `queue:<id>` with sourceId `<id>:<cursor>:<receivedAt>`,
 * the same owner and a lease live at the verdict clock, written separately by
 * bus-work-claims when the claim was acquired. Without either binding the pick is
 * reported UNKNOWN with the exact missing-association reason.
 *
 * Every reader is injected (defaults come from the modules themselves), each
 * read is bounded at SECTION_TIMEOUT_MS, and a reader that throws or stalls
 * marks only its own section UNKNOWN with '<section>: reader failed'; the whole
 * recheck never fails. Nothing is written, sent or inferred from prose — the
 * verdict grants no dispatch or claim authority, and 'routed' never appears as
 * a state.
 *
 * The bridge section verifies only observations captured within its own
 * reader bound of the verdict clock: the report's asOf and each required
 * channel's asOf must be finite and within SECTION_TIMEOUT_MS of the captured
 * now. A fresh wrapper timestamp cannot launder an old channel observation,
 * and invalid, future or stale timestamps leave the observed channel state
 * reported as evidence while the section verdict says UNKNOWN with the exact
 * freshness reason; a positively identified gap stays BLOCKED.
 *
 * The runtime section holds the same contract for the identity read itself:
 * id.asOf must be finite and within SECTION_TIMEOUT_MS of the captured now,
 * so a cached historical RuntimeIdentity whose fleetState.stale flag was
 * false can never verify merely because that flag is stale-friendly. An old,
 * malformed or future-dated observation — or an unreadable verdict clock —
 * leaves host, version and fleet-state fields reported as evidence while the
 * section says UNKNOWN with the exact freshness reason.
 *
 * task.liveWorker is process-table execution evidence: the most relevant
 * bridge worker from runs-live-workers (phantom repo first, then newest start,
 * then job id), attached only when that read is healthy and never carrying a
 * pid. It is not a claim receipt, grants no claim or dispatch, and never
 * changes a state, the pick, unowned/unclaimed or missing[].
 *
 * A VERIFIED work-board item is past execution and is never the pick; the
 * newest one with an owner and claim receipt rides along as task.lastVerified
 * evidence only and never changes a state, the pick or missing[].
 *
 * Top-level tailnet is tailscale peer evidence (which fleet computers this
 * host can see on the tailnet): counts of online/offline/unknown peers, up to
 * TAILNET_CAP peers (online first) and reasons[]. It sits beside sections, not
 * inside one, so the four-section overall logic is untouched. It is read through
 * its own injectable reader under the same SECTION_TIMEOUT_MS bound; a reader
 * that throws or stalls yields zero counts and ['tailnet: reader failed']. It is
 * evidence only: it never changes a state, overall, missing[], the pick or any
 * claim field, and grants no routing or dispatch.
 *
 * Top-level orders is Mason-inbox order evidence (how many of his last-24h
 * orders sit in each work state under the order-trace classification). It is
 * read through its own injectable reader under the same SECTION_TIMEOUT_MS
 * bound; a reader that throws or stalls yields empty counts and
 * ['orders: reader failed']. It is evidence only: it never changes a state,
 * overall, missing[], the pick or any claim field, and grants nothing.
 *
 * Top-level peers reports read-only peer bus budgets under the same reader
 * bound. Reader failure yields unavailable evidence; it never changes a
 * section, overall, missing[], or a task pick.
 *
 * Top-level owners joins the three bridge surfaces' advisory claims under
 * one reader bound. It shares the claims snapshot and verdict clock; a failed
 * or stalled read yields null and never changes any state or missing reason.
 *
 * Output is sanitized through sanitizeIdentityText (home → ~, IPs dropped);
 * no message bodies, leases or env values ever reach the result.
 *
 * Overall: VERIFIED only when all four sections verify. Otherwise the worst
 * section state wins, ranked BLOCKED > UNKNOWN > VERIFIED — a positively
 * identified gap (missing bridge, no eligible task) is a worse answer than an
 * unreadable reader — with missing[] gathered across sections.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import { listWorkBoard, type WorkBoardResult } from '../comms/work-board.js';
import { parseBoardRef } from './claim-board-ref.js';
import { readChannelHealth, type ChannelHealth, type ChannelHealthReport } from './channel-health.js';
import { readFleetBoard, type FleetBoard, type FleetClaim } from './coordination.js';
import { listCoordination } from '../agents/claim-store.js';
import { listLiveWorkers, type LiveWorkersSnapshot } from './runs-live-workers.js';
import { readOrderTrace, type OrderTraceV1 } from './order-trace.js';
import { defaultPoolReachDeps, readPoolReach, type PoolReach } from './pool-reach.js';
import { readLaneTargets, type LaneTargetsV1 } from './runs-lane-targets.js';
import type { LiveJobIds } from './order-work-state.js';
import { readPeerLedger, type PeerLedgerReport } from '../agentnet/peer-ledger.js';
import { summarizePeers, type RecheckPeers } from './recheck-peers-line.js';
import { summarizeOrders, type RecheckOrders } from './recheck-orders-line.js';
import { readSurfaceOwner, type SurfaceOwnerDeps } from './surface-owner.js';
import { defaultTailnetPeersDeps, readTailnetPeers, type TailnetPeers } from './tailnet-peers.js';
import {
  bindPickToCoordination,
  type RecheckCoordinationClaim,
  type RecheckCoordinationListing,
} from './recheck-coordination-bind.js';
import {
  readRuntimeIdentity,
  sanitizeIdentityText,
  UNKNOWN,
  type RuntimeIdentity,
} from './runtime-identity.js';
import { defaultRuntimeIdentityDeps } from './runtime-identity-live.js';

const FLEET_RECHECK_SCHEMA = 'fleet.recheck.v1';
/** Per-reader bound; a stalled reader can never hold the verdict open. */
export const SECTION_TIMEOUT_MS = 5_000;
/** A runtime identity observation verifies only when captured within the same
 * reader bound of the verdict clock, in either direction. */
const RUNTIME_OBSERVATION_BOUND_MS = SECTION_TIMEOUT_MS;
/** Claims listing cap and per-claim task text cap. */
const TOP_CLAIMS = 5;
/** Tailnet peers listed in the verdict; counts still cover every peer read. */
const TAILNET_CAP = 8;

export type FleetRecheckState = 'VERIFIED' | 'UNKNOWN' | 'BLOCKED';

export type FleetRecheckRuntime = RuntimeIdentity;

export interface FleetRecheckBridge {
  channel: 'slack' | 'imessage';
  state: 'LIVE' | 'DEGRADED' | 'BLOCKED' | 'UNKNOWN';
  runtimeHost: string | null;
  processAlive: boolean | 'unknown';
  /** First missing reason for this channel, or null when nothing is missing. */
  missingBridge: string | null;
  /**
   * Evidence only: the channel's recent-request reply coverage, copied from
   * ChannelHealth.proof.requestCoverage when the observation carries a
   * meaningful per-request proof. Present for 'unproven' and 'verified';
   * absent for an 'idle' observation (absent means idle or no per-request
   * proof metadata — never that a request was answered); 'unknown' on the
   * no-bridge-evidence placeholder row. Never changes a channel state,
   * missingBridge, the section verdict or the overall verdict.
   */
  requestCoverage?: 'idle' | 'unproven' | 'verified' | 'unknown';
  /**
   * Evidence only: recent in-window requests without a bound reply, copied
   * from ChannelHealth.unansweredCount alongside requestCoverage; null on the
   * no-bridge-evidence placeholder row. Never changes any state or verdict.
   */
  unansweredCount?: number | null;
}

export interface FleetRecheckClaim {
  id: string;
  owner: string;
  state: 'RUNNING' | 'ASSIGNED' | 'VERIFIED';
  claimReceipt: string;
  asOf: string;
  source: string;
  ledgerClaim: { id: string; repo: string; expiresAt: string } | null;
  coordinationClaim?: RecheckCoordinationClaim | null;
}

export interface FleetRecheckTask {
  state: FleetRecheckState;
  source: string;
  asOf: string;
  task: FleetRecheckClaim | null;
  unowned: number;
  unclaimed: number;
  lastVerified: {
    id: string;
    owner: string;
    claimReceipt: string;
    asOf: string;
    source: string;
  } | null;
  liveWorker: {
    job: string;
    repo: string;
    lane: string;
    tier: string;
    ageSeconds: number | null;
    asOf: string;
    source: 'process-table';
  } | null;
  missing: string[];
}

export interface FleetRecheckClaims {
  state: FleetRecheckState;
  source: string;
  asOf: string;
  /** Live (unexpired) ledger claims; null when the ledger is unreadable. */
  active: number | null;
  /** Expired-claim count reported by the board; null when unreadable. */
  expiredClaims: number | null;
  /** Newest claims first, capped at TOP_CLAIMS. */
  top: {
    agent: string;
    repo: string;
    task: string;
    expiresAt: string;
  }[];
  claims: {
    id: string;
    agent: string;
    repo: string;
    task: string;
    claimedAt: string;
    expiresAt: string;
    live: boolean;
  }[];
  missing: string[];
}

export interface FleetRecheckTailnet {
  source: 'tailscale-status';
  asOf: string;
  self: string;
  online: number;
  offline: number;
  unknown: number;
  /** Online first, capped at TAILNET_CAP. */
  peers: { name: string; online: boolean | 'unknown'; ageSeconds: number | 'unknown' }[];
  reasons: string[];
}

export interface FleetRecheck {
  schema: typeof FLEET_RECHECK_SCHEMA;
  asOf: string;
  /** Evidence only; see the header. Always present from readFleetRecheck. */
  tailnet?: FleetRecheckTailnet | null;
  /** Node pool failover reachability; evidence only, never changes a state or the pick. */
  pool?: PoolReach | null;
  /** Mason's last-24h inbox orders by work state; evidence only, never changes a state or the pick. */
  orders?: RecheckOrders | null;
  /** Peer bus budgets; evidence only, never changes a verdict or task pick. */
  peers?: RecheckPeers | null;
  /** Advisory ownership evidence only; landed history never establishes an owner. */
  owners?: FleetRecheckOwners | null;
  sections: {
    runtime: {
      state: FleetRecheckState;
      source: string;
      /** The identity observation's asOf when a read succeeded, else the verdict asOf. */
      asOf: string;
      host: string;
      platform: string;
      tailnetName: string;
      installedVersion: string;
      sourceVersion: string;
      versionDrift: boolean | null;
      fleetState: {
        path: string;
        mtime: string;
        ageSeconds: number | 'unknown';
        stale: boolean | 'unknown';
      };
      reasons: string[];
      missing: string[];
    };
    claims: FleetRecheckClaims;
    bridge: {
      state: FleetRecheckState;
      source: string;
      asOf: string;
      channels: FleetRecheckBridge[];
      /** First missing reason across the report and channels, or null. */
      missingBridge: string | null;
      missing: string[];
    };
    task: FleetRecheckTask;
  };
  overall: {
    state: FleetRecheckState;
    missing: string[];
  };
}

export interface FleetRecheckOwners {
  asOf: string;
  surfaces: Array<{
    surface: 'slack-bridge' | 'imessage-bridge' | 'dot-handoff';
    owner: string;
    ownerSource: 'advisory-claim' | 'none';
    liveClaims: number;
    lastLandedJob: string | null;
    reason: string | null;
  }>;
}

async function readOwnersSnapshot(deps: SurfaceOwnerDeps): Promise<FleetRecheckOwners | null> {
  const surfaces = ['slack-bridge', 'imessage-bridge', 'dot-handoff'] as const;
  const reports = await Promise.all(surfaces.map(surface => readSurfaceOwner(surface, deps)));
  if (reports.some(report => report === null)) return null;
  return {
    asOf: reports[0]!.asOf,
    surfaces: reports.map((report, i) => ({
      surface: surfaces[i]!,
      owner: report!.owner,
      ownerSource: report!.ownerSource,
      liveClaims: report!.liveClaims.length,
      lastLandedJob: report!.lastLanded?.jobId ?? null,
      reason: report!.ownerSource === 'advisory-claim' ? null : report!.reasons[0] ?? 'owner unknown',
    })),
  };
}

/** Read runtime, channels and work-board evidence. Task verification requires
 * an explicit board-token or claim-store binding, never owner equality alone. */
export function defaultFleetRecheckDeps(now: () => Date): Required<FleetRecheckDeps> {
  return {
    now,
    homeDir: homedir,
    readRuntimeIdentity: async () => {
      try { return readRuntimeIdentity(defaultRuntimeIdentityDeps()); } catch { return null; }
    },
    readFleetBoard: async () => {
      try { return readFleetBoard(); } catch { return { schema: 'fleet.coordination.v1', state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null }; }
    },
    readChannelHealth: () => readChannelHealth(),
    listWorkBoard: async () => {
      try { return listWorkBoard({ root: join(ashlrHome(), 'fleet'), now: Date.now(), limit: 20 }); }
      catch { return { items: [], inbox: 'unavailable' as const, truncated: false }; }
    },
    listCoordination: async () => {
      try {
        const r = listCoordination();
        return { source: r.source, claims: r.claims };
      } catch { return { source: 'unavailable' as const, claims: [] }; }
    },
    listLiveWorkers: () => listLiveWorkers(),
    readTailnetPeers: () => readTailnetPeers(defaultTailnetPeersDeps()),
    readPool: () => readPoolReach(defaultPoolReachDeps()),
    readOrders: () => readOrderTrace(),
    readPeers: () => readPeerLedger(),
    readOwners: () => readOwnersSnapshot({ now: () => now().getTime() }),
    readLaneTargets: () => readLaneTargets(),
  };
}

export type FleetRecheckDeps = {
  now?: () => Date;
  homeDir?: () => string;
  // attempt() bounds both synchronous readers and promise-returning adapters.
  readRuntimeIdentity?: () => Promise<FleetRecheckRuntime | null> | FleetRecheckRuntime | null;
  readFleetBoard?: () => Promise<FleetBoard> | FleetBoard;
  readChannelHealth?: () => Promise<ChannelHealthReport> | ChannelHealthReport;
  listWorkBoard?: () => Promise<WorkBoardResult> | WorkBoardResult;
  listCoordination?: () => Promise<RecheckCoordinationListing> | RecheckCoordinationListing;
  listLiveWorkers?: () => Promise<LiveWorkersSnapshot> | LiveWorkersSnapshot;
  readTailnetPeers?: () => Promise<TailnetPeers> | TailnetPeers;
  readPool?: () => Promise<PoolReach> | PoolReach;
  readOrders?: () => Promise<OrderTraceV1> | OrderTraceV1;
  readPeers?: () => PeerLedgerReport;
  readOwners?: () => Promise<FleetRecheckOwners | null> | FleetRecheckOwners | null;
  readLaneTargets?: () => Promise<LaneTargetsV1> | LaneTargetsV1;
};

type ReaderResult<T> = { ok: true; value: T } | { ok: false };

function attempt<T>(fn: () => T | Promise<T>): Promise<ReaderResult<T>> {
  return new Promise<ReaderResult<T>>(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve({ ok: false }); }
    }, SECTION_TIMEOUT_MS);
    Promise.resolve()
      .then(fn)
      .then(value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, value });
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false });
      });
  });
}

function runtimeObservationFreshness(asOf: string, nowMs: number): string | null {
  const ms = Date.parse(asOf);
  if (!Number.isFinite(ms)) return 'runtime: asOf malformed';
  if (ms - nowMs > RUNTIME_OBSERVATION_BOUND_MS) return 'runtime: asOf in the future';
  if (nowMs - ms > RUNTIME_OBSERVATION_BOUND_MS) return `runtime: asOf stale (${Math.floor((nowMs - ms) / 1000)}s old)`;
  return null;
}

type RuntimeSection = FleetRecheck['sections']['runtime'];

function runtimeSection(
  read: ReaderResult<FleetRecheckRuntime | null>,
  verdictAsOf: string,
  nowMs: number,
): RuntimeSection {
  const emptyFleetState = { path: '', mtime: '', ageSeconds: 'unknown' as const, stale: 'unknown' as const };
  const section: RuntimeSection = {
    state: 'UNKNOWN',
    source: 'runtime-identity',
    asOf: verdictAsOf,
    host: 'unknown', platform: 'unknown', tailnetName: 'unknown',
    installedVersion: 'unknown', sourceVersion: 'unknown',
    versionDrift: null, fleetState: emptyFleetState, reasons: [],
    missing: ['runtime: reader failed'],
  };
  if (!read.ok || read.value === null) return section;
  const id = read.value;
  section.asOf = typeof id.asOf === 'string' ? id.asOf : verdictAsOf;
  section.host = id.host;
  section.platform = id.platform;
  section.tailnetName = id.tailnetName;
  section.installedVersion = id.installedVersion;
  section.sourceVersion = id.sourceVersion;
  section.versionDrift = id.versionDrift;
  section.fleetState = { ...id.fleetState };
  section.reasons = [...id.reasons];
  // Source reasons are degradation evidence and stay in missing even when the
  // observation itself cannot verify: they precede the freshness verdict.
  const sourceReasons = id.reasons.filter(r => r.length > 0);
  if (!Number.isFinite(nowMs)) {
    section.missing = [...sourceReasons, 'runtime: verdict clock unknown, observation freshness unverifiable'];
    return section;
  }
  const freshness = runtimeObservationFreshness(id.asOf, nowMs);
  if (freshness !== null) {
    // A stale, malformed or future-dated observation cannot verify; the
    // fields and stated reasons stay as evidence beside the freshness reason.
    section.missing = [...sourceReasons, freshness];
    return section;
  }
  // Fresh observation: identity reasons are degradation evidence verbatim,
  // an unknown host with no stated reason still cannot verify, and a stale
  // fleet-state flag is its own missing reason.
  const missing: string[] = [...sourceReasons];
  if ((id.host === 'unknown' || id.host === '') && id.reasons.length === 0) {
    missing.push('host: unknown');
  }
  if (id.fleetState.stale === true) {
    const age = typeof id.fleetState.ageSeconds === 'number' ? `${id.fleetState.ageSeconds}s old` : 'age unknown';
    missing.push(`fleetState: stale (${age})`);
  }
  section.missing = missing;
  section.state = missing.length === 0 ? 'VERIFIED' : 'UNKNOWN';
  return section;
}

function isoOrUnknown(ms: number): string {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown';
}

function claimsSection(
  read: ReaderResult<FleetBoard>,
  asOf: string,
  nowMs: number,
): FleetRecheckClaims {
  const section: FleetRecheckClaims = {
    state: 'UNKNOWN',
    source: 'fleet-claims',
    asOf,
    active: null,
    expiredClaims: null,
    top: [],
    claims: [],
    missing: ['claims: reader failed'],
  };
  if (!read.ok) return section;
  const ledger = read.value;
  if (ledger.state !== 'known') {
    section.missing = [`claims: ledger state ${ledger.state} (unreadable)`];
    return section;
  }
  if (!Number.isFinite(nowMs)) {
    section.missing = ['claims: verdict clock unknown, claim liveness unverifiable'];
    return section;
  }
  const live = (claim: FleetClaim): boolean =>
    Number.isFinite(claim.claimedAt) && Number.isFinite(claim.expiresAt)
    && claim.expiresAt > claim.claimedAt
    && claim.claimedAt <= nowMs && claim.expiresAt > nowMs;
  const sorted = [...ledger.claims].sort((a, b) => b.claimedAt - a.claimedAt);
  const liveClaims = sorted.filter(live);
  section.active = liveClaims.length;
  section.expiredClaims = ledger.expiredClaims;
  section.top = liveClaims.slice(0, TOP_CLAIMS).map(claim => ({
    agent: claim.agent,
    repo: claim.repo,
    task: claim.task,
    expiresAt: isoOrUnknown(claim.expiresAt),
  }));
  section.claims = liveClaims.slice(0, TOP_CLAIMS).map(claim => ({
    id: claim.id,
    agent: claim.agent,
    repo: claim.repo,
    task: claim.task,
    claimedAt: isoOrUnknown(claim.claimedAt),
    expiresAt: isoOrUnknown(claim.expiresAt),
    live: true,
  }));
  section.state = 'VERIFIED';
  section.missing = [];
  return section;
}

/** A channel observation verifies only when captured within the reader bound
 * of the verdict clock, in either direction. */
const BRIDGE_OBSERVATION_BOUND_MS = SECTION_TIMEOUT_MS;

function observationFreshness(label: string, asOf: string, nowMs: number): string | null {
  const ms = Date.parse(asOf);
  if (!Number.isFinite(ms)) return `bridge: ${label} asOf malformed`;
  if (ms - nowMs > BRIDGE_OBSERVATION_BOUND_MS) return `bridge: ${label} asOf in the future`;
  if (nowMs - ms > BRIDGE_OBSERVATION_BOUND_MS) return `bridge: ${label} asOf stale (${Math.floor((nowMs - ms) / 1000)}s old)`;
  return null;
}

/** Build one observed channel's evidence row. requestCoverage and
 * unansweredCount are copied only when the observation carries a meaningful
 * per-request proof ('unproven' or 'verified'): an 'idle' observation omits
 * both, absent meaning idle or no per-request proof metadata, never that a
 * request was answered. Neither field can change the state, missingBridge,
 * the section verdict or the overall verdict. */
function bridgeChannelView(channel: ChannelHealth, missingBridge: string | null): FleetRecheckBridge {
  const row: FleetRecheckBridge = {
    channel: channel.channel,
    state: channel.state as FleetRecheckBridge['state'],
    runtimeHost: channel.runtimeHost ?? null,
    processAlive: channel.processAlive,
    missingBridge,
  };
  const coverage = channel.proof?.requestCoverage;
  if (coverage === 'unproven' || coverage === 'verified') {
    row.requestCoverage = coverage;
    row.unansweredCount = channel.unansweredCount ?? null;
  }
  return row;
}

/** The no-bridge-evidence placeholder for a required channel absent from the
 * report: the identified gap is the channel's missing reason, the state is
 * UNKNOWN, and the coverage fields carry 'unknown' and null. Pure evidence —
 * the section verdict is driven by the content gap, never by this row. */
function absentChannelView(name: 'slack' | 'imessage'): FleetRecheckBridge {
  return {
    channel: name,
    state: 'UNKNOWN',
    runtimeHost: null,
    processAlive: 'unknown',
    missingBridge: `${name} bridge evidence absent`,
    requestCoverage: 'unknown',
    unansweredCount: null,
  };
}

type BridgeSection = FleetRecheck['sections']['bridge'];

const REQUIRED_CHANNELS = ['slack', 'imessage'] as const;
const VERDICT_CLOCK_REASON = 'bridge: verdict clock unknown, observation freshness unverifiable';

function bridgeSection(
  read: ReaderResult<ChannelHealthReport>,
  verdictAsOf: string,
  nowMs: number,
): BridgeSection {
  const section: BridgeSection = {
    state: 'UNKNOWN',
    source: 'channel-health',
    asOf: verdictAsOf,
    channels: [],
    missingBridge: null,
    missing: ['bridge: reader failed'],
  };
  if (!read.ok || read.value === null) return section;
  const report = read.value;
  section.asOf = typeof report.asOf === 'string' ? report.asOf : verdictAsOf;
  const nowOk = Number.isFinite(nowMs);
  const byName = new Map((report.channels ?? []).map(c => [c.channel, c]));
  const rows: FleetRecheckBridge[] = [];
  // Missing reasons group as: content gaps, then the report clock, then each
  // channel clock — so a bad report timestamp outranks channel freshness but
  // never outranks a positively identified gap.
  const contentMissing: string[] = [];
  const channelFreshness: string[] = [];
  let blocked = false;
  let allLive = true;
  for (const name of REQUIRED_CHANNELS) {
    const channel = byName.get(name);
    if (channel === undefined) {
      contentMissing.push(`${name} bridge evidence absent`);
      blocked = true;
      allLive = false;
      rows.push(absentChannelView(name));
      continue;
    }
    const content: string[] = [...(channel.missing ?? [])];
    // A LIVE observation with no runtime host is a positively identified gap,
    // not a freshness question: the bridge cannot be proven attached.
    const hostGap = channel.state === 'LIVE' && (channel.runtimeHost === null || channel.runtimeHost === '');
    if (hostGap) content.push(`${name} runtime host unknown`);
    contentMissing.push(...content);
    if (content.length > 0 || channel.state === 'BLOCKED' || hostGap) blocked = true;
    if (channel.state !== 'LIVE') allLive = false;
    const fresh = nowOk
      ? observationFreshness(`${name} channel`, channel.asOf, nowMs)
      : VERDICT_CLOCK_REASON;
    if (fresh !== null) channelFreshness.push(fresh);
    rows.push(bridgeChannelView(channel, content[0] ?? fresh));
  }
  // Extra observed channels ride along as evidence without affecting the verdict.
  for (const channel of report.channels ?? []) {
    if ((REQUIRED_CHANNELS as readonly string[]).includes(channel.channel)) continue;
    rows.push(bridgeChannelView(channel, (channel.missing ?? [])[0] ?? null));
  }
  section.channels = rows;
  const reportReason = nowOk
    ? observationFreshness('channel-health report', report.asOf, nowMs)
    : VERDICT_CLOCK_REASON;
  section.missing = [...new Set([
    ...contentMissing,
    ...(reportReason !== null ? [reportReason] : []),
    ...channelFreshness,
  ])];
  section.missingBridge = section.missing[0] ?? null;
  if (blocked) {
    section.state = 'BLOCKED';
  } else if (section.missing.length > 0 || !allLive) {
    section.state = 'UNKNOWN';
    if (section.missing.length === 0) {
      const degraded = rows.find(r => r.state !== 'LIVE');
      if (degraded !== undefined) {
        section.missing = [`bridge: ${degraded.channel} channel ${degraded.state}`];
        section.missingBridge = section.missing[0];
      }
    }
  } else {
    section.state = 'VERIFIED';
    section.missingBridge = null;
  }
  return section;
}

function pickLiveWorker(
  read: ReaderResult<LiveWorkersSnapshot>,
  asOf: string,
): FleetRecheckTask['liveWorker'] {
  if (!read.ok || read.value === null) return null;
  const snapshot = read.value;
  if (snapshot.sourceState !== 'healthy') return null;
  const workers = snapshot.workers ?? [];
  if (workers.length === 0) return null;
  // Phantom repo first, then newest start (smallest age, nulls last), then job id.
  const newest = [...workers].sort((a, b) =>
    (a.repo === 'phantom' ? 0 : 1) - (b.repo === 'phantom' ? 0 : 1)
    || (a.ageSeconds == null ? 1 : 0) - (b.ageSeconds == null ? 1 : 0)
    || (a.ageSeconds ?? 0) - (b.ageSeconds ?? 0)
    || String(a.job).localeCompare(String(b.job)),
  )[0];
  // Process-table fields are untrusted evidence: a repo path can name a home
  // directory the verdict's injected home does not cover, so the home-path
  // shape itself is redacted here, same as the reply formatter does.
  const scrubHome = (value: string): string => value.replace(/\/(?:Users|home)\/[^/\s;,)]+/g, '~');
  return {
    job: scrubHome(String(newest.job)),
    repo: scrubHome(String(newest.repo ?? 'unknown')),
    lane: scrubHome(String(newest.lane ?? 'unknown')),
    tier: scrubHome(String(newest.tier ?? 'unknown')),
    ageSeconds: Number.isFinite(newest.ageSeconds) ? newest.ageSeconds : null,
    asOf: typeof snapshot.generatedAt === 'string' ? snapshot.generatedAt : asOf,
    source: 'process-table',
  };
}

function claimLiveAt(claim: FleetClaim, nowMs: number): boolean {
  return Number.isFinite(claim.claimedAt) && Number.isFinite(claim.expiresAt)
    && claim.claimedAt <= nowMs && claim.expiresAt > nowMs;
}

function liveClaimFor(ledger: FleetBoard, owner: string, nowMs: number): FleetClaim | undefined {
  return ledger.claims.find(claim => claim.agent === owner && claimLiveAt(claim, nowMs));
}

/** Newest live token-bound claim, preferring the board owner. Other owners
 * are returned only to explain why a token does not verify the task. */
function boundClaimFor(board: FleetBoard, itemId: string, owner: string, nowMs: number): FleetClaim | undefined {
  let mine: FleetClaim | undefined;
  let other: FleetClaim | undefined;
  for (const claim of board.claims) {
    if (!claimLiveAt(claim, nowMs) || parseBoardRef(claim.task).itemId !== itemId) continue;
    if (claim.agent === owner) {
      if (mine === undefined || claim.claimedAt > mine.claimedAt) mine = claim;
    } else if (other === undefined || claim.claimedAt > other.claimedAt) other = claim;
  }
  return mine ?? other;
}

function taskSection(
  read: ReaderResult<WorkBoardResult>,
  asOf: string,
  ledger: ReaderResult<FleetBoard>,
  nowMs: number,
  coordination: ReaderResult<RecheckCoordinationListing>,
  liveWorker: FleetRecheckTask['liveWorker'] = null,
): FleetRecheckTask {
  const section: FleetRecheckTask = {
    state: 'UNKNOWN', source: 'work-board', asOf,
    task: null, unowned: 0, unclaimed: 0, lastVerified: null, liveWorker, missing: ['task: reader failed'],
  };
  if (!read.ok) return section;
  const board = read.value;
  if (board.inbox !== 'ok') {
    section.state = 'BLOCKED';
    section.missing = [`task: work board inbox ${board.inbox}`];
    return section;
  }
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const item of board.items) {
    if (item.state !== 'VERIFIED' || !item.owner || !item.claimReceipt) continue;
    const ms = Date.parse(item.asOf);
    // FIXED: Bound completion selection to finite asOf at or before the captured nowMs
    // If nowMs is invalid, lastVerified must be null
    // Only accept asOf that is finite and within bounds
    if (!Number.isFinite(nowMs) || !Number.isFinite(ms) || ms > nowMs) continue;
    if (ms <= newestMs) continue;
    newestMs = ms;
    section.lastVerified = {
      id: item.id, owner: item.owner, claimReceipt: item.claimReceipt, asOf: item.asOf, source: item.source,
    };
  }
  const eligible = board.items.filter(item => item.state === 'RUNNING' || item.state === 'ASSIGNED');
  const owned = (item: (typeof eligible)[number]): item is typeof item & { owner: string } =>
    typeof item.owner === 'string' && item.owner.length > 0;
  const claimed = (item: (typeof eligible)[number]): item is typeof item & { claimReceipt: string } =>
    typeof item.claimReceipt === 'string' && item.claimReceipt.length > 0;
  section.unowned = eligible.filter(item => !owned(item)).length;
  section.unclaimed = eligible.filter(item => !claimed(item)).length;
  const qualified = eligible
    .filter((item): item is typeof item & { owner: string; claimReceipt: string } => owned(item) && claimed(item))
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  // The same settled ledger read claimsSection saw: unreadable means the reader
  // failed or the board reported state 'unknown' — never re-read the ledger.
  const ledgerBoard = ledger.ok && ledger.value.state === 'known' ? ledger.value : undefined;
  const liveFor = (owner: string): FleetClaim | undefined =>
    ledgerBoard === undefined ? undefined : liveClaimFor(ledgerBoard, owner, nowMs);
  // A reader that threw or stalled binds nothing: the section behaves as if
  // the claim store were never consulted.
  const bindOf = (item: (typeof qualified)[number]) => coordination.ok
    ? bindPickToCoordination(item, coordination.value, nowMs)
    : null;
  const bindings = new Map(qualified.map(item => [item, bindOf(item)] as const));
  const tokenBindings = new Map(qualified.map(item => [item, ledgerBoard === undefined
    ? undefined : boundClaimFor(ledgerBoard, item.id, item.owner, nowMs)] as const));
  // Prefer either explicit binding (RUNNING before ASSIGNED), then owner-only
  // liveness, then the newest item. Owner-only liveness never verifies.
  const bound = qualified.filter(item => bindings.get(item)?.state === 'VERIFIED'
    || tokenBindings.get(item)?.agent === item.owner);
  const matched = qualified.filter(item => liveFor(item.owner) !== undefined);
  const pick = bound.find(item => item.state === 'RUNNING') ?? bound[0]
    ?? matched.find(item => item.state === 'RUNNING') ?? matched[0]
    ?? qualified.find(item => item.state === 'RUNNING') ?? qualified[0];
  if (pick !== undefined) {
    const binding = bindings.get(pick) ?? null;
    const base = {
      id: pick.id,
      state: pick.state as 'RUNNING' | 'ASSIGNED',
      owner: pick.owner,
      claimReceipt: pick.claimReceipt,
      asOf: pick.asOf,
      source: pick.source,
    };
    if (binding?.state === 'VERIFIED' && binding.claim !== null) {
      // Identity-bound: owner, exact receipt coordinates and a live lease agree
      // across two separately written stores. ledgerClaim is not the binding
      // and stays null; the claim-store row is the task identity proof.
      section.state = 'VERIFIED';
      section.task = { ...base, ledgerClaim: null, coordinationClaim: binding.claim };
      section.missing = [];
      return section;
    }
    // An unreadable claims ledger or verdict clock can never verify the
    // owner-claim fallback: both stores must be readable first.
    if (ledgerBoard === undefined || !Number.isFinite(nowMs)) {
      const coordinationReason = coordination.ok && coordination.value.source === 'available'
        ? binding?.reason ?? null
        : null;
      section.state = 'UNKNOWN';
      section.task = { ...base, ledgerClaim: null };
      const text = ledgerBoard === undefined
        ? 'task: claims ledger unreadable, owner claim unverified'
        : 'task: verdict clock unknown, owner claim unverified';
      section.missing = coordinationReason === null ? [text] : [text, coordinationReason];
      return section;
    }
    // A coordination reason is appended after the existing text, never in place
    // of it, and only when the claim store was readable and the binding check
    // actually ran: an absent, unreadable or failed store keeps today's text.
    const coordinationReason = coordination.ok && coordination.value.source === 'available'
      ? binding?.reason ?? null
      : null;
    const withReason = (text: string): string[] =>
      coordinationReason === null ? [text] : [text, coordinationReason];
    const claim = tokenBindings.get(pick);
    if (claim !== undefined && claim.agent === pick.owner) {
      section.state = 'VERIFIED';
      section.task = {
        ...base,
        ledgerClaim: { id: claim.id, repo: claim.repo, expiresAt: new Date(claim.expiresAt).toISOString() },
      };
      section.missing = [];
      return section;
    }
    section.state = 'UNKNOWN';
    section.task = { ...base, ledgerClaim: null };
    section.missing = withReason(
      claim === undefined
        ? `task: no live claim by ${pick.owner} carries [board:${pick.id}]; owner match is not task identity`
        : `task: [board:${pick.id}] claim held by ${claim.agent}, not board owner ${pick.owner}`,
    );
    return section;
  }
  section.state = 'BLOCKED';
  section.missing = eligible.length === 0
    ? ['task: no RUNNING or ASSIGNED board item']
    : ['task: no RUNNING or ASSIGNED item with a named owner and claim receipt'];
  if (section.unowned > 0) section.missing.push(`task: ${section.unowned} candidate(s) lack a named owner`);
  if (section.unclaimed > 0) section.missing.push(`task: ${section.unclaimed} candidate(s) lack a claim receipt`);
  return section;
}

function tailnetEvidence(
  r: ReaderResult<TailnetPeers>, asOf: string, home: string,
): FleetRecheckTailnet {
  const empty: FleetRecheckTailnet = {
    source: 'tailscale-status', asOf, self: UNKNOWN, online: 0, offline: 0, unknown: 0,
    peers: [], reasons: ['tailnet: reader failed'],
  };
  if (!r.ok) return empty;
  try {
    const v = r.value;
    const clean = (x: unknown): string => sanitizeIdentityText(String(x ?? ''), home).slice(0, 120) || UNKNOWN;
    const peers = v.peers.map(p => ({
      name: clean(p.name),
      online: p.online === true ? true : p.online === false ? false : ('unknown' as const),
      ageSeconds: typeof p.ageSeconds === 'number' && Number.isFinite(p.ageSeconds) ? p.ageSeconds : ('unknown' as const),
    }));
    const order = (o: boolean | 'unknown') => (o === true ? 0 : o === false ? 1 : 2);
    return {
      source: 'tailscale-status',
      asOf: typeof v.asOf === 'string' ? v.asOf : asOf,
      self: clean(v.self),
      online: peers.filter(p => p.online === true).length,
      offline: peers.filter(p => p.online === false).length,
      unknown: peers.filter(p => p.online === 'unknown').length,
      peers: peers.sort((a, b) => order(a.online) - order(b.online)).slice(0, TAILNET_CAP),
      reasons: v.reasons.map(clean),
    };
  } catch {
    return empty;
  }
}

function poolEvidence(r: ReaderResult<PoolReach>, asOf: string): PoolReach {
  const failed: PoolReach = { asOf, self: UNKNOWN, role: UNKNOWN, hosts: [], reasons: ['pool: reader failed'] };
  if (!r.ok) return failed;
  const v = r.value;
  return v !== null && typeof v === 'object' && Array.isArray(v.hosts) && Array.isArray(v.reasons) ? v : failed;
}

function ordersEvidence(
  r: ReaderResult<OrderTraceV1>,
  asOf: string,
  nowIso: string,
  live?: LiveJobIds,
  lanes?: LaneTargetsV1,
): RecheckOrders {
  const failed: RecheckOrders = { asOf, windowHours: 24, counts: {}, total: 0, reasons: ['orders: reader failed'] };
  if (!r.ok) return failed;
  const v = r.value;
  if (v === null || typeof v !== 'object' || !Array.isArray(v.orders)) return failed;
  try {
    return summarizeOrders(v, nowIso, live, lanes);
  } catch {
    return failed;
  }
}

const RANK: Record<FleetRecheckState, number> = { VERIFIED: 0, UNKNOWN: 1, BLOCKED: 2 };

export async function readFleetRecheck(deps: FleetRecheckDeps = {}): Promise<FleetRecheck> {
  const base = defaultFleetRecheckDeps(deps.now ?? (() => new Date()));
  const d: Required<FleetRecheckDeps> = { ...base };
  for (const key of Object.keys(deps) as (keyof FleetRecheckDeps)[]) {
    const value = deps[key];
    if (value !== undefined) {
      (d as Record<keyof FleetRecheckDeps, unknown>)[key] = value;
    }
  }
  const now = d.now();
  const nowMs = now.getTime();
  const home = (() => { try { return d.homeDir(); } catch { return ''; } })();
  const asOf = Number.isFinite(nowMs) ? now.toISOString() : UNKNOWN;
  // The default tailnet reader shares the captured verdict clock (one now()).
  if (deps.readTailnetPeers === undefined) {
    d.readTailnetPeers = () => readTailnetPeers({ ...defaultTailnetPeersDeps(), now: () => now });
  }
  if (deps.readPool === undefined) {
    const poolDeps = defaultPoolReachDeps();
    d.readPool = () => readPoolReach({ ...poolDeps, peers: { ...poolDeps.peers, now: () => now } });
  }
  if (deps.readOrders === undefined) {
    d.readOrders = () => readOrderTrace({ now: () => nowMs });
  }
  if (deps.readPeers === undefined) {
    d.readPeers = () => readPeerLedger({ now: () => nowMs });
  }

  const claimsRead = attempt(d.readFleetBoard);
  if (deps.readOwners === undefined) {
    d.readOwners = async () => {
      const claims = await claimsRead;
      return readOwnersSnapshot({
        now: () => nowMs,
        board: () => claims.ok ? claims.value : {
          schema: 'fleet.coordination.v1', state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null,
        },
      });
    };
  }

  // All readers share the same 5 s bound; ownership reuses the claims read.
  const [runtime, claims, bridge, board, coordination, live, tailnet, pool, orders, laneTargets, owners, peers] = await Promise.all([
    attempt(d.readRuntimeIdentity),
    claimsRead,
    attempt(d.readChannelHealth),
    attempt(d.listWorkBoard),
    attempt(d.listCoordination),
    attempt(d.listLiveWorkers),
    attempt(d.readTailnetPeers),
    attempt(d.readPool),
    attempt(d.readOrders),
    attempt(d.readLaneTargets),
    attempt(d.readOwners),
    attempt(d.readPeers),
  ]);

  // Orders evidence uses healthy snapshots only; anything else is "no evidence".
  const liveJobs: LiveJobIds | undefined =
    live.ok && live.value !== null && typeof live.value === 'object'
      && live.value.sourceState === 'healthy' && Array.isArray(live.value.workers)
      ? { jobIds: new Set(live.value.workers.map(w => w.job)), at: typeof live.value.generatedAt === 'string' ? live.value.generatedAt : asOf }
      : undefined;
  const lanes: LaneTargetsV1 | undefined =
    laneTargets.ok && laneTargets.value !== null && typeof laneTargets.value === 'object'
      && laneTargets.value.sourceState === 'healthy' && Array.isArray(laneTargets.value.lanes)
      ? laneTargets.value
      : undefined;

  const sections = {
    runtime: runtimeSection(runtime, asOf, nowMs),
    claims: claimsSection(claims, asOf, nowMs),
    bridge: bridgeSection(bridge, asOf, nowMs),
    task: taskSection(board, asOf, claims, nowMs, coordination, pickLiveWorker(live, asOf)),
  };
  const states = Object.values(sections).map(section => section.state);
  const verified = states.every(state => state === 'VERIFIED');
  const worst = states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'VERIFIED' as FleetRecheckState);
  const missing = Object.values(sections).flatMap(section => section.missing);

  const result: FleetRecheck = {
    schema: FLEET_RECHECK_SCHEMA,
    asOf,
    tailnet: tailnetEvidence(tailnet, asOf, home),
    pool: poolEvidence(pool, asOf),
    orders: ordersEvidence(orders, asOf, asOf, liveJobs, lanes),
    owners: owners.ok ? owners.value : null,
    peers: peers.ok ? summarizePeers(peers.value) : {
      asOf, status: 'unavailable', liveRows: 0, capacity: 0, rateLimited: 0,
      tightest: null, nearCap: 0, reasons: ['peers: reader failed'],
    },
    sections,
    overall: { state: verified ? 'VERIFIED' : worst, missing },
  };
  // One sanitize pass over the finished verdict: home → ~, IPs → [ip].
  return JSON.parse(sanitizeIdentityText(JSON.stringify(result), home)) as FleetRecheck;
}
