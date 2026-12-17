/**
 * Read-only outcome records for autonomy learning.
 *
 * This module does not write policy, mutate proposals, or infer new authority.
 * It only joins existing stores into bounded records that downstream learning
 * code can consume without coupling itself to every ledger format.
 */

import type { Proposal } from '../types.js';
import type { DecisionEntry } from '../types.js';
import {
  readPostMergeObservations,
  type PostMergeObservation,
  type PostMergeObservationReadResult,
} from '../fleet/post-merge-observations.js';
import {
  listProposals,
  listProposalsDetailed,
  loadProposal,
  type ProposalReadStopReason,
  type ProposalSourceQuality,
  type ProposalsReadResult,
} from '../inbox/store.js';
import { realizedMergeOf } from '../inbox/realized-merge.js';
import type { JudgeTrace } from '../fleet/judge-trace.js';
import { readJudgeTraces } from '../fleet/judge-trace.js';
import type { WorkedEvent } from '../fleet/worked-ledger.js';
import { loadWorkedLedger } from '../fleet/worked-ledger.js';
import type { RacingStats } from '../fleet/model-racing.js';
import { racingStats } from '../fleet/model-racing.js';
import {
  readDecisions,
  readDecisionsDetailed,
  type DecisionReadStopReason,
  type DecisionSourceQuality,
  type DecisionsReadResult,
} from '../fleet/decisions-ledger.js';
import {
  agentSemanticProposalSubjectRef,
  agentSemanticModelFamily,
  sanitizeAgentSemanticEvents,
} from '../learning/agent-semantic-events.js';
import type {
  AutonomyEvidencePack,
  AutonomyEvidencePackList,
  AutonomyEvidencePacksReadResult,
  AutonomyEvidenceSourceQuality,
} from './evidence-pack.js';
import {
  evidencePackMatchesLiveProposal,
  listAutonomyEvidencePacks,
  readAutonomyEvidencePacksDetailed,
} from './evidence-pack.js';
import { enumLookup } from './protected-pr-handoff.js';
import { isFiniteNumber } from '../util/is-finite-number.js';
import { isRecord } from '../util/is-record.js';

const MAX_JOINED_EVENTS_PER_RECORD = 20;

const PROPOSAL_STOP_REASONS = enumLookup<ProposalReadStopReason>([
  'file-limit', 'byte-limit', 'per-file-byte-limit', 'invalid-file', 'io-error',
]);
const DECISION_STOP_REASONS = enumLookup<DecisionReadStopReason>([
  'file-limit', 'byte-limit', 'row-limit', 'io-error',
]);

export function isAutonomySourceState(
  value: unknown,
): value is 'missing' | 'healthy' | 'degraded' {
  return value === 'missing' || value === 'healthy' || value === 'degraded';
}

export function readAttachedSourceQuality<Q>(
  value: unknown,
  parse: (candidate: unknown) => Q | undefined,
): Q | undefined {
  if (value === null || typeof value !== 'object' || !('sourceQuality' in value)) {
    return undefined;
  }
  return parse(value.sourceQuality);
}

export function parseStopReasons<T extends string>(
  value: unknown,
  lookup: ReadonlyMap<unknown, T>,
): T[] {
  if (!Array.isArray(value)) return [];
  const reasons: T[] = [];
  for (const item of value) {
    const matched = lookup.get(item);
    if (matched !== undefined) reasons.push(matched);
  }
  return reasons;
}

function parseProposalSourceQuality(value: unknown): ProposalSourceQuality | undefined {
  if (!isRecord(value) || !isAutonomySourceState(value['sourceState']) || typeof value['complete'] !== 'boolean') {
    return undefined;
  }
  return {
    sourceState: value['sourceState'],
    sourcePresent: typeof value['sourcePresent'] === 'boolean'
      ? value['sourcePresent']
      : value['sourceState'] !== 'missing',
    complete: value['complete'],
    stopReasons: parseStopReasons(value['stopReasons'], PROPOSAL_STOP_REASONS),
    filesDiscovered: isFiniteNumber(value['filesDiscovered']) ? value['filesDiscovered'] : 0,
    filesRead: isFiniteNumber(value['filesRead']) ? value['filesRead'] : 0,
    bytesRead: isFiniteNumber(value['bytesRead']) ? value['bytesRead'] : 0,
    invalidFiles: isFiniteNumber(value['invalidFiles']) ? value['invalidFiles'] : 0,
    unreadableFiles: isFiniteNumber(value['unreadableFiles']) ? value['unreadableFiles'] : 0,
  };
}

export function parseDecisionSourceQuality(value: unknown): DecisionSourceQuality | undefined {
  if (!isRecord(value) || !isAutonomySourceState(value['sourceState']) || typeof value['complete'] !== 'boolean') {
    return undefined;
  }
  return {
    sourceState: value['sourceState'],
    sourcePresent: typeof value['sourcePresent'] === 'boolean'
      ? value['sourcePresent']
      : value['sourceState'] !== 'missing',
    complete: value['complete'],
    stopReasons: parseStopReasons(value['stopReasons'], DECISION_STOP_REASONS),
    filesRead: isFiniteNumber(value['filesRead']) ? value['filesRead'] : 0,
    bytesRead: isFiniteNumber(value['bytesRead']) ? value['bytesRead'] : 0,
    rowsScanned: isFiniteNumber(value['rowsScanned']) ? value['rowsScanned'] : 0,
    invalidRows: isFiniteNumber(value['invalidRows']) ? value['invalidRows'] : 0,
    ...(isFiniteNumber(value['semanticRejectedRows'])
      ? { semanticRejectedRows: value['semanticRejectedRows'] }
      : {}),
    unreadableFiles: isFiniteNumber(value['unreadableFiles']) ? value['unreadableFiles'] : 0,
  };
}

function parseEvidenceSourceQuality(value: unknown): AutonomyEvidenceSourceQuality | undefined {
  if (!isRecord(value) || !isAutonomySourceState(value['sourceState']) || typeof value['complete'] !== 'boolean') {
    return undefined;
  }
  return {
    sourceState: value['sourceState'],
    sourcePresent: typeof value['sourcePresent'] === 'boolean'
      ? value['sourcePresent']
      : value['sourceState'] !== 'missing',
    complete: value['complete'],
    filesRead: isFiniteNumber(value['filesRead']) ? value['filesRead'] : 0,
    bytesRead: isFiniteNumber(value['bytesRead']) ? value['bytesRead'] : 0,
    invalidFiles: isFiniteNumber(value['invalidFiles']) ? value['invalidFiles'] : 0,
    unreadableFiles: isFiniteNumber(value['unreadableFiles']) ? value['unreadableFiles'] : 0,
    limitExceeded: typeof value['limitExceeded'] === 'boolean' ? value['limitExceeded'] : false,
  };
}

export interface OutcomeRecordProposal {
  id: string;
  repo: string | null;
  origin: Proposal['origin'];
  kind: Proposal['kind'];
  status: Proposal['status'];
  title: string;
  createdAt: string;
  decidedAt?: string;
  engineModel?: string;
  engineTier?: Proposal['engineTier'];
  riskClass?: Proposal['riskClass'];
  verifyResult?: Proposal['verifyResult'];
  diffHash?: string;
  workItemId?: string;
  workSource?: Proposal['workSource'];
  runId?: string;
  trajectoryId?: string;
  routeSnapshot?: Proposal['routeSnapshot'];
  runEventSummary?: Proposal['runEventSummary'];
  evidenceOutcome?: Proposal['evidenceOutcome'];
  learningSource?: Proposal['learningSource'];
  labelBasis?: Proposal['labelBasis'];
  routerPolicyVersion?: string;
  learningEpoch?: string;
  realizedMergeSource?: 'local-default-branch' | 'github-host';
  realizedMergeAt?: string;
}

export interface OutcomeRecordDecision {
  ts: string;
  action: DecisionEntry['action'];
  workItemId?: string;
  workSource?: DecisionEntry['workSource'];
  runId?: string;
  trajectoryId?: string;
  routeSnapshot?: DecisionEntry['routeSnapshot'];
  runEventSummary?: DecisionEntry['runEventSummary'];
  evidenceOutcome?: DecisionEntry['evidenceOutcome'];
  learningSource?: DecisionEntry['learningSource'];
  labelBasis?: DecisionEntry['labelBasis'];
  routerPolicyVersion?: string;
  learningEpoch?: string;
  semanticEvents?: DecisionEntry['semanticEvents'];
  verdict?: string;
  reason?: string;
  engine?: string;
  model?: string;
}

export interface OutcomeRecordJudgeTrace {
  ts: string;
  judgeEngine: string;
  verdict: JudgeTrace['verdict'];
  scores: JudgeTrace['scores'];
  outcome?: JudgeTrace['outcome'];
  outcomeAt?: string;
}

export interface OutcomeRecordEvidence {
  version: AutonomyEvidencePack['version'];
  generatedAt: string;
  proposalId?: string;
  diffHash?: string;
  target: AutonomyEvidencePack['target'];
  trustBasis: AutonomyEvidencePack['trustBasis'];
  remotePreferred?: boolean;
  riskClass: AutonomyEvidencePack['riskClass'];
  policy?: AutonomyEvidencePack['policy'];
  gates: AutonomyEvidencePack['gates'];
  verification: AutonomyEvidencePack['verification'];
  trajectoryId?: string;
  routeSnapshot?: AutonomyEvidencePack['routeSnapshot'];
  runEventSummary?: AutonomyEvidencePack['runEventSummary'];
  evidenceOutcome?: AutonomyEvidencePack['evidenceOutcome'];
  learningSource?: AutonomyEvidencePack['learningSource'];
  labelBasis?: AutonomyEvidencePack['labelBasis'];
  routerPolicyVersion?: string;
  learningEpoch?: string;
}

export interface OutcomeRecordWorkedEvent {
  itemId: string;
  outcome: WorkedEvent['outcome'];
  ts: string;
}

export interface OutcomeRecord {
  version: 1;
  proposal: OutcomeRecordProposal;
  lastActivityAt: string;
  decisions: OutcomeRecordDecision[];
  judgeTraces: OutcomeRecordJudgeTrace[];
  evidencePacks: OutcomeRecordEvidence[];
  workedEvents: OutcomeRecordWorkedEvent[];
  postMergeObservations?: PostMergeObservation[];
  postMergeObservationSourceQuality?: Omit<PostMergeObservationReadResult, 'observations'>;
  evidenceSourceQuality?: AutonomyEvidenceSourceQuality;
  decisionSourceQuality?: DecisionSourceQuality;
  racing?: RacingStats;
}

export interface OutcomeRecordReadDeps {
  listProposals?: () => Proposal[];
  readDecisions?: () => DecisionEntry[];
  readJudgeTraces?: () => JudgeTrace[];
  loadWorkedLedger?: () => { events: WorkedEvent[] };
  listAutonomyEvidencePacks?: (limit?: number) => AutonomyEvidencePack[];
  racingStats?: () => RacingStats;
  readPostMergeObservations?: typeof readPostMergeObservations;
}

export interface OutcomeRecordDetailedReadDeps extends OutcomeRecordReadDeps {
  listProposalsDetailed?: () => ProposalsReadResult;
  readDecisionsDetailed?: () => DecisionsReadResult;
  readAutonomyEvidencePacksDetailed?: (limit?: number) => AutonomyEvidencePacksReadResult;
}

export interface OutcomeRecordSourceQuality {
  sourceState: 'missing' | 'healthy' | 'degraded';
  sourcePresent: boolean;
  complete: boolean;
  sources: {
    proposals: ProposalSourceQuality;
    decisions: DecisionSourceQuality;
    evidence: AutonomyEvidenceSourceQuality;
    postMerge: Omit<PostMergeObservationReadResult, 'observations'>;
  };
}

export interface OutcomeRecordsDetailedResult {
  records: OutcomeRecord[];
  sourceQuality: OutcomeRecordSourceQuality;
}

export interface ReadyEvidenceOutcomeRecordDeps {
  listAutonomyEvidencePacks?: (limit?: number) => AutonomyEvidencePack[];
  loadProposal?: (id: string) => Proposal | null;
}

export function safeArray<T>(read: () => T[] | undefined): T[] {
  try {
    const value = read();
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function safeValue<T>(read: () => T | null | undefined): T | undefined {
  try {
    const value = read();
    return value === null ? undefined : value;
  } catch {
    return undefined;
  }
}

function boundedLimit(limit: number | undefined): number {
  return Number.isFinite(limit) && limit !== undefined && limit > 0
    ? Math.floor(limit)
    : 50;
}

export function parseEventMs(ts: string | undefined): number | null {
  const parsed = Date.parse(ts ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

export function latestActivityTime(
  values: ReadonlyArray<string | undefined>,
  fallback = '',
): string {
  let newestMs = Number.NEGATIVE_INFINITY;
  let newest = '';
  for (const value of values) {
    if (value === undefined) continue;
    const ms = parseEventMs(value);
    if (ms !== null && ms > newestMs) {
      newestMs = ms;
      newest = value;
    }
  }
  return newest || fallback;
}

export function isDerivedWorkTrajectory(id: string | undefined): boolean {
  return typeof id === 'string' && id.startsWith('work:');
}

export function coverageMetric(count: number, denominator: number): { count: number; rate: number } {
  return {
    count,
    rate: denominator > 0 ? count / denominator : 0,
  };
}

export function pushToGroupMap<K, V>(map: Map<K, V[]>, key: K | undefined | null, value: V): void {
  if (key === undefined || key === null || key === '') return;
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

export function attachSourceQuality<T, Q>(values: readonly T[], quality: Q): T[] & { sourceQuality?: Q } {
  const copy: T[] & { sourceQuality?: Q } = [...values];
  Object.defineProperty(copy, 'sourceQuality', { value: quality, enumerable: false });
  return copy;
}

function byNewestTs<T>(readTs: (value: T) => string | undefined): (a: T, b: T) => number {
  return (a, b) => (parseEventMs(readTs(b)) ?? 0) - (parseEventMs(readTs(a)) ?? 0);
}

function proposalSnapshot(proposal: Proposal): OutcomeRecordProposal {
  const realizedMerge = realizedMergeOf(proposal);
  return {
    id: proposal.id,
    repo: proposal.repo,
    origin: proposal.origin,
    kind: proposal.kind,
    status: proposal.status,
    title: proposal.title,
    createdAt: proposal.createdAt,
    ...(proposal.decidedAt ? { decidedAt: proposal.decidedAt } : {}),
    ...(proposal.engineModel ? { engineModel: proposal.engineModel } : {}),
    ...(proposal.engineTier ? { engineTier: proposal.engineTier } : {}),
    ...(proposal.riskClass ? { riskClass: proposal.riskClass } : {}),
    ...(proposal.verifyResult ? { verifyResult: proposal.verifyResult } : {}),
    ...(proposal.diffHash ? { diffHash: proposal.diffHash } : {}),
    ...(proposal.workItemId ? { workItemId: proposal.workItemId } : {}),
    ...(proposal.workSource ? { workSource: proposal.workSource } : {}),
    ...(proposal.runId ? { runId: proposal.runId } : {}),
    ...(proposal.trajectoryId ? { trajectoryId: proposal.trajectoryId } : {}),
    ...(proposal.routeSnapshot ? { routeSnapshot: proposal.routeSnapshot } : {}),
    ...(proposal.runEventSummary ? { runEventSummary: proposal.runEventSummary } : {}),
    ...(proposal.evidenceOutcome ? { evidenceOutcome: proposal.evidenceOutcome } : {}),
    ...(proposal.learningSource ? { learningSource: proposal.learningSource } : {}),
    ...(proposal.labelBasis ? { labelBasis: proposal.labelBasis } : {}),
    ...(proposal.routerPolicyVersion ? { routerPolicyVersion: proposal.routerPolicyVersion } : {}),
    ...(proposal.learningEpoch ? { learningEpoch: proposal.learningEpoch } : {}),
    ...(realizedMerge ? {
      realizedMergeSource: realizedMerge.source,
      realizedMergeAt: realizedMerge.source === 'github-host'
        ? realizedMerge.mergedAt
        : realizedMerge.observedAt,
    } : {}),
  };
}

function decisionSnapshot(
  decision: DecisionEntry,
  proposalId: string,
  allowSemanticEvents: boolean,
): OutcomeRecordDecision {
  const semanticEvents = allowSemanticEvents
    ? sanitizeAgentSemanticEvents(
        decision.semanticEvents,
        agentSemanticProposalSubjectRef(proposalId),
        agentSemanticModelFamily(decision.model ?? decision.engine),
        { producerRole: 'manager', producerVersion: 'manager-semantic-v1' },
      )
    : undefined;
  return {
    ts: decision.ts,
    action: decision.action,
    ...(decision.workItemId ? { workItemId: decision.workItemId } : {}),
    ...(decision.workSource ? { workSource: decision.workSource } : {}),
    ...(decision.runId ? { runId: decision.runId } : {}),
    ...(decision.trajectoryId ? { trajectoryId: decision.trajectoryId } : {}),
    ...(decision.routeSnapshot ? { routeSnapshot: decision.routeSnapshot } : {}),
    ...(decision.runEventSummary ? { runEventSummary: decision.runEventSummary } : {}),
    ...(decision.evidenceOutcome ? { evidenceOutcome: decision.evidenceOutcome } : {}),
    ...(decision.learningSource ? { learningSource: decision.learningSource } : {}),
    ...(decision.labelBasis ? { labelBasis: decision.labelBasis } : {}),
    ...(decision.routerPolicyVersion ? { routerPolicyVersion: decision.routerPolicyVersion } : {}),
    ...(decision.learningEpoch ? { learningEpoch: decision.learningEpoch } : {}),
    ...(semanticEvents ? { semanticEvents: semanticEvents.map((event) => ({ ...event })) } : {}),
    ...(decision.verdict ? { verdict: decision.verdict } : {}),
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(decision.engine ? { engine: decision.engine } : {}),
    ...(decision.model ? { model: decision.model } : {}),
  };
}

function judgeTraceSnapshot(trace: JudgeTrace): OutcomeRecordJudgeTrace {
  return {
    ts: trace.ts,
    judgeEngine: trace.judgeEngine,
    verdict: trace.verdict,
    scores: trace.scores,
    ...(trace.outcome ? { outcome: trace.outcome } : {}),
    ...(trace.outcomeAt ? { outcomeAt: trace.outcomeAt } : {}),
  };
}

function evidenceSnapshot(pack: AutonomyEvidencePack): OutcomeRecordEvidence {
  return {
    version: pack.version,
    generatedAt: pack.generatedAt,
    proposalId: pack.proposal.id,
    ...(pack.diff.hash ? { diffHash: pack.diff.hash } : {}),
    target: pack.target,
    trustBasis: pack.trustBasis,
    remotePreferred: pack.remotePreferred,
    riskClass: pack.riskClass,
    ...(pack.policy ? { policy: pack.policy } : {}),
    gates: pack.gates,
    verification: pack.verification,
    ...(pack.trajectoryId ? { trajectoryId: pack.trajectoryId } : {}),
    ...(pack.routeSnapshot ? { routeSnapshot: pack.routeSnapshot } : {}),
    ...(pack.runEventSummary ? { runEventSummary: pack.runEventSummary } : {}),
    ...(pack.evidenceOutcome ? { evidenceOutcome: pack.evidenceOutcome } : {}),
    ...(pack.learningSource ? { learningSource: pack.learningSource } : {}),
    ...(pack.labelBasis ? { labelBasis: pack.labelBasis } : {}),
    ...(pack.routerPolicyVersion ? { routerPolicyVersion: pack.routerPolicyVersion } : {}),
    ...(pack.learningEpoch ? { learningEpoch: pack.learningEpoch } : {}),
  };
}

function workedSnapshot(event: WorkedEvent): OutcomeRecordWorkedEvent {
  return {
    itemId: event.itemId,
    outcome: event.outcome,
    ts: event.ts,
  };
}

/**
 * Return proposal-keyed outcome records, newest-first.
 *
 * Optional stores are best-effort and malformed/corrupt data is skipped by the
 * underlying readers or swallowed here. The returned records are bounded by
 * `limit` after sorting by the latest activity across joined evidence.
 */
export function listOutcomeRecords(
  opts?: { limit?: number; deps?: OutcomeRecordReadDeps },
): OutcomeRecord[] {
  const deps = opts?.deps ?? {};
  const cap = boundedLimit(opts?.limit);

  try {
    const proposals = safeArray(() => (deps.listProposals ?? listProposals)());
    const decisions = safeArray(() => (deps.readDecisions ?? readDecisions)());
    const decisionSourceQuality = readAttachedSourceQuality(decisions, parseDecisionSourceQuality);
    const decisionSemanticsHealthy = decisionSourceQuality === undefined || (
      decisionSourceQuality.sourceState === 'healthy' && decisionSourceQuality.complete &&
      (decisionSourceQuality.semanticRejectedRows ?? 0) === 0
    );
    const traces = safeArray(() => deps.readJudgeTraces
      ? deps.readJudgeTraces()
      : readJudgeTraces({ requireComplete: true }));
    const evidence = safeArray(() =>
      (deps.listAutonomyEvidencePacks ?? listAutonomyEvidencePacks)(Math.max(cap * 4, 200)),
    );
    const evidenceSourceQuality = readAttachedSourceQuality(evidence, parseEvidenceSourceQuality);
    const workedEvents = safeValue(() => (deps.loadWorkedLedger ?? loadWorkedLedger)())?.events ?? [];
    const racing = safeValue(() => (deps.racingStats ?? racingStats)());
    const postMergeRead = safeValue(() =>
      (deps.readPostMergeObservations ?? readPostMergeObservations)({ requireComplete: true }));
    const postMergeHealthy = postMergeRead?.sourceState === 'healthy' && postMergeRead.complete === true;
    const postMergeByProposal = new Map<string, PostMergeObservation[]>();
    if (postMergeHealthy) {
      for (const observation of postMergeRead.observations) {
        pushToGroupMap(postMergeByProposal, observation.proposalId, observation);
      }
    }

    const decisionsByProposal = new Map<string, DecisionEntry[]>();
    for (const decision of decisions) pushToGroupMap(decisionsByProposal, decision.proposalId, decision);

    const tracesByProposal = new Map<string, JudgeTrace[]>();
    for (const trace of traces) pushToGroupMap(tracesByProposal, trace.proposalId, trace);

    const evidenceByProposal = new Map<string, AutonomyEvidencePack[]>();
    for (const pack of evidence) pushToGroupMap(evidenceByProposal, pack.proposal.id, pack);

    const workedById = new Map<string, WorkedEvent[]>();
    for (const event of workedEvents) pushToGroupMap(workedById, event.itemId, event);

    const records = proposals.map((proposal): OutcomeRecord => {
      const proposalDecisions = (decisionsByProposal.get(proposal.id) ?? [])
        .sort(byNewestTs((d) => d.ts))
        .slice(0, MAX_JOINED_EVENTS_PER_RECORD);
      const proposalTraces = (tracesByProposal.get(proposal.id) ?? [])
        .sort(byNewestTs((t) => t.outcomeAt ?? t.ts))
        .slice(0, MAX_JOINED_EVENTS_PER_RECORD);
      const proposalEvidence = (evidenceByProposal.get(proposal.id) ?? [])
        .sort(byNewestTs((p) => p.generatedAt))
        .slice(0, MAX_JOINED_EVENTS_PER_RECORD);
      const proposalWorkedIds = new Set([proposal.id]);
      if (proposal.workItemId) proposalWorkedIds.add(proposal.workItemId);
      const proposalWorked = [...proposalWorkedIds]
        .flatMap((id) => workedById.get(id) ?? [])
        .sort(byNewestTs((e) => e.ts))
        .slice(0, MAX_JOINED_EVENTS_PER_RECORD);
      const proposalPostMerge = (postMergeByProposal.get(proposal.id) ?? [])
        .sort(byNewestTs((observation) => observation.observedAt))
        .slice(0, MAX_JOINED_EVENTS_PER_RECORD);

      return {
        version: 1,
        proposal: proposalSnapshot(proposal),
        lastActivityAt: latestActivityTime([
          proposal.decidedAt,
          proposal.createdAt,
          proposalDecisions[0]?.ts,
          proposalTraces[0]?.outcomeAt,
          proposalTraces[0]?.ts,
          proposalEvidence[0]?.generatedAt,
          proposalWorked[0]?.ts,
          proposalPostMerge[0]?.observedAt,
        ]),
        decisions: proposalDecisions.map((decision) => decisionSnapshot(
          decision, proposal.id, decisionSemanticsHealthy,
        )),
        judgeTraces: proposalTraces.map(judgeTraceSnapshot),
        evidencePacks: proposalEvidence.map(evidenceSnapshot),
        workedEvents: proposalWorked.map(workedSnapshot),
        ...(proposalPostMerge.length > 0 ? { postMergeObservations: proposalPostMerge } : {}),
        ...(postMergeRead
          ? { postMergeObservationSourceQuality: (({ observations: _observations, ...quality }) => quality)(postMergeRead) }
          : {}),
        ...(evidenceSourceQuality ? { evidenceSourceQuality } : {}),
        ...(decisionSourceQuality ? { decisionSourceQuality } : {}),
        ...(racing ? { racing } : {}),
      };
    });

    records.sort((a, b) => {
      const safeA = parseEventMs(a.lastActivityAt) ?? 0;
      const safeB = parseEventMs(b.lastActivityAt) ?? 0;
      if (safeA !== safeB) return safeB - safeA;
      return b.proposal.id.localeCompare(a.proposal.id);
    });

    return records.slice(0, cap);
  } catch {
    return [];
  }
}

function failedProposalSource(): ProposalSourceQuality {
  return {
    sourceState: 'degraded',
    sourcePresent: false,
    complete: false,
    stopReasons: ['io-error'],
    filesDiscovered: 0,
    filesRead: 0,
    bytesRead: 0,
    invalidFiles: 0,
    unreadableFiles: 1,
  };
}

function failedDecisionSource(): DecisionSourceQuality {
  return {
    sourceState: 'degraded',
    sourcePresent: false,
    complete: false,
    stopReasons: ['io-error'],
    filesRead: 0,
    bytesRead: 0,
    rowsScanned: 0,
    invalidRows: 0,
    unreadableFiles: 1,
  };
}

function failedEvidenceSource(): AutonomyEvidenceSourceQuality {
  return {
    sourceState: 'degraded',
    sourcePresent: false,
    complete: false,
    filesRead: 0,
    bytesRead: 0,
    invalidFiles: 0,
    unreadableFiles: 1,
    limitExceeded: false,
  };
}

function failedPostMergeSource(): PostMergeObservationReadResult {
  return {
    observations: [],
    sourceState: 'degraded',
    sourcePresent: false,
    complete: false,
    stopReasons: ['io-error'],
    filesRead: 0,
    bytesRead: 0,
    physicalRows: 0,
    invalidRows: 0,
    conflictingEvents: 0,
    duplicateRows: 0,
    supersededRows: 0,
    limitExceeded: false,
  };
}

function healthyInjectedProposalSource(proposals: Proposal[]): ProposalsReadResult {
  return {
    proposals,
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesDiscovered: proposals.length,
    filesRead: proposals.length,
    bytesRead: 0,
    invalidFiles: 0,
    unreadableFiles: 0,
  };
}

function healthyInjectedDecisionSource(decisions: DecisionEntry[]): DecisionsReadResult {
  return {
    decisions,
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    stopReasons: [],
    filesRead: decisions.length > 0 ? 1 : 0,
    bytesRead: 0,
    rowsScanned: decisions.length,
    invalidRows: 0,
    unreadableFiles: 0,
  };
}

function healthyInjectedEvidenceSource(packs: AutonomyEvidencePack[]): AutonomyEvidencePacksReadResult {
  return {
    packs,
    sourceState: 'healthy',
    sourcePresent: true,
    complete: true,
    filesRead: packs.length,
    bytesRead: 0,
    invalidFiles: 0,
    unreadableFiles: 0,
    limitExceeded: false,
  };
}

export function combineAutonomySourceState(
  sources: ReadonlyArray<{ sourceState: 'missing' | 'healthy' | 'degraded'; complete: boolean }>,
): OutcomeRecordSourceQuality['sourceState'] {
  if (sources.some((source) => source.sourceState === 'degraded' || !source.complete)) return 'degraded';
  if (sources.some((source) => source.sourceState === 'missing')) return 'missing';
  return 'healthy';
}

export function failedOutcomeRecordsRead(): OutcomeRecordsDetailedResult {
  const { observations: _observations, ...postMerge } = failedPostMergeSource();
  return {
    records: [],
    sourceQuality: {
      sourceState: 'degraded',
      sourcePresent: false,
      complete: false,
      sources: {
        proposals: failedProposalSource(),
        decisions: failedDecisionSource(),
        evidence: failedEvidenceSource(),
        postMerge,
      },
    },
  };
}

/**
 * Read the outcome graph with explicit, compositional source quality.
 *
 * This is an observation-only projection. It performs no writes and its
 * compatibility wrapper remains `listOutcomeRecords()`.
 */
export function listOutcomeRecordsDetailed(
  opts?: { limit?: number; deps?: OutcomeRecordDetailedReadDeps },
): OutcomeRecordsDetailedResult {
  const deps = opts?.deps ?? {};
  const cap = boundedLimit(opts?.limit);

  let proposalRead: ProposalsReadResult;
  try {
    if (deps.listProposalsDetailed) {
      proposalRead = deps.listProposalsDetailed();
    } else if (deps.listProposals) {
      const proposals = deps.listProposals();
      const quality = readAttachedSourceQuality(proposals, parseProposalSourceQuality);
      proposalRead = quality
        ? { proposals, ...quality }
        : healthyInjectedProposalSource(proposals);
    } else {
      proposalRead = listProposalsDetailed();
    }
  } catch {
    proposalRead = { proposals: [], ...failedProposalSource() };
  }

  let decisionRead: DecisionsReadResult;
  try {
    if (deps.readDecisionsDetailed) {
      decisionRead = deps.readDecisionsDetailed();
    } else if (deps.readDecisions) {
      const decisions = deps.readDecisions();
      const quality = readAttachedSourceQuality(decisions, parseDecisionSourceQuality);
      decisionRead = quality
        ? { decisions, ...quality }
        : healthyInjectedDecisionSource(decisions);
    } else {
      decisionRead = readDecisionsDetailed();
    }
  } catch {
    decisionRead = { decisions: [], ...failedDecisionSource() };
  }

  let evidenceRead: AutonomyEvidencePacksReadResult;
  try {
    if (deps.readAutonomyEvidencePacksDetailed) {
      evidenceRead = deps.readAutonomyEvidencePacksDetailed(Math.max(cap * 4, 200));
    } else if (deps.listAutonomyEvidencePacks) {
      const packs = deps.listAutonomyEvidencePacks(Math.max(cap * 4, 200));
      const quality = readAttachedSourceQuality(packs, parseEvidenceSourceQuality);
      evidenceRead = quality
        ? { packs, ...quality }
        : healthyInjectedEvidenceSource(packs);
    } else {
      evidenceRead = readAutonomyEvidencePacksDetailed(Math.max(cap * 4, 200));
    }
  } catch {
    evidenceRead = { packs: [], ...failedEvidenceSource() };
  }

  let postMergeRead: PostMergeObservationReadResult;
  try {
    postMergeRead = (deps.readPostMergeObservations ?? readPostMergeObservations)({
      requireComplete: false,
    });
  } catch {
    postMergeRead = failedPostMergeSource();
  }

  const decisions = attachSourceQuality(
    decisionRead.decisions,
    (({ decisions: _decisions, ...quality }) => quality)(decisionRead),
  );
  const evidence: AutonomyEvidencePackList = attachSourceQuality(
    evidenceRead.packs,
    (({ packs: _packs, ...quality }) => quality)(evidenceRead),
  );

  const rawRecords = listOutcomeRecords({
    limit: cap,
    deps: {
      ...deps,
      listProposals: () => proposalRead.proposals,
      readDecisions: () => decisions,
      listAutonomyEvidencePacks: () => evidence,
      readPostMergeObservations: () => postMergeRead,
    },
  });
  const postMergeSource = (({ observations: _observations, ...quality }) => quality)(postMergeRead);
  const sources = {
    proposals: (({ proposals: _proposals, ...quality }) => quality)(proposalRead),
    decisions: (({ decisions: _decisions, ...quality }) => quality)(decisionRead),
    evidence: (({ packs: _packs, ...quality }) => quality)(evidenceRead),
    postMerge: postMergeSource,
  };
  const sourceList = Object.values(sources);
  const sourceState = combineAutonomySourceState(sourceList);
  const sourceQuality: OutcomeRecordSourceQuality = {
    sourceState,
    sourcePresent: sourceList.every((source) => source.sourcePresent),
    complete: sourceState === 'healthy' && sourceList.every((source) => source.complete),
    sources,
  };
  const records = attachSourceQuality(rawRecords, sourceQuality);

  return { records, sourceQuality };
}

/**
 * Cheap daemon-facing outcome reader focused only on recent ready evidence.
 *
 * Unlike listOutcomeRecords(), this intentionally avoids decisions, judge traces,
 * worked-ledger joins, and racing stats. It reads bounded evidence packs, resolves
 * their live proposal state, and returns minimal records that are sufficient for
 * resource strategy mode selection.
 */
export function listReadyEvidenceOutcomeRecords(
  opts?: { limit?: number; now?: Date; maxAgeMs?: number; deps?: ReadyEvidenceOutcomeRecordDeps },
): OutcomeRecord[] {
  const deps = opts?.deps ?? {};
  const cap = boundedLimit(opts?.limit);
  const readEvidence = deps.listAutonomyEvidencePacks ?? listAutonomyEvidencePacks;
  const readProposal = deps.loadProposal ?? loadProposal;

  try {
    const evidence = safeArray(() => readEvidence(Math.max(cap * 4, 24)));
    evidence.sort(byNewestTs((pack) => pack.generatedAt));
    const sourceQuality = readAttachedSourceQuality(evidence, parseEvidenceSourceQuality);
    if (sourceQuality && (sourceQuality.sourceState !== 'healthy' || sourceQuality.complete !== true)) {
      return [];
    }
    const { packs: _packs, ...defaultEvidenceQuality } = healthyInjectedEvidenceSource(evidence);
    const effectiveSourceQuality: AutonomyEvidenceSourceQuality = sourceQuality ?? defaultEvidenceQuality;
    const latestByProposal = new Map<string, AutonomyEvidencePack>();
    for (const pack of evidence) {
      if (!latestByProposal.has(pack.proposal.id)) latestByProposal.set(pack.proposal.id, pack);
    }

    const records: OutcomeRecord[] = [];
    for (const pack of latestByProposal.values()) {
      if (records.length >= cap) break;
      const proposal = safeValue(() => readProposal(pack.proposal.id)) ?? null;
      if (!proposal || !evidencePackMatchesLiveProposal(pack, proposal, {
        nowMs: opts?.now?.getTime(),
        maxAgeMs: opts?.maxAgeMs,
      })) continue;
      records.push({
        version: 1,
        proposal: proposalSnapshot(proposal),
        lastActivityAt: latestActivityTime([pack.generatedAt, proposal.createdAt]),
        decisions: [],
        judgeTraces: [],
        evidencePacks: [evidenceSnapshot(pack)],
        workedEvents: [],
        evidenceSourceQuality: effectiveSourceQuality,
      });
    }
    return records;
  } catch {
    return [];
  }
}
