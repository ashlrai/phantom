/**
 * Read-only trajectory records for recursive fleet learning.
 *
 * Dispatch-production rows remain the root signal, but this read model joins
 * existing metadata-only ledgers into one ordered route-to-stop timeline. It
 * never writes state and never returns raw prompts, diffs, stdout/stderr, env,
 * file contents, command output, or full evidence details.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  readAgentActions,
  readAgentActionsDetailed,
  type AgentActionSourceQuality,
  type AgentActionsReadResult,
} from '../fleet/agent-action-ledger.js';
import type {
  DispatchProductionEvent,
  DispatchProductionEventsReadResult,
  DispatchProductionSourceQuality,
} from '../fleet/dispatch-production-ledger.js';
import {
  currentAuthoritativeDispatchProductionLearningLabel,
  readDispatchProductionEvents,
  readDispatchProductionEventsDetailed,
} from '../fleet/dispatch-production-ledger.js';
import { readSkillUseEvents } from '../fleet/skill-records.js';
import type { GeneratedRepairRouteReason } from '../fleet/router.js';
import { classifyProductionAttemptForLearningWithLabel } from '../learning/attempt-shape.js';
import type {
  OutcomeRecord,
  OutcomeRecordDecision,
  OutcomeRecordEvidence,
  OutcomeRecordsDetailedResult,
  OutcomeRecordSourceQuality,
} from './outcome-records.js';
import {
  attachSourceQuality as attachReadQuality,
  combineAutonomySourceState,
  coverageMetric as metric,
  failedOutcomeRecordsRead,
  isAutonomySourceState,
  isDerivedWorkTrajectory,
  latestActivityTime,
  listOutcomeRecordsDetailed,
  parseDecisionSourceQuality,
  parseEventMs,
  parseStopReasons,
  readAttachedSourceQuality,
  safeArray,
  safeValue,
} from './outcome-records.js';
import { enumLookup } from './protected-pr-handoff.js';
import { isFiniteNumber } from '../util/is-finite-number.js';
import { isRecord } from '../util/is-record.js';
import { loadProposal } from '../inbox/store.js';
import { hasRealizedMergeEvidence } from '../inbox/realized-merge.js';
import type {
  CompressionContextSummary,
  EngineId,
  EngineTier,
  EvidenceOutcomeSummary,
  LabelBasis,
  LearningSource,
  PromptContextSummary,
  Proposal,
  RetrievalContextSummary,
  RouteSnapshot,
  RunActionCounts,
  RunContextSummary,
  RunEventSummary,
  RunTokenEvidence,
  SkillUseEvent,
  SkillUseMode,
  SkillUseStage,
  WorkSource,
} from '../types.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  agentSemanticBoundSubjectRef,
  agentSemanticModelFamily,
  sanitizeAgentSemanticEvents,
} from '../learning/agent-semantic-events.js';
import {
  agentWorkTransitionBoundSubjectRef,
  sanitizeAgentWorkTransitions,
  type AgentWorkTransitionV1,
} from '../learning/agent-work-transitions.js';
import { isOuterAttemptIdentity } from '../fleet/attempt-identity.js';

const DEFAULT_WINDOW_HOURS = 24;
const DEFAULT_LIMIT = 200;
const MAX_TRACE_EVENTS = 8;
export const MIN_SKILL_OBSERVED_TRAJECTORIES = 3;
const MAX_SKILL_OUTCOME_ROWS = 64;

export type TrajectoryTimelineKind = 'dispatch' | 'proposal' | 'evidence' | 'decision' | 'post-merge' | 'agent-action';
export type TrajectoryTerminalOutcome =
  | 'merged'
  | 'rejected'
  | 'handoff'
  | 'pending'
  | 'no-proposal'
  | 'cancelled'
  | 'failed'
  | 'unknown';
export type TrajectoryRealizedOutcome = 'followed-up' | 'reverted' | 'regressed';

export interface TrajectoryRecordCoverage {
  dispatch: boolean;
  proposal: boolean;
  evidence: boolean;
  decision: boolean;
  agentAction: boolean;
  skillUse: boolean;
}

export interface TrajectoryTimelineEvent {
  ts: string;
  kind: TrajectoryTimelineKind;
  outcome: string;
  action?: string;
  actor?: string;
  carrierKind?: string;
  attemptId?: string;
  proposalId?: string;
  runId?: string;
  trajectoryId?: string;
  repo?: string;
  itemId?: string;
  source?: WorkSource;
  backend?: EngineId | string | null;
  tier?: EngineTier | string | null;
  model?: string | null;
  reason?: string;
  assignedBy?: string;
  routeReason?: string;
  routeSnapshot?: RouteSnapshot;
  runEventSummary?: RunEventSummary;
  evidenceOutcome?: EvidenceOutcomeSummary;
  learningSource?: LearningSource;
  labelBasis?: LabelBasis;
  routerPolicyVersion?: string;
  learningEpoch?: string;
  semanticEvents?: OutcomeRecordDecision['semanticEvents'];
  workTransitions?: AgentWorkTransitionV1[];
  evidence?: {
    target: string;
    trustBasis: string;
    riskClass: string;
    verificationPassed: boolean;
    commandKinds: string[];
    baseBranch?: string;
    baseHead?: string;
    diffHash?: string;
    verifiedAt?: string;
    source?: string;
    policyAllowed?: boolean;
  };
  postMergeEvidence?: {
    basis: string;
    confidence: 'deterministic' | 'heuristic';
    candidateCount?: number;
    commandKinds?: string[];
  };
  proposal?: {
    status: string;
    origin: string;
    kind: string;
    title: string;
    riskClass?: string;
    verifyPassed?: boolean;
    diffHash?: string;
  };
}

export interface TrajectoryRecord {
  version: 1;
  id: string;
  key: string;
  startedAt: string;
  latestAt: string;
  terminalOutcome: TrajectoryTerminalOutcome;
  /** Observation-only real-world result after merge; never changes merge authority. */
  realizedOutcome?: TrajectoryRealizedOutcome;
  repo?: string;
  itemId?: string;
  source?: WorkSource;
  proposalId?: string;
  runId?: string;
  trajectoryId?: string;
  backend?: EngineId | string | null;
  tier?: EngineTier | string | null;
  model?: string | null;
  routeSnapshot?: RouteSnapshot;
  runEventSummary?: RunEventSummary;
  evidenceOutcome?: EvidenceOutcomeSummary;
  learningSource?: LearningSource;
  labelBasis?: LabelBasis;
  routerPolicyVersion?: string;
  learningEpoch?: string;
  decisionSourceQuality?: OutcomeRecord['decisionSourceQuality'];
  agentActionSourceQuality?: AgentActionSourceQuality;
  /** Conflicting terminal aliases were quarantined during reconstruction. */
  terminalCarrierConflict?: true;
  coverage: TrajectoryRecordCoverage;
  timeline: TrajectoryTimelineEvent[];
}

export interface TrajectoryCoverageMetric {
  count: number;
  rate: number;
}

export interface TrajectorySkillObservationSummary {
  eventState: 'none' | 'present';
  sampleState: 'none' | 'unavailable' | 'insufficient-sample' | 'observed';
  joined?: number;
  unjoined?: number;
  conflicting?: number;
  observedTrajectoryCoverage?: TrajectoryCoverageMetric;
  modeCounts?: Record<SkillUseMode, number>;
  stageCounts?: Record<SkillUseStage, number>;
}

/** Outcome attribution for one skill revision across joined trajectories. */
export interface TrajectorySkillOutcomeRow {
  /** Bounded opaque skill identifier; never card content. */
  skillId: string;
  skillRevision: number;
  /** Recorded digest when all contributing observations identify the same content. */
  skillContentHash?: string;
  /** Distinct trajectories where this skill revision was observed in use. */
  selections: number;
  /** Terminal outcomes of those trajectories (sparse: observed keys only). */
  outcomes: Partial<Record<TrajectoryTerminalOutcome, number>>;
  /** Deterministic post-merge outcomes observed on merged selections. */
  realized?: Partial<Record<TrajectoryRealizedOutcome, number>>;
}

/**
 * Per-skill outcome attribution for shadow skill observations. Present only
 * when the skill-observation sample gate passes (`sampleState: 'observed'`);
 * withheld otherwise so small samples never publish exact per-skill counts.
 */
export interface TrajectorySkillOutcomeSummary {
  /** Distinct skill ids with at least one joined selection observation. */
  skills: number;
  /** Total skill-trajectory selection observations. */
  selections: number;
  /** Bounded per-skill rows, most selections first. */
  perSkill: TrajectorySkillOutcomeRow[];
}

/** Outcome attribution for one producing backend across learning-eligible trajectories. */
export interface TrajectoryProducerOutcomeRow {
  /**
   * The backend recorded on the trajectories (`EngineId` or the ledger's own
   * string). Trajectories whose records carried no backend — absent, null or
   * blank — group under the literal `'unknown'`, never a guessed engine.
   */
  backend: string;
  /** Learning-eligible trajectories attributed to this backend. */
  trajectories: number;
  /** Sparse terminal-outcome tally over those trajectories. */
  terminalOutcomes: Partial<Record<TrajectoryTerminalOutcome, number>>;
  /** Sparse realized post-merge outcomes observed on merged trajectories. */
  realizedOutcomes?: Partial<Record<TrajectoryRealizedOutcome, number>>;
}

/**
 * Trajectory outcomes split by the producing backend each record carried.
 * The same learning-eligible population `terminalOutcomes` counts, partitioned
 * by recorded producer instead of pooled — "which agent backend's runs merge,
 * and which revert or regress after merge" is answerable without replaying the
 * recent list. Counts are tallies of already-published records, so no sample
 * gate applies; the `'unknown'` row keeps the partition complete when records
 * carried no backend.
 */
export interface TrajectoryProducerOutcomeSummary {
  /** Per-backend rows, most trajectories first. */
  backends: TrajectoryProducerOutcomeRow[];
}

/**
 * Outcome attribution for one recorded prompt-variant arm across
 * learning-eligible trajectories. The daemon stamps the dispatch-time
 * PromptDispatchDecision (arm/classId/mode) onto the route snapshot every
 * dispatch record carries (RouteSnapshot.promptVariant), so a promoted or
 * mid-experiment A/B arm's merge rate is measurable from the same
 * population the pooled tallies count — "did the variant we promoted
 * actually merge more" is answerable without replaying the ledger.
 */
export interface TrajectoryPromptArmOutcomeRow {
  /** Experiment class the dispatch matched (the recorded classId). */
  classId: string;
  /** Prompt variant arm the dispatch ran under (the recorded arm). */
  arm: string;
  /** 'promoted' registry winner or deterministic mid-experiment 'ab' bucket. */
  mode: 'promoted' | 'ab';
  /** Learning-eligible trajectories attributed to this arm. */
  trajectories: number;
  /** Sparse terminal-outcome tally over those trajectories. */
  terminalOutcomes: Partial<Record<TrajectoryTerminalOutcome, number>>;
  /** Sparse realized post-merge outcomes observed on merged trajectories. */
  realizedOutcomes?: Partial<Record<TrajectoryRealizedOutcome, number>>;
}

/**
 * Trajectory outcomes split by the prompt-variant arm each record's route
 * snapshot carried. Same learning-eligible population as
 * `terminalOutcomes`/`producerOutcomes`, partitioned by recorded prompt
 * arm instead of pooled or by backend. Emitted only when at least one
 * record carried a stamp — an install whose dispatches never matched an
 * experiment class has no arms to attribute, and absent stays absent
 * rather than an empty claim.
 */
export interface TrajectoryPromptArmOutcomeSummary {
  /** Per-arm rows, most trajectories first. */
  arms: TrajectoryPromptArmOutcomeRow[];
}

export interface TrajectoryRouteDiagnosticSummary {
  trajectories: number;
  reasonCounts: Record<GeneratedRepairRouteReason, number>;
}

type TraceModelFamily = 'codex' | 'claude' | 'kimi' | 'local' | 'other';
type TraceCommandKind = 'typecheck' | 'lint' | 'test' | 'build' | 'security';
type TraceAction = 'created' | 'verified' | 'merged' | 'rejected' | 'handoff' | 'escalated';
type TraceLabelBasis = 'proposal-status' | 'dispatch-outcome' | 'judge-verdict' | 'merge-gate' | 'autonomy-policy' | 'evidence-policy' | 'manual-decision' | 'unknown';
type TraceLearningSource = 'proposal' | 'decision-ledger' | 'daemon-dispatch' | 'agent-action' | 'autonomy-evidence' | 'outcome-record' | 'worked-ledger' | 'unknown';

/** A deliberately narrow, metadata-only event surface for operator traces. */
export interface TrajectoryTraceEvent {
  ts: string;
  kind: TrajectoryTimelineKind;
  outcome: TrajectoryTerminalOutcome | 'passed' | 'failed' | 'unknown';
  action?: TraceAction;
  route?: {
    backend?: EngineId;
    tier?: EngineTier;
    modelFamily?: TraceModelFamily;
    policyVersion?: string;
    learningEpoch?: string;
  };
  evidence?: {
    state: 'passed' | 'failed' | 'unknown';
    trust: 'signed' | 'deterministic' | 'heuristic' | 'unknown';
    commandKinds: TraceCommandKind[];
  };
  labelBasis?: TraceLabelBasis;
  learningSource?: TraceLearningSource;
}

export interface TrajectoryTrace {
  ref: string;
  latestAt: string;
  terminalOutcome: TrajectoryTerminalOutcome;
  realizedOutcome?: TrajectoryRealizedOutcome;
  coverage: PublishedTrajectoryCoverage;
  sourceState: 'complete' | 'incomplete' | 'degraded';
  /** Whether the bounded public event list contains every timeline event. */
  eventState: 'complete' | 'sampled';
  events: TrajectoryTraceEvent[];
}

export interface TrajectoryTraceSummary {
  state: 'available' | 'unavailable' | 'degraded';
  records: TrajectoryTrace[];
}

type TrajectoryTraceReadQuality = {
  sourceState: 'missing' | 'healthy' | 'degraded';
  complete: boolean;
};

/** Remove all exact skill metrics when the observation ledger is degraded. */
export function suppressDegradedSkillObservation(
  status: TrajectoryLearningStatus,
  eventState: 'none' | 'present',
): TrajectoryLearningStatus {
  const { skillUse: _skillUseCoverage, ...coverage } = status.coverage;
  const { skillOutcomes: _skillOutcomes, ...rest } = status;
  return {
    ...rest,
    coverage,
    skillObservation: { eventState, sampleState: 'unavailable' },
    ...(status.recent ? { recent: status.recent.map((record) => {
      const { skillUse: _skillUse, ...publicCoverage } = record.coverage;
      return { ...record, coverage: publicCoverage };
    }) } : {}),
  };
}

type PublishedTrajectoryCoverage = Partial<TrajectoryRecordCoverage>;
type PublishedCoverageMetrics = Partial<Record<keyof TrajectoryRecordCoverage, TrajectoryCoverageMetric>>;
export type TrajectoryTerminalOutcomeCounts = Omit<
  Record<TrajectoryTerminalOutcome, number>,
  'cancelled'
> & { cancelled?: number };

export interface TrajectoryLearningStatus {
  version: 1;
  windowHours: number;
  /** Observed dispatch-rooted trajectories; preserved as the V1 denominator. */
  trajectories: number;
  /** Diagnostic population accounting; excluded traces never enter learning totals. */
  population?: {
    observed: number;
    learningEligible: number;
    incomplete: number;
    degraded: number;
  };
  terminalOutcomes?: TrajectoryTerminalOutcomeCounts;
  realizedOutcomes?: Record<TrajectoryRealizedOutcome, number>;
  /**
   * The same outcome tallies partitioned by recorded producing backend.
   * Withheld together with `terminalOutcomes` when terminal evidence is
   * unavailable, and each row's `realizedOutcomes` withheld with
   * `realizedOutcomes` — the same source-health rules apply.
   */
  producerOutcomes?: TrajectoryProducerOutcomeSummary;
  /**
   * The same outcome tallies partitioned by recorded prompt-variant arm.
   * Withheld together with `terminalOutcomes` when terminal evidence is
   * unavailable, and each row's `realizedOutcomes` withheld with
   * `realizedOutcomes` — the same source-health rules apply.
   */
  promptArmOutcomes?: TrajectoryPromptArmOutcomeSummary;
  coverage: PublishedCoverageMetrics;
  routeSpine: Partial<{
    dispatchToDecision: TrajectoryCoverageMetric;
    dispatchToEvidence: TrajectoryCoverageMetric;
    dispatchToMerge: TrajectoryCoverageMetric;
  }>;
  /** Bounded action-only preclaim observations, excluded from learning metrics. */
  routeDiagnostics?: TrajectoryRouteDiagnosticSummary;
  /** Observational skill telemetry, sample-gated separately from outcome eligibility. */
  skillObservation: TrajectorySkillObservationSummary;
  /** Per-skill outcome attribution; emitted only at the observed sample gate. */
  skillOutcomes?: TrajectorySkillOutcomeSummary;
  /** Capped, opaque, metadata-only route-to-outcome traces for operators. */
  traces: TrajectoryTraceSummary;
  gaps: Array<{ kind: keyof TrajectoryRecordCoverage; count: number; sampleRefs: string[] }>;
  recent?: Array<{
    ref: string;
    latestAt: string;
    terminalOutcome: TrajectoryTerminalOutcome;
    realizedOutcome?: TrajectoryRealizedOutcome;
    backend?: EngineId | string | null;
    source?: WorkSource;
    coverage: PublishedTrajectoryCoverage;
  }>;
}

export interface TrajectoryRecordReadDeps {
  readDispatchProductionEvents?: typeof readDispatchProductionEvents;
  readAgentActions?: typeof readAgentActions;
  readSkillUseEvents?: typeof readSkillUseEvents;
  listOutcomeRecords?: (opts?: { limit?: number }) => OutcomeRecord[];
  loadProposal?: (id: string) => Proposal | null;
}

export interface TrajectoryRecordListOptions {
  windowHours?: number;
  limit?: number;
  /** Report time in epoch milliseconds. Defaults to the current time. */
  asOfMs?: number;
  deps?: TrajectoryRecordReadDeps;
}

export type TrajectoryJoinEdge =
  | 'dispatchToProposal'
  | 'proposalToVerification'
  | 'verifiedToProtectedRealizedMerge'
  | 'realizedMergeToPostMerge';

export interface TrajectoryJoinEdgeQuality {
  denominator: number;
  joined: number;
  unjoined: number;
  conflicting: number;
  rate?: number;
  unjoinedSampleRefs: string[];
  conflictingSampleRefs: string[];
}

export interface TrajectoryAgentActionJoinQuality extends TrajectoryJoinEdgeQuality {
  excludedIdentityFree: number;
}

export interface TrajectoryJoinSourceQuality {
  sourceState: 'missing' | 'healthy' | 'degraded';
  sourcePresent: boolean;
  complete: boolean;
  sources: {
    dispatch: DispatchProductionSourceQuality;
    outcomes: OutcomeRecordSourceQuality;
    agentActions: AgentActionSourceQuality;
  };
}

export interface TrajectoryJoinQualityResult {
  records: TrajectoryRecord[];
  sourceQuality: TrajectoryJoinSourceQuality;
  edges: Record<TrajectoryJoinEdge, TrajectoryJoinEdgeQuality>;
  agentActions: TrajectoryAgentActionJoinQuality;
}

export interface TrajectoryJoinQualityDeps {
  readDispatchProductionEventsDetailed?: typeof readDispatchProductionEventsDetailed;
  listOutcomeRecordsDetailed?: typeof listOutcomeRecordsDetailed;
  readAgentActionsDetailed?: typeof readAgentActionsDetailed;
  loadProposal?: (id: string) => Proposal | null;
}

export interface TrajectoryJoinQualityOptions {
  windowHours?: number;
  limit?: number;
  sampleLimit?: number;
  deps?: TrajectoryJoinQualityDeps;
}

interface MutableTrajectoryRecord extends Omit<TrajectoryRecord, 'timeline'> {
  aliases: Set<string>;
  timeline: TrajectoryTimelineEvent[];
}

interface SkillObservationCounts {
  joined: number;
  unjoined: number;
  conflicting: number;
  modeCounts: Record<SkillUseMode, number>;
  stageCounts: Record<SkillUseStage, number>;
}

interface TrajectorySkillSelection {
  skillId: string;
  skillRevision: number;
  contentHash?: string;
}

/** A skill revision observed in use on one trajectory, with its resolved outcome. */
interface TrajectorySkillSelectionOutcome extends TrajectorySkillSelection {
  terminalOutcome: TrajectoryTerminalOutcome;
  realizedOutcome?: TrajectoryRealizedOutcome;
}

const skillObservationByRecords = new WeakMap<TrajectoryRecord[], SkillObservationCounts>();
const dispatchTraceReadStateByRecords = new WeakMap<TrajectoryRecord[], TrajectoryTraceSummary['state']>();
const skillObservationByRecord = new WeakMap<TrajectoryRecord, SkillObservationCounts>();
const skillSelectionOutcomesByRecord = new WeakMap<TrajectoryRecord, TrajectorySkillSelectionOutcome[]>();
const skillObservationDiagnosticsByRecord = new WeakMap<
  TrajectoryRecord,
  Pick<SkillObservationCounts, 'unjoined' | 'conflicting'>
>();

function scrubLearningText(value: string): string {
  return scrubSecrets(value)
    .replace(/\bRAW_[A-Z0-9_]*(?:SECRET|CANARY|TOKEN|KEY)[A-Z0-9_]*\b/g, '[REDACTED]')
    .replace(/\b(stdout|stderr|prompt|diff|env|argv|file contents|fileContents)\s+(contained|included)\s+[^,;}\]]+/gi, '$1 $2 [REDACTED]');
}

function scrubOptionalText(value: string | undefined): string | undefined {
  return typeof value === 'string' ? scrubLearningText(value) : undefined;
}

function scrubNullableText<T extends string>(value: T | string | null | undefined): string | null | undefined {
  return typeof value === 'string' ? scrubLearningText(value) : value;
}

function scrubStringList(values: readonly string[] | undefined): string[] | undefined {
  return Array.isArray(values) ? values.map(scrubLearningText) : undefined;
}

function copyDefined<T, K extends keyof T>(source: T, target: T, keys: readonly K[]): void {
  for (const key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

function scrubStringFields<K extends string>(
  source: Partial<Record<K, string | undefined>>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') out[key] = scrubLearningText(value);
  }
  return out;
}

const PROMPT_ROLE_LOOKUP = enumLookup<NonNullable<PromptContextSummary['role']>>([
  'planner', 'executor', 'synthesizer', 'judge',
]);
const PROMPT_LAYER_LOOKUP = enumLookup<NonNullable<PromptContextSummary['layersIncluded']>[number]>([
  'base', 'tool', 'output', 'role', 'memory',
]);
const RETRIEVAL_SOURCE_LOOKUP = enumLookup<NonNullable<RetrievalContextSummary['source']>>([
  'genome', 'playbook', 'local-context', 'repo-map', 'localize',
]);
const COMPRESSION_SOURCE_LOOKUP = enumLookup<NonNullable<CompressionContextSummary['source']>>([
  'prompt-budget', 'playbook', 'local-context', 'reflection',
]);
const COMPRESSION_STRATEGY_LOOKUP = enumLookup<NonNullable<CompressionContextSummary['strategy']>>([
  'truncate', 'drop-layer', 'synthesize', 'fallback-summary',
]);
const AGENT_ACTION_STOP_REASON_LOOKUP = enumLookup<AgentActionSourceQuality['stopReasons'][number]>([
  'event-limit', 'file-limit', 'byte-limit', 'row-limit', 'io-error',
]);
const RUN_ACTION_COUNT_KEYS: readonly (keyof RunActionCounts)[] = [
  'sandboxCreated', 'spawnAttempts', 'transientRetries', 'proposalCaptureAttempts',
  'completenessGateRuns', 'verifyRepairAttempts', 'modelSteps', 'toolSteps', 'totalSteps',
  'diffFiles', 'diffLines', 'proposalCreated', 'proposalBlocked', 'proposalDisabled',
];
const PROMPT_SCALAR_KEYS = [
  'contextWindowTokens', 'providerPromptTokens', 'estimatedPromptTokens', 'promptCharCap',
  'assembledSystemChars', 'promptBudgetRatio', 'contextWindowRatio', 'toolCount', 'cacheHit',
] as const satisfies readonly (keyof PromptContextSummary)[];
const RETRIEVAL_SCALAR_KEYS = [
  'requestedLimit', 'corpusEntries', 'candidateCount', 'injectedHitCount',
  'limitHitRate', 'candidateHitRate', 'topScore', 'injectedChars',
] as const satisfies readonly (keyof RetrievalContextSummary)[];
const COMPRESSION_SCALAR_KEYS = [
  'inputChars', 'outputChars', 'maxChars', 'droppedChars', 'compressionRatio', 'truncated',
] as const satisfies readonly (keyof CompressionContextSummary)[];
const RUN_SUMMARY_SCALAR_KEYS = [
  'proposalCreated', 'diffFiles', 'diffLines', 'tokensIn', 'tokensOut', 'costUsd', 'durationMs', 'cacheHit',
] as const satisfies readonly (keyof RunEventSummary)[];
const TIMELINE_STRING_KEYS = [
  'action', 'actor', 'carrierKind', 'attemptId', 'proposalId', 'runId', 'trajectoryId',
  'repo', 'itemId', 'reason', 'assignedBy', 'routeReason', 'learningSource', 'labelBasis',
  'routerPolicyVersion', 'learningEpoch',
] as const;

function sanitizeRouteSnapshot(snapshot: RouteSnapshot): RouteSnapshot {
  const backend = scrubNullableText(snapshot.backend);
  const tier = scrubNullableText(snapshot.tier);
  const model = scrubNullableText(snapshot.model);
  const selectedSkillIds = scrubStringList(snapshot.selectedSkillIds);
  const skillMode = snapshot.skillMode === 'shadow' || snapshot.skillMode === 'active' || snapshot.skillMode === 'disabled'
    ? snapshot.skillMode
    : undefined;
  const promptVariant = snapshot.promptVariant && (snapshot.promptVariant.mode === 'promoted' || snapshot.promptVariant.mode === 'ab')
    ? {
        arm: scrubLearningText(snapshot.promptVariant.arm),
        classId: scrubLearningText(snapshot.promptVariant.classId),
        mode: snapshot.promptVariant.mode,
      }
    : undefined;
  return {
    ...scrubStringFields(snapshot, ['assignedBy', 'reason', 'routerPolicyVersion', 'skillPolicyVersion']),
    ...(backend !== undefined ? { backend } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(selectedSkillIds !== undefined ? { selectedSkillIds } : {}),
    ...(skillMode !== undefined ? { skillMode } : {}),
    ...(promptVariant !== undefined ? { promptVariant } : {}),
  };
}

function sanitizePromptContextSummary(prompt: PromptContextSummary): PromptContextSummary {
  const role = PROMPT_ROLE_LOOKUP.get(prompt.role);
  const profileId = scrubOptionalText(prompt.profileId);
  const layersIncluded = Array.isArray(prompt.layersIncluded)
    ? prompt.layersIncluded.flatMap((layer) => {
        const matched = PROMPT_LAYER_LOOKUP.get(layer);
        return matched !== undefined ? [matched] : [];
      })
    : undefined;
  const out: PromptContextSummary = {
    ...(role !== undefined ? { role } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    ...(layersIncluded !== undefined ? { layersIncluded } : {}),
  };
  copyDefined(prompt, out, PROMPT_SCALAR_KEYS);
  return out;
}

function sanitizeRetrievalContextSummary(retrieval: RetrievalContextSummary): RetrievalContextSummary {
  const source = RETRIEVAL_SOURCE_LOOKUP.get(retrieval.source);
  const methodCounts = retrieval.methodCounts
    ? {
        ...(retrieval.methodCounts.keyword !== undefined ? { keyword: retrieval.methodCounts.keyword } : {}),
        ...(retrieval.methodCounts.embedding !== undefined ? { embedding: retrieval.methodCounts.embedding } : {}),
      }
    : undefined;
  const out: RetrievalContextSummary = {
    ...(source !== undefined ? { source } : {}),
    hitCount: retrieval.hitCount,
    ...(methodCounts !== undefined ? { methodCounts } : {}),
  };
  copyDefined(retrieval, out, RETRIEVAL_SCALAR_KEYS);
  return out;
}

function sanitizeCompressionContextSummary(compression: CompressionContextSummary): CompressionContextSummary {
  const source = COMPRESSION_SOURCE_LOOKUP.get(compression.source);
  const strategy = COMPRESSION_STRATEGY_LOOKUP.get(compression.strategy);
  const droppedLayers = scrubStringList(compression.droppedLayers);
  const out: CompressionContextSummary = {
    ...(source !== undefined ? { source } : {}),
    ...(strategy !== undefined ? { strategy } : {}),
    ...(droppedLayers !== undefined ? { droppedLayers } : {}),
  };
  copyDefined(compression, out, COMPRESSION_SCALAR_KEYS);
  return out;
}

function sanitizeRunContextSummary(context: RunContextSummary): RunContextSummary {
  return {
    ...(context.prompt !== undefined ? { prompt: sanitizePromptContextSummary(context.prompt) } : {}),
    ...(context.retrieval !== undefined ? { retrieval: sanitizeRetrievalContextSummary(context.retrieval) } : {}),
    ...(context.compression !== undefined ? { compression: sanitizeCompressionContextSummary(context.compression) } : {}),
  };
}

function sanitizeRunTokenEvidence(evidence: RunTokenEvidence): RunTokenEvidence {
  return {
    schemaVersion: 1,
    scope: 'recorded-model-requests',
    input: {
      reported: evidence.input.reported,
      estimated: evidence.input.estimated,
      reserved: evidence.input.reserved,
      unknown: evidence.input.unknown,
    },
    output: {
      reported: evidence.output.reported,
      estimated: evidence.output.estimated,
      reserved: evidence.output.reserved,
      unknown: evidence.output.unknown,
    },
    requests: {
      reported: evidence.requests.reported,
      estimated: evidence.requests.estimated,
      reserved: evidence.requests.reserved,
      unknown: evidence.requests.unknown,
      noContact: evidence.requests.noContact,
    },
    unclassified: evidence.unclassified,
  };
}

function sanitizeRunActionCounts(counts: RunActionCounts): RunActionCounts {
  const out: RunActionCounts = {};
  copyDefined(counts, out, RUN_ACTION_COUNT_KEYS);
  return out;
}

function sanitizeRunEventSummary(summary: RunEventSummary): RunEventSummary {
  const out: RunEventSummary = {
    ...scrubStringFields(summary, ['runId', 'status', 'outcome', 'proposalId']),
    ...(summary.contextSummary !== undefined ? { contextSummary: sanitizeRunContextSummary(summary.contextSummary) } : {}),
    ...(summary.tokenEvidence !== undefined ? { tokenEvidence: sanitizeRunTokenEvidence(summary.tokenEvidence) } : {}),
    ...(summary.actionCounts !== undefined ? { actionCounts: sanitizeRunActionCounts(summary.actionCounts) } : {}),
  };
  copyDefined(summary, out, RUN_SUMMARY_SCALAR_KEYS);
  return out;
}

function sanitizeEvidenceOutcome(outcome: EvidenceOutcomeSummary): EvidenceOutcomeSummary {
  const out: EvidenceOutcomeSummary = {
    ...scrubStringFields(outcome, ['target', 'trustBasis', 'riskClass', 'policyAction', 'policyTier']),
  };
  copyDefined(outcome, out, ['verificationPassed', 'policyAllowed', 'gateCount']);
  return out;
}

function sanitizeTimelineEvent(
  event: TrajectoryTimelineEvent,
  semanticEvents: OutcomeRecordDecision['semanticEvents'] | undefined,
  workTransitions: AgentWorkTransitionV1[] | undefined,
): TrajectoryTimelineEvent {
  const backend = scrubNullableText(event.backend);
  const tier = scrubNullableText(event.tier);
  const model = scrubNullableText(event.model);
  const evidence = event.evidence
    ? {
        ...scrubStringFields(event.evidence, ['baseBranch', 'baseHead', 'diffHash', 'verifiedAt', 'source']),
        target: scrubLearningText(event.evidence.target),
        trustBasis: scrubLearningText(event.evidence.trustBasis),
        riskClass: scrubLearningText(event.evidence.riskClass),
        verificationPassed: event.evidence.verificationPassed,
        commandKinds: event.evidence.commandKinds.map(scrubLearningText),
        ...(event.evidence.policyAllowed !== undefined ? { policyAllowed: event.evidence.policyAllowed } : {}),
      }
    : undefined;
  const postMergeEvidence = event.postMergeEvidence
    ? {
        basis: scrubLearningText(event.postMergeEvidence.basis),
        confidence: event.postMergeEvidence.confidence,
        ...(event.postMergeEvidence.candidateCount !== undefined
          ? { candidateCount: event.postMergeEvidence.candidateCount }
          : {}),
        ...(event.postMergeEvidence.commandKinds !== undefined
          ? { commandKinds: event.postMergeEvidence.commandKinds.map(scrubLearningText) }
          : {}),
      }
    : undefined;
  const proposal = event.proposal
    ? {
        ...scrubStringFields(event.proposal, ['riskClass', 'diffHash']),
        status: scrubLearningText(event.proposal.status),
        origin: scrubLearningText(event.proposal.origin),
        kind: scrubLearningText(event.proposal.kind),
        title: scrubLearningText(event.proposal.title),
        ...(event.proposal.verifyPassed !== undefined ? { verifyPassed: event.proposal.verifyPassed } : {}),
      }
    : undefined;
  return {
    ...scrubStringFields(event, TIMELINE_STRING_KEYS),
    ts: scrubLearningText(event.ts),
    kind: event.kind,
    outcome: scrubLearningText(event.outcome),
    ...(event.source !== undefined ? { source: event.source } : {}),
    ...(backend !== undefined ? { backend } : {}),
    ...(tier !== undefined ? { tier } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(event.routeSnapshot !== undefined ? { routeSnapshot: sanitizeRouteSnapshot(event.routeSnapshot) } : {}),
    ...(event.runEventSummary !== undefined ? { runEventSummary: sanitizeRunEventSummary(event.runEventSummary) } : {}),
    ...(event.evidenceOutcome !== undefined ? { evidenceOutcome: sanitizeEvidenceOutcome(event.evidenceOutcome) } : {}),
    ...(semanticEvents ? { semanticEvents: semanticEvents.map((semanticEvent) => ({ ...semanticEvent })) } : {}),
    ...(workTransitions
      ? { workTransitions: workTransitions.map((transition) => ({ ...transition })) }
      : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(postMergeEvidence !== undefined ? { postMergeEvidence } : {}),
    ...(proposal !== undefined ? { proposal } : {}),
  };
}

function parseTraceReadQuality(value: unknown): TrajectoryTraceReadQuality | undefined {
  if (!isRecord(value) || !isAutonomySourceState(value['sourceState']) || typeof value['complete'] !== 'boolean') {
    return undefined;
  }
  return { sourceState: value['sourceState'], complete: value['complete'] };
}

function parseAgentActionSourceQuality(value: unknown): AgentActionSourceQuality | undefined {
  if (!isRecord(value) || !isAutonomySourceState(value['sourceState']) || typeof value['complete'] !== 'boolean') {
    return undefined;
  }
  return {
    sourceState: value['sourceState'],
    sourcePresent: typeof value['sourcePresent'] === 'boolean'
      ? value['sourcePresent']
      : value['sourceState'] !== 'missing',
    complete: value['complete'],
    stopReasons: parseStopReasons(value['stopReasons'], AGENT_ACTION_STOP_REASON_LOOKUP),
    filesRead: isFiniteNumber(value['filesRead']) ? value['filesRead'] : 0,
    bytesRead: isFiniteNumber(value['bytesRead']) ? value['bytesRead'] : 0,
    rowsScanned: isFiniteNumber(value['rowsScanned']) ? value['rowsScanned'] : 0,
    invalidRows: isFiniteNumber(value['invalidRows']) ? value['invalidRows'] : 0,
    ...(isFiniteNumber(value['semanticRejectedRows'])
      ? { semanticRejectedRows: value['semanticRejectedRows'] }
      : {}),
    ...(isFiniteNumber(value['workTransitionRejectedRows'])
      ? { workTransitionRejectedRows: value['workTransitionRejectedRows'] }
      : {}),
    unreadableFiles: isFiniteNumber(value['unreadableFiles']) ? value['unreadableFiles'] : 0,
  };
}

function bounded(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const scrubbed = scrubLearningText(value).replace(/\s+/g, ' ').trim();
  if (!scrubbed) return fallback;
  return scrubbed.length > max ? `${scrubbed.slice(0, max - 3)}...` : scrubbed;
}

function eventMs(ts: string | undefined): number {
  return parseEventMs(ts) ?? 0;
}

function postMergeObservedInWindow(observedAt: string, sinceMs: number, asOfMs: number): boolean {
  const observedMs = Date.parse(observedAt);
  return observedMs >= sinceMs && observedMs <= asOfMs;
}

function firstTime(...values: Array<string | undefined>): string {
  let oldestMs = Number.POSITIVE_INFINITY;
  let oldest = '';
  for (const value of values) {
    const ms = eventMs(value);
    if (ms > 0 && ms < oldestMs) {
      oldestMs = ms;
      oldest = value ?? '';
    }
  }
  return oldest || new Date(0).toISOString();
}

function cleanId(value: unknown, max = 240): string | undefined {
  const text = bounded(value, max);
  return text || undefined;
}

function alias(namespace: string, value: string | undefined): string | undefined {
  return value ? `${namespace}:${value}` : undefined;
}

function aliasesFromIds(input: {
  attemptId?: string;
  trajectoryId?: string;
  runId?: string;
  proposalId?: string;
}): string[] {
  return [
    alias('attempt', input.attemptId),
    !isDerivedWorkTrajectory(input.trajectoryId) ? alias('trajectory', input.trajectoryId) : undefined,
    alias('run', input.runId),
    alias('proposal', input.proposalId),
  ].filter((value): value is string => Boolean(value));
}

function emptySkillObservationCounts(): SkillObservationCounts {
  return {
    joined: 0,
    unjoined: 0,
    conflicting: 0,
    modeCounts: { shadow: 0, active: 0, disabled: 0 },
    stageCounts: { selected: 0, injected: 0, applied: 0, outcome: 0 },
  };
}

function skillSelectionIdentity(event: SkillUseEvent): string {
  return JSON.stringify([
    event.runId ?? '',
    event.stage,
    event.skillId,
    event.skillRevision,
    event.contentHash ?? '',
    event.skillPolicyVersion ?? '',
  ]);
}

function fallbackTrajectoryKey(input: {
  ts?: string;
  repo?: string;
  itemId?: string;
  runId?: string;
  proposalId?: string;
  outcome?: string;
  backend?: string | null;
}): string {
  const hash = createHash('sha256')
    .update([
      input.ts ?? '',
      input.repo ?? '',
      input.itemId ?? '',
      input.runId ?? '',
      input.proposalId ?? '',
      input.outcome ?? '',
      input.backend ?? '',
    ].join('\0'))
    .digest('hex')
    .slice(0, 16);
  return `attempt:${hash}`;
}

function timelineRank(kind: TrajectoryTimelineKind): number {
  switch (kind) {
    case 'dispatch': return 10;
    case 'proposal': return 20;
    case 'evidence': return 30;
    case 'decision': return 40;
    case 'post-merge': return 50;
    case 'agent-action': return 60;
  }
}

function betterTerminalOutcome(
  current: TrajectoryTerminalOutcome,
  next: TrajectoryTerminalOutcome,
): TrajectoryTerminalOutcome {
  const rank: Record<TrajectoryTerminalOutcome, number> = {
    unknown: 0,
    cancelled: 1,
    pending: 2,
    failed: 3,
    'no-proposal': 4,
    handoff: 5,
    rejected: 6,
    merged: 7,
  };
  return rank[next] >= rank[current] ? next : current;
}

function betterRealizedOutcome(
  current: TrajectoryRealizedOutcome | undefined,
  next: TrajectoryRealizedOutcome,
): TrajectoryRealizedOutcome {
  const rank: Record<TrajectoryRealizedOutcome, number> = {
    'followed-up': 1,
    regressed: 2,
    reverted: 3,
  };
  return current === undefined || rank[next] >= rank[current] ? next : current;
}

function trajectoryRef(record: TrajectoryRecord): string {
  return `trajectory:${createHash('sha256').update(record.id).digest('hex').slice(0, 12)}`;
}

const TRACE_ENGINE_IDS = enumLookup<EngineId>([
  'builtin', 'local-coder', 'ashlrcode', 'aw', 'claude', 'codex', 'hermes', 'kimi', 'nim', 'opencode', 'meta-muse', 'grok',
]);
const TRACE_TIERS = enumLookup<EngineTier>(['local', 'mid', 'frontier']);
const TRACE_COMMAND_KINDS = enumLookup<TraceCommandKind>([
  'typecheck', 'lint', 'test', 'build', 'security',
]);
const TRACE_ACTIONS = enumLookup<TraceAction>([
  'created', 'verified', 'merged', 'rejected', 'handoff', 'escalated',
]);
const TRACE_LABEL_BASES = enumLookup<TraceLabelBasis>([
  'proposal-status', 'dispatch-outcome', 'judge-verdict', 'merge-gate', 'autonomy-policy', 'evidence-policy', 'manual-decision', 'unknown',
]);
const TRACE_LEARNING_SOURCES = enumLookup<TraceLearningSource>([
  'proposal', 'decision-ledger', 'daemon-dispatch', 'agent-action', 'autonomy-evidence', 'outcome-record', 'worked-ledger', 'unknown',
]);
const TRACE_TERMINAL_OUTCOMES = enumLookup<TrajectoryTerminalOutcome>([
  'merged', 'rejected', 'handoff', 'pending', 'no-proposal', 'cancelled', 'failed', 'unknown',
]);
const TRACE_POLICY_VERSIONS = new Set(['fleet-router-v1']);
const TRAJECTORY_COVERAGE_KEYS: readonly (keyof TrajectoryRecordCoverage)[] = [
  'dispatch', 'proposal', 'evidence', 'decision', 'agentAction', 'skillUse',
];
const SKILL_USE_MODES: readonly SkillUseMode[] = ['shadow', 'active', 'disabled'];
const SKILL_USE_STAGES: readonly SkillUseStage[] = ['selected', 'injected', 'applied', 'outcome'];

function traceTimestamp(value: unknown): string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : 'unknown';
}

function traceEngine(value: unknown): EngineId | undefined {
  return TRACE_ENGINE_IDS.get(value);
}

function traceTier(value: unknown): EngineTier | undefined {
  return TRACE_TIERS.get(value);
}

function traceModelFamily(value: unknown): TraceModelFamily | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  if (/(^|[/:._-])codex([/:._-]|$)|\bgpt[- ]?\d|\bopenai\b/.test(normalized)) return 'codex';
  if (/(^|[/:._-])claude([/:._-]|$)|\banthropic\b/.test(normalized)) return 'claude';
  if (/(^|[/:._-])kimi([/:._-]|$)|\bmoonshot\b/.test(normalized)) return 'kimi';
  if (/(^|[/:._-])(local|ollama|qwen|llama|deepseek|nim|builtin|ashlrcode|aw|hermes|opencode|grok)([/:._-]|$)/.test(normalized)) return 'local';
  return 'other';
}

function tracePolicyVersion(value: unknown): string | undefined {
  return typeof value === 'string' && TRACE_POLICY_VERSIONS.has(value) ? value : undefined;
}

function traceLearningEpoch(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

function traceOutcome(event: TrajectoryTimelineEvent): TrajectoryTraceEvent['outcome'] {
  const terminalOutcome = TRACE_TERMINAL_OUTCOMES.get(event.outcome);
  if (terminalOutcome !== undefined) return terminalOutcome;
  if (event.outcome === 'passed' || event.outcome === 'failed') return event.outcome;
  if (event.evidence?.verificationPassed === true || event.evidenceOutcome?.verificationPassed === true) return 'passed';
  if (event.evidence?.verificationPassed === false || event.evidenceOutcome?.verificationPassed === false) return 'failed';
  return 'unknown';
}

function traceEvidence(event: TrajectoryTimelineEvent): TrajectoryTraceEvent['evidence'] | undefined {
  const commandKinds = [
    ...(event.evidence?.commandKinds ?? []),
    ...(event.postMergeEvidence?.commandKinds ?? []),
  ].flatMap((kind) => {
    const matched = TRACE_COMMAND_KINDS.get(kind);
    return matched !== undefined ? [matched] : [];
  });
  const verification = event.evidence?.verificationPassed ?? event.evidenceOutcome?.verificationPassed;
  const trustBasis = event.evidence?.trustBasis ?? event.evidenceOutcome?.trustBasis;
  const trust = trustBasis === 'evidence'
    ? 'signed'
    : trustBasis === 'verification'
      ? 'deterministic'
      : trustBasis === 'tier'
        ? 'heuristic'
        : 'unknown';
  if (verification === undefined && commandKinds.length === 0 && trust === 'unknown') return undefined;
  return {
    state: verification === true ? 'passed' : verification === false ? 'failed' : 'unknown',
    trust,
    commandKinds: [...new Set(commandKinds)],
  };
}

function isNoProposalDispatchOutcome(outcome: string): boolean {
  return outcome === 'empty-diff' || outcome === 'proposal-disabled';
}

function terminalNoProposalSummary(
  summary: RunEventSummary | undefined,
  runId: string,
  outcome: string,
): boolean {
  if (
    !summary ||
    summary.runId !== runId ||
    summary.outcome !== outcome ||
    summary.proposalCreated !== false ||
    summary.proposalId !== undefined
  ) return false;
  return outcome === 'empty-diff'
    ? summary.status === 'done'
    : summary.status === 'done' || summary.status === 'failed' || summary.status === 'aborted';
}

interface NoProposalTerminalEnvelope {
  attemptId: string;
  repo?: string;
  itemId?: string;
  source?: WorkSource;
  proposalId?: string;
  trajectoryId: string;
  runId: string;
  backend?: EngineId | string | null;
  tier?: EngineTier | string | null;
  model?: string | null;
  assignedBy?: string;
  routeReason?: string;
  routeSnapshot?: RouteSnapshot;
  routerPolicyVersion?: string;
  learningEpoch?: string;
  outcome: string;
  runEventSummary: RunEventSummary;
}

function causalRouteMetadataCoherent(event: TrajectoryTimelineEvent): boolean {
  const route = event.routeSnapshot;
  if (!route) return true;
  return (route.backend === undefined || event.backend === undefined || route.backend === event.backend) &&
    (route.tier === undefined || event.tier === undefined || route.tier === event.tier) &&
    (route.model === undefined || event.model === undefined || route.model === event.model) &&
    (route.routerPolicyVersion === undefined || event.routerPolicyVersion === undefined ||
      route.routerPolicyVersion === event.routerPolicyVersion);
}

function noProposalTerminalEnvelope(
  dispatch: TrajectoryTimelineEvent,
): NoProposalTerminalEnvelope | undefined {
  if (
    dispatch.kind !== 'dispatch' ||
    !isOuterAttemptIdentity(dispatch.attemptId) ||
    dispatch.trajectoryId !== `run:${dispatch.attemptId}` ||
    dispatch.runId === undefined ||
    !isNoProposalDispatchOutcome(dispatch.outcome) ||
    !causalRouteMetadataCoherent(dispatch) ||
    !terminalNoProposalSummary(dispatch.runEventSummary, dispatch.runId, dispatch.outcome)
  ) return undefined;
  return {
    attemptId: dispatch.attemptId,
    repo: dispatch.repo,
    itemId: dispatch.itemId,
    source: dispatch.source,
    proposalId: dispatch.proposalId,
    trajectoryId: dispatch.trajectoryId,
    runId: dispatch.runId,
    backend: dispatch.backend,
    tier: dispatch.tier,
    model: dispatch.model,
    assignedBy: dispatch.assignedBy,
    routeReason: dispatch.routeReason,
    routeSnapshot: dispatch.routeSnapshot,
    routerPolicyVersion: dispatch.routerPolicyVersion,
    learningEpoch: dispatch.learningEpoch,
    outcome: dispatch.outcome,
    runEventSummary: dispatch.runEventSummary!,
  };
}

function noProposalActionMatchesAuthority(
  action: TrajectoryTimelineEvent,
  authority: NoProposalTerminalEnvelope,
): boolean {
  return action.actor === 'daemon' &&
    action.carrierKind === 'dispatch' &&
    action.action === 'daemon:dispatch' &&
    action.outcome === 'no-proposal' &&
    action.repo === authority.repo &&
    action.itemId === authority.itemId &&
    action.source === authority.source &&
    action.proposalId === authority.proposalId &&
    action.trajectoryId === authority.trajectoryId &&
    action.runId === authority.runId &&
    action.backend === authority.backend &&
    action.tier === authority.tier &&
    action.model === authority.model &&
    isDeepStrictEqual(action.routeSnapshot, authority.routeSnapshot) &&
    action.routerPolicyVersion === authority.routerPolicyVersion &&
    action.learningEpoch === authority.learningEpoch &&
    causalRouteMetadataCoherent(action) &&
    terminalNoProposalSummary(action.runEventSummary, authority.runId, authority.outcome) &&
    isDeepStrictEqual(action.runEventSummary, authority.runEventSummary);
}

function isTerminalDispatchCarrier(event: TrajectoryTimelineEvent): boolean {
  return event.kind === 'agent-action' && (
    event.outcome === 'no-proposal' ||
    event.carrierKind === 'dispatch' ||
    event.action === 'daemon:dispatch'
  );
}

function hasExactNoProposalTerminalAction(record: TrajectoryRecord): boolean {
  const dispatches = record.timeline.filter((event) => event.kind === 'dispatch');
  const authority = dispatches.length > 0
    ? noProposalTerminalEnvelope(dispatches[0]!)
    : undefined;
  if (!authority) return false;
  if (!dispatches.every((dispatch) => {
    const candidate = noProposalTerminalEnvelope(dispatch);
    return candidate !== undefined && isDeepStrictEqual(candidate, authority);
  })) return false;

  const terminalActions = record.timeline.filter(isTerminalDispatchCarrier);
  return terminalActions.length > 0 &&
    terminalActions.every((action) => noProposalActionMatchesAuthority(action, authority));
}

function traceSourceState(record: TrajectoryRecord): TrajectoryTrace['sourceState'] {
  if (record.terminalCarrierConflict) return 'incomplete';
  const qualities = [record.decisionSourceQuality, record.agentActionSourceQuality];
  if (qualities.some((quality) => quality?.sourceState === 'degraded')) return 'degraded';
  if (qualities.some((quality) => quality && (quality.sourceState === 'missing' || !quality.complete))) return 'incomplete';
  if (record.terminalOutcome === 'no-proposal') {
    return record.coverage.dispatch && record.coverage.agentAction && hasExactNoProposalTerminalAction(record)
      ? 'complete'
      : 'incomplete';
  }
  return record.coverage.dispatch && record.coverage.proposal && record.coverage.evidence && record.coverage.decision && record.coverage.agentAction
    ? 'complete'
    : 'incomplete';
}

/**
 * The learning-eligibility source state summarizeTrajectoryLearning gates
 * its outcome tallies on, exported so evidence folds outside the status
 * report (the prompt-arm eval dataset) count exactly the population the
 * learning metrics do — 'complete' records only, never a degraded or
 * incomplete join passed off as outcome evidence.
 */
export function learningEligibilitySourceState(record: TrajectoryRecord): TrajectoryTrace['sourceState'] {
  if (record.terminalOutcome === 'no-proposal') return traceSourceState(record);
  if (record.terminalCarrierConflict) return 'incomplete';

  const quality = record.decisionSourceQuality;
  if (quality?.sourceState === 'degraded') return 'degraded';
  if (quality && quality.sourceState !== 'missing' && !quality.complete) {
    return 'incomplete';
  }

  return record.coverage.dispatch && record.coverage.proposal
    ? 'complete'
    : 'incomplete';
}

function projectTrajectoryEvent(event: TrajectoryTimelineEvent): TrajectoryTraceEvent {
  const backend = traceEngine(event.backend ?? event.routeSnapshot?.backend);
  const tier = traceTier(event.tier ?? event.routeSnapshot?.tier);
  const modelFamily = traceModelFamily(event.model ?? event.routeSnapshot?.model);
  const policyVersion = tracePolicyVersion(event.routerPolicyVersion ?? event.routeSnapshot?.routerPolicyVersion);
  const learningEpoch = traceLearningEpoch(event.learningEpoch);
  const route = {
    ...(backend ? { backend } : {}),
    ...(tier ? { tier } : {}),
    ...(modelFamily ? { modelFamily } : {}),
    ...(policyVersion ? { policyVersion } : {}),
    ...(learningEpoch ? { learningEpoch } : {}),
  };
  const evidence = traceEvidence(event);
  const action = TRACE_ACTIONS.get(event.action);
  const labelBasis = TRACE_LABEL_BASES.get(event.labelBasis) ?? (event.labelBasis ? 'unknown' : undefined);
  const learningSource = TRACE_LEARNING_SOURCES.get(event.learningSource) ?? (event.learningSource ? 'unknown' : undefined);
  return {
    ts: traceTimestamp(event.ts),
    kind: event.kind,
    outcome: traceOutcome(event),
    ...(action ? { action } : {}),
    ...(Object.keys(route).length > 0 ? { route } : {}),
    ...(evidence ? { evidence } : {}),
    ...(labelBasis ? { labelBasis } : {}),
    ...(learningSource ? { learningSource } : {}),
  };
}

function projectTrajectoryEvents(
  timeline: readonly TrajectoryTimelineEvent[],
): Pick<TrajectoryTrace, 'eventState' | 'events'> {
  const ordered = [...timeline]
    .sort((left, right) => eventMs(left.ts) - eventMs(right.ts) || timelineRank(left.kind) - timelineRank(right.kind));
  if (ordered.length <= MAX_TRACE_EVENTS) {
    return { eventState: 'complete', events: ordered.map(projectTrajectoryEvent) };
  }

  // Preserve both causal boundaries and the newest observation of each
  // lifecycle stage. Fill any remaining capacity from the newest events, then
  // restore chronological display order. The public surface stays bounded.
  const retained = new Set<number>([0, ordered.length - 1]);
  const latestByKind = new Map<TrajectoryTimelineKind, number>();
  for (let index = 0; index < ordered.length; index++) {
    latestByKind.set(ordered[index]!.kind, index);
  }
  for (const index of latestByKind.values()) retained.add(index);
  for (let index = ordered.length - 1; retained.size < MAX_TRACE_EVENTS && index >= 0; index--) {
    retained.add(index);
  }
  const events = [...retained]
    .sort((left, right) => left - right)
    .slice(0, MAX_TRACE_EVENTS)
    .map((index) => projectTrajectoryEvent(ordered[index]!));
  return { eventState: 'sampled', events };
}

function projectTrajectoryTraces(records: TrajectoryRecord[]): TrajectoryTraceSummary {
  const state = dispatchTraceReadStateByRecords.get(records) ?? 'available';
  // A partial dispatch ledger cannot establish a reliable route-to-outcome
  // population. Preserve the health truth, but do not publish partial traces.
  if (state !== 'available') return { state, records: [] };
  const projected = records
    .filter((record) => record.coverage.dispatch)
    .sort((left, right) => eventMs(right.latestAt) - eventMs(left.latestAt) || trajectoryRef(left).localeCompare(trajectoryRef(right)))
    .slice(0, 5)
    .map((record): TrajectoryTrace => {
      const projectedEvents = projectTrajectoryEvents(record.timeline);
      return {
        ref: trajectoryRef(record),
        latestAt: traceTimestamp(record.latestAt),
        terminalOutcome: record.terminalOutcome,
        ...(record.realizedOutcome ? { realizedOutcome: record.realizedOutcome } : {}),
        coverage: (({ skillUse: _skillUse, ...coverage }) => coverage)(record.coverage),
        sourceState: traceSourceState(record),
        ...projectedEvents,
      };
    });
  return { state: 'available', records: projected };
}

function traceReadState(quality: TrajectoryTraceReadQuality | undefined): TrajectoryTraceSummary['state'] {
  if (!quality) return 'available';
  if (quality.sourceState === 'missing') return 'unavailable';
  return quality.sourceState === 'healthy' && quality.complete ? 'available' : 'degraded';
}

function failedTraceRead(): TrajectoryTraceReadQuality {
  return { sourceState: 'degraded', complete: false };
}

function combinedTraceReadState(...qualities: Array<TrajectoryTraceReadQuality | undefined>): TrajectoryTraceSummary['state'] {
  const states = qualities.map(traceReadState);
  if (states.includes('degraded')) return 'degraded';
  return states.includes('unavailable') ? 'unavailable' : 'available';
}

function generatedRepairRouteReason(value: unknown): GeneratedRepairRouteReason {
  switch (value) {
    case 'feasible':
    case 'provenance-unavailable':
    case 'lifecycle-unavailable':
    case 'editing-backend-unavailable':
    case 'same-tier-backend-unavailable':
    case 'same-tier-alternative-unavailable':
    case 'inspection-unavailable':
    case 'route-capacity-unavailable':
      return value;
    default:
      return 'inspection-unavailable';
  }
}

function emptyRouteReasonCounts(): Record<GeneratedRepairRouteReason, number> {
  return {
    feasible: 0,
    'provenance-unavailable': 0,
    'lifecycle-unavailable': 0,
    'editing-backend-unavailable': 0,
    'same-tier-backend-unavailable': 0,
    'same-tier-alternative-unavailable': 0,
    'inspection-unavailable': 0,
    'route-capacity-unavailable': 0,
  };
}

function isActionOnlyPreclaimRoute(record: TrajectoryRecord): boolean {
  return !record.coverage.dispatch &&
    record.coverage.agentAction &&
    record.labelBasis === 'preclaim-route-feasibility' &&
    record.routeSnapshot?.assignedBy === 'preclaim-route-inspection';
}

function decisionTerminalOutcome(
  action: OutcomeRecordDecision['action'],
  realizedMerge: boolean,
): TrajectoryTerminalOutcome | null {
  if (action === 'merged') return realizedMerge ? 'merged' : null;
  if (action === 'rejected') return 'rejected';
  if (action === 'handoff') return 'handoff';
  if (action === 'escalated') return 'pending';
  return null;
}

function dispatchTerminalOutcome(event: DispatchProductionEvent): TrajectoryTerminalOutcome {
  if (event.proposalCreated) return 'pending';
  const classification = classifyProductionAttemptForLearningWithLabel({
    outcome: event.outcome,
    proposalCreated: event.proposalCreated,
    actionCounts: event.runEventSummary?.actionCounts,
    reason: event.reason ?? event.routeReason,
    itemId: event.itemId,
    title: event.title,
    source: event.source,
  }, currentAuthoritativeDispatchProductionLearningLabel(event));
  if (classification.kind === 'cancelled') return 'cancelled';
  if (event.outcome === 'empty-diff' || event.outcome === 'proposal-disabled') return 'no-proposal';
  if (
    event.outcome === 'engine-failed' ||
    event.outcome === 'sandbox-failed' ||
    event.outcome === 'gate-blocked' ||
    event.outcome === 'proposal-capture-error'
  ) return 'failed';
  return 'unknown';
}

function outcomeProposalTerminal(status: string, realizedMerge: boolean): TrajectoryTerminalOutcome {
  if (status === 'applied') return realizedMerge ? 'merged' : 'unknown';
  if (status === 'rejected') return 'rejected';
  if (status === 'pending') return 'pending';
  return 'unknown';
}

function makeRecord(id: string, key: string, ts: string): MutableTrajectoryRecord {
  return {
    version: 1,
    id,
    key,
    startedAt: ts,
    latestAt: ts,
    terminalOutcome: 'unknown',
    coverage: {
      dispatch: false,
      proposal: false,
      evidence: false,
      decision: false,
      agentAction: false,
      skillUse: false,
    },
    aliases: new Set([key]),
    timeline: [],
  };
}

function findOrCreateRecord(
  records: Map<string, MutableTrajectoryRecord>,
  aliasToRecord: Map<string, string>,
  aliases: string[],
  fallbackKey: string,
  ts: string,
  onConflict?: (records: MutableTrajectoryRecord[]) => void,
): MutableTrajectoryRecord | undefined {
  const existingIds = new Set(
    aliases
      .map((candidate) => aliasToRecord.get(candidate))
      .filter((recordId): recordId is string => Boolean(recordId)),
  );
  // A bridge across established trajectories is contradictory evidence. Keep
  // both mappings intact so later joins can detect and quarantine the conflict.
  if (existingIds.size > 1) {
    onConflict?.(
      [...existingIds]
        .map((recordId) => records.get(recordId))
        .filter((record): record is MutableTrajectoryRecord => record !== undefined),
    );
    return undefined;
  }
  const [existingId] = existingIds;
  const id = existingId ?? (aliases[0] ?? fallbackKey);
  let record = records.get(id);
  if (!record) {
    record = makeRecord(id, aliases[0] ?? fallbackKey, ts);
    records.set(id, record);
  }
  const candidates = aliases.length > 0 ? aliases : [fallbackKey];
  for (const candidate of candidates) {
    record.aliases.add(candidate);
    aliasToRecord.set(candidate, record.id);
  }
  return record;
}

function noteTimeline(record: MutableTrajectoryRecord, event: TrajectoryTimelineEvent): void {
  const {
    semanticEvents: candidateSemanticEvents,
    workTransitions: candidateWorkTransitions,
  } = event;
  const semanticSubjectRef = agentSemanticBoundSubjectRef(candidateSemanticEvents, {
    proposalId: event.proposalId,
    runId: event.runId,
    trajectoryId: event.trajectoryId,
  });
  const semanticEvents = semanticSubjectRef
    ? sanitizeAgentSemanticEvents(
        candidateSemanticEvents,
        semanticSubjectRef,
        agentSemanticModelFamily(event.model ?? event.backend),
      )
    : undefined;
  const workTransitionSubjectRef = agentWorkTransitionBoundSubjectRef(candidateWorkTransitions, {
    runId: event.runId,
    trajectoryId: event.trajectoryId,
  });
  const workTransitions = workTransitionSubjectRef
    ? sanitizeAgentWorkTransitions(candidateWorkTransitions, workTransitionSubjectRef)
    : undefined;
  const sanitized = sanitizeTimelineEvent(event, semanticEvents, workTransitions);
  record.timeline.push(sanitized);
  record.startedAt = firstTime(record.startedAt, sanitized.ts);
  record.latestAt = latestActivityTime([record.latestAt, sanitized.ts], new Date(0).toISOString());
}

function decisionSourceQualityRank(
  quality: OutcomeRecord['decisionSourceQuality'],
): number {
  if (!quality) return 0;
  if (quality.sourceState === 'degraded' || !quality.complete) return 3;
  if (quality.sourceState === 'missing') return 2;
  return 1;
}

function fillRecordMetadata(
  record: MutableTrajectoryRecord,
  meta: Partial<Omit<TrajectoryRecord, 'version' | 'id' | 'key' | 'startedAt' | 'latestAt' | 'terminalOutcome' | 'coverage' | 'timeline'>>,
): void {
  if (!record.repo && meta.repo) record.repo = bounded(meta.repo, 500);
  if (!record.itemId && meta.itemId) record.itemId = bounded(meta.itemId, 240);
  if (!record.source && meta.source) record.source = meta.source;
  if (!record.proposalId && meta.proposalId) record.proposalId = bounded(meta.proposalId, 160);
  if (!record.runId && meta.runId) record.runId = bounded(meta.runId, 160);
  if (!record.trajectoryId && meta.trajectoryId && !isDerivedWorkTrajectory(meta.trajectoryId)) {
    record.trajectoryId = bounded(meta.trajectoryId, 240);
  }
  if (record.backend === undefined && meta.backend !== undefined) record.backend = scrubNullableText(meta.backend);
  if (record.tier === undefined && meta.tier !== undefined) record.tier = scrubNullableText(meta.tier);
  if (record.model === undefined && meta.model !== undefined) record.model = scrubNullableText(meta.model);
  if (!record.routeSnapshot && meta.routeSnapshot) record.routeSnapshot = sanitizeRouteSnapshot(meta.routeSnapshot);
  if (!record.runEventSummary && meta.runEventSummary) record.runEventSummary = sanitizeRunEventSummary(meta.runEventSummary);
  if (!record.evidenceOutcome && meta.evidenceOutcome) record.evidenceOutcome = sanitizeEvidenceOutcome(meta.evidenceOutcome);
  if (!record.learningSource && meta.learningSource) record.learningSource = meta.learningSource;
  if (!record.labelBasis && meta.labelBasis) record.labelBasis = meta.labelBasis;
  if (!record.routerPolicyVersion && meta.routerPolicyVersion) record.routerPolicyVersion = bounded(meta.routerPolicyVersion, 120);
  if (!record.learningEpoch && meta.learningEpoch) record.learningEpoch = bounded(meta.learningEpoch, 120);
}

function evidenceEvent(evidence: OutcomeRecordEvidence, proposalId: string): TrajectoryTimelineEvent {
  const verification = evidence.verification;
  return {
    ts: evidence.generatedAt,
    kind: 'evidence',
    outcome: verification.passed ? 'passed' : 'failed',
    proposalId,
    ...(evidence.trajectoryId ? { trajectoryId: evidence.trajectoryId } : {}),
    ...(evidence.routeSnapshot ? { routeSnapshot: evidence.routeSnapshot } : {}),
    ...(evidence.runEventSummary ? { runEventSummary: evidence.runEventSummary } : {}),
    ...(evidence.evidenceOutcome ? { evidenceOutcome: evidence.evidenceOutcome } : {}),
    ...(evidence.learningSource ? { learningSource: evidence.learningSource } : {}),
    ...(evidence.labelBasis ? { labelBasis: evidence.labelBasis } : {}),
    ...(evidence.routerPolicyVersion ? { routerPolicyVersion: evidence.routerPolicyVersion } : {}),
    ...(evidence.learningEpoch ? { learningEpoch: evidence.learningEpoch } : {}),
    evidence: {
      target: evidence.target,
      trustBasis: evidence.trustBasis,
      riskClass: evidence.riskClass,
      verificationPassed: verification.passed,
      commandKinds: [...verification.commandKinds],
      ...(verification.baseBranch ? { baseBranch: verification.baseBranch } : {}),
      ...(verification.baseHead ? { baseHead: verification.baseHead } : {}),
      ...(verification.diffHash ? { diffHash: verification.diffHash } : {}),
      ...(verification.verifiedAt ? { verifiedAt: verification.verifiedAt } : {}),
      ...(verification.source ? { source: verification.source } : {}),
      ...(evidence.policy ? { policyAllowed: evidence.policy.allowed } : {}),
    },
  };
}

export function listTrajectoryRecords(opts?: TrajectoryRecordListOptions): TrajectoryRecord[] {
  return listTrajectoryRecordsAt(opts, opts?.asOfMs ?? Date.now());
}

/** Budget for UTC day partitions, including both ends of the read window. */
export function trajectoryWindowMaxFiles(windowHours: number): number {
  return Math.min(31, Math.max(3, Math.ceil(windowHours / 24) + 1));
}

/** Reconstruct against one caller-owned clock sample so nested snapshots share a cutoff. */
function listTrajectoryRecordsAt(
  opts: TrajectoryRecordListOptions | undefined,
  asOfMs: number,
): TrajectoryRecord[] {
  const windowHours = opts?.windowHours && opts.windowHours > 0 ? opts.windowHours : DEFAULT_WINDOW_HOURS;
  const limit = opts?.limit && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_LIMIT;
  const sinceMs = asOfMs - windowHours * 60 * 60 * 1000;
  const deps = opts?.deps ?? {};

  const maxFiles = trajectoryWindowMaxFiles(windowHours);
  const dispatchReadOptions = {
    sinceMs,
    asOfMs,
    limit: Math.max(limit * 6, 200),
    maxFiles,
  };
  let dispatchReadQuality: TrajectoryTraceReadQuality | undefined;
  let dispatchEvents: DispatchProductionEvent[];
  if (deps.readDispatchProductionEvents) {
    try {
      const read = deps.readDispatchProductionEvents(dispatchReadOptions);
      dispatchEvents = Array.isArray(read) ? read : [];
      dispatchReadQuality = readAttachedSourceQuality(read, parseTraceReadQuality);
    } catch {
      dispatchEvents = [];
      dispatchReadQuality = failedTraceRead();
    }
  } else {
    try {
      const read = readDispatchProductionEventsDetailed(dispatchReadOptions);
      dispatchReadQuality = read;
      dispatchEvents = read.sourceState === 'healthy' && read.complete ? read.events : [];
    } catch {
      dispatchEvents = [];
      dispatchReadQuality = failedTraceRead();
    }
  }
  const dispatches = dispatchEvents
    .filter((event) =>
      Date.parse(event.ts) <= asOfMs &&
      event.basis !== 'repair-lifecycle-candidate' && event.basis !== 'repair-lifecycle-outcome'
    )
    .slice(0, Math.max(limit * 3, 100));
  let outcomeReadQuality: TrajectoryTraceReadQuality | undefined;
  let outcomes: OutcomeRecord[];
  try {
    if (deps.listOutcomeRecords) {
      const read = deps.listOutcomeRecords({ limit: Math.max(limit * 3, 100) });
      outcomes = Array.isArray(read) ? read : [];
      outcomeReadQuality = readAttachedSourceQuality(read, parseTraceReadQuality);
    } else {
      const read = listOutcomeRecordsDetailed({ limit: Math.max(limit * 3, 100) });
      outcomes = read.records;
      outcomeReadQuality = read.sourceQuality;
    }
  } catch {
    outcomes = [];
    outcomeReadQuality = failedTraceRead();
  }
  let actionReadQuality: TrajectoryTraceReadQuality | undefined;
  let actions: ReturnType<typeof readAgentActions>;
  try {
    const read = deps.readAgentActions
      ? deps.readAgentActions({
        sinceMs,
        asOfMs,
        limit: Math.max(limit * 4, 200),
        maxFiles,
      })
      : readAgentActions({
        sinceMs,
        asOfMs,
        limit: Math.max(limit * 4, 200),
        maxFiles,
        requireComplete: true,
      });
    actions = Array.isArray(read) ? read : [];
    actionReadQuality = readAttachedSourceQuality(read, parseTraceReadQuality);
  } catch {
    actions = [];
    actionReadQuality = failedTraceRead();
  }
  const agentActionSourceQuality = readAttachedSourceQuality(actions, parseAgentActionSourceQuality);
  const workTransitionSourceUsable = agentActionSourceQuality === undefined || (
    agentActionSourceQuality.sourceState === 'healthy' &&
    agentActionSourceQuality.complete &&
    (agentActionSourceQuality.workTransitionRejectedRows ?? 0) === 0
  );
  const skillUses = safeArray(() =>
    (deps.readSkillUseEvents ?? readSkillUseEvents)({
      sinceMs,
      asOfMs,
      limit: Math.max(limit * 8, 400),
      maxFiles,
    }),
  );

  const records = new Map<string, MutableTrajectoryRecord>();
  const aliasToRecord = new Map<string, string>();

  const processDispatch = (event: DispatchProductionEvent): void => {
    const attemptId = cleanId(event.attemptId, 160);
    const proposalId = cleanId(event.proposalId, 160);
    const runId = cleanId(event.runId, 160);
    const trajectoryId = cleanId(event.trajectoryId, 240);
    const repo = bounded(event.repo, 500, 'unknown');
    const itemId = bounded(event.itemId, 240, 'unknown');
    const fallbackKey = fallbackTrajectoryKey({
      ts: event.ts,
      repo,
      itemId,
      runId,
      proposalId,
      outcome: event.outcome,
      backend: event.backend,
    });
    const record = findOrCreateRecord(
      records,
      aliasToRecord,
      aliasesFromIds({ attemptId, trajectoryId, runId, proposalId }),
      fallbackKey,
      event.ts,
      (conflictedRecords) => {
        for (const conflictedRecord of conflictedRecords) {
          conflictedRecord.terminalCarrierConflict = true;
        }
      },
    );
    if (!record) return;
    fillRecordMetadata(record, {
      repo,
      itemId,
      source: event.source,
      proposalId,
      runId,
      trajectoryId,
      backend: event.backend,
      tier: event.tier,
      model: event.model,
      routeSnapshot: event.routeSnapshot,
      runEventSummary: event.runEventSummary,
      evidenceOutcome: event.evidenceOutcome,
      learningSource: event.learningSource,
      labelBasis: event.labelBasis,
      routerPolicyVersion: event.routerPolicyVersion,
      learningEpoch: event.learningEpoch,
    });
    record.coverage.dispatch = true;
    record.terminalOutcome = betterTerminalOutcome(record.terminalOutcome, dispatchTerminalOutcome(event));
    noteTimeline(record, {
      ts: event.ts,
      kind: 'dispatch',
      outcome: event.outcome,
      repo,
      itemId,
      source: event.source,
      backend: event.backend,
      tier: event.tier,
      ...(event.model !== undefined ? { model: event.model } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(proposalId ? { proposalId } : {}),
      ...(runId ? { runId } : {}),
      ...(trajectoryId && !isDerivedWorkTrajectory(trajectoryId) ? { trajectoryId } : {}),
      ...(event.reason ? { reason: bounded(event.reason, 180) } : { reason: bounded(event.routeReason, 180) }),
      assignedBy: bounded(event.assignedBy, 120),
      routeReason: bounded(event.routeReason, 180),
      ...(event.routeSnapshot ? { routeSnapshot: event.routeSnapshot } : {}),
      ...(event.runEventSummary ? { runEventSummary: event.runEventSummary } : {}),
      ...(event.evidenceOutcome ? { evidenceOutcome: event.evidenceOutcome } : {}),
      ...(event.learningSource ? { learningSource: event.learningSource } : {}),
      ...(event.labelBasis ? { labelBasis: event.labelBasis } : {}),
      ...(event.routerPolicyVersion ? { routerPolicyVersion: event.routerPolicyVersion } : {}),
      ...(event.learningEpoch ? { learningEpoch: event.learningEpoch } : {}),
    });
  };

  const processOutcome = (outcome: OutcomeRecord): void => {
    const proposal = outcome.proposal;
    const liveProposal = safeValue(() => (deps.loadProposal ?? loadProposal)(proposal.id));
    const realizedMerge = (
      proposal.status === 'applied' && proposal.realizedMergeSource !== undefined
    ) || (
      liveProposal?.id === proposal.id && liveProposal.status === 'applied' &&
      hasRealizedMergeEvidence(liveProposal)
    );
    const aliases = aliasesFromIds({
      trajectoryId: proposal.trajectoryId,
      runId: proposal.runId,
      proposalId: proposal.id,
    });
    const fallbackKey = alias('proposal', proposal.id) ?? `proposal:${proposal.id}`;
    const record = findOrCreateRecord(records, aliasToRecord, aliases, fallbackKey, proposal.createdAt);
    if (!record) return;
    fillRecordMetadata(record, {
      repo: proposal.repo ?? undefined,
      itemId: proposal.workItemId,
      source: proposal.workSource,
      proposalId: proposal.id,
      runId: proposal.runId,
      trajectoryId: proposal.trajectoryId,
      backend: proposal.routeSnapshot?.backend,
      tier: proposal.routeSnapshot?.tier,
      model: proposal.routeSnapshot?.model,
      routeSnapshot: proposal.routeSnapshot,
      runEventSummary: proposal.runEventSummary,
      evidenceOutcome: proposal.evidenceOutcome,
      learningSource: proposal.learningSource,
      labelBasis: proposal.labelBasis,
      routerPolicyVersion: proposal.routerPolicyVersion,
      learningEpoch: proposal.learningEpoch,
    });
    if (outcome.decisionSourceQuality && decisionSourceQualityRank(outcome.decisionSourceQuality) >
      decisionSourceQualityRank(record.decisionSourceQuality)) {
      const sanitizedQuality = parseDecisionSourceQuality(outcome.decisionSourceQuality);
      if (sanitizedQuality) record.decisionSourceQuality = sanitizedQuality;
    }
    record.coverage.proposal = true;
    record.terminalOutcome = betterTerminalOutcome(
      record.terminalOutcome,
      outcomeProposalTerminal(proposal.status, realizedMerge),
    );
    noteTimeline(record, {
      ts: proposal.createdAt,
      kind: 'proposal',
      outcome: proposal.status,
      proposalId: proposal.id,
      repo: proposal.repo ?? undefined,
      itemId: proposal.workItemId,
      source: proposal.workSource,
      runId: proposal.runId,
      trajectoryId: proposal.trajectoryId,
      routeSnapshot: proposal.routeSnapshot,
      runEventSummary: proposal.runEventSummary,
      evidenceOutcome: proposal.evidenceOutcome,
      learningSource: proposal.learningSource,
      labelBasis: proposal.labelBasis,
      routerPolicyVersion: proposal.routerPolicyVersion,
      learningEpoch: proposal.learningEpoch,
      proposal: {
        status: proposal.status,
        origin: proposal.origin,
        kind: proposal.kind,
        title: bounded(proposal.title, 120, 'untitled'),
        ...(proposal.riskClass ? { riskClass: proposal.riskClass } : {}),
        ...(proposal.verifyResult ? { verifyPassed: proposal.verifyResult.passed } : {}),
        ...(proposal.diffHash ? { diffHash: proposal.diffHash } : {}),
      },
    });

    for (const evidence of outcome.evidencePacks) {
      if (!evidencePackObserved(evidence, asOfMs)) continue;
      record.coverage.evidence = true;
      fillRecordMetadata(record, {
        trajectoryId: evidence.trajectoryId,
        routeSnapshot: evidence.routeSnapshot,
        runEventSummary: evidence.runEventSummary,
        evidenceOutcome: evidence.evidenceOutcome,
        learningSource: evidence.learningSource,
        labelBasis: evidence.labelBasis,
        routerPolicyVersion: evidence.routerPolicyVersion,
        learningEpoch: evidence.learningEpoch,
      });
      noteTimeline(record, evidenceEvent(evidence, proposal.id));
    }

    for (const decision of outcome.decisions) {
      if (!(Date.parse(decision.ts) <= asOfMs)) continue;
      record.coverage.decision = true;
      fillRecordMetadata(record, {
        itemId: decision.workItemId,
        source: decision.workSource,
        runId: decision.runId,
        trajectoryId: decision.trajectoryId,
        routeSnapshot: decision.routeSnapshot,
        runEventSummary: decision.runEventSummary,
        evidenceOutcome: decision.evidenceOutcome,
        learningSource: decision.learningSource,
        labelBasis: decision.labelBasis,
        routerPolicyVersion: decision.routerPolicyVersion,
        learningEpoch: decision.learningEpoch,
      });
      const terminal = decisionTerminalOutcome(decision.action, realizedMerge);
      if (terminal) record.terminalOutcome = betterTerminalOutcome(record.terminalOutcome, terminal);
      noteTimeline(record, {
        ts: decision.ts,
        kind: 'decision',
        outcome: decision.verdict ?? decision.action,
        action: decision.action,
        proposalId: proposal.id,
        itemId: decision.workItemId,
        source: decision.workSource,
        runId: decision.runId,
        trajectoryId: decision.trajectoryId,
        ...(decision.reason ? { reason: bounded(decision.reason, 180) } : {}),
        ...(decision.engine ? { backend: decision.engine } : {}),
        ...(decision.model ? { model: decision.model } : {}),
        ...(decision.routeSnapshot ? { routeSnapshot: decision.routeSnapshot } : {}),
        ...(decision.runEventSummary ? { runEventSummary: decision.runEventSummary } : {}),
        ...(decision.evidenceOutcome ? { evidenceOutcome: decision.evidenceOutcome } : {}),
        ...(decision.learningSource ? { learningSource: decision.learningSource } : {}),
        ...(decision.labelBasis ? { labelBasis: decision.labelBasis } : {}),
        ...(decision.routerPolicyVersion ? { routerPolicyVersion: decision.routerPolicyVersion } : {}),
        ...(decision.learningEpoch ? { learningEpoch: decision.learningEpoch } : {}),
        ...(decision.semanticEvents && (
          outcome.decisionSourceQuality === undefined || (
            outcome.decisionSourceQuality.sourceState === 'healthy' &&
            outcome.decisionSourceQuality.complete
          )
        ) ? { semanticEvents: decision.semanticEvents } : {}),
      });
    }

    for (const observation of outcome.postMergeObservations ?? []) {
      if (!postMergeObservedInWindow(observation.observedAt, sinceMs, asOfMs)) continue;
      if (observation.confidence === 'deterministic') {
        record.realizedOutcome = betterRealizedOutcome(record.realizedOutcome, observation.outcome);
      }
      noteTimeline(record, {
        ts: observation.observedAt,
        kind: 'post-merge',
        outcome: observation.outcome,
        proposalId: proposal.id,
        runId: observation.runId ?? proposal.runId,
        trajectoryId: observation.trajectoryId ?? proposal.trajectoryId,
        repo: observation.repo,
        itemId: observation.workItemId ?? proposal.workItemId,
        learningSource: 'outcome-record',
        labelBasis: observation.labelBasis,
        postMergeEvidence: {
          basis: observation.basis,
          confidence: observation.confidence,
          ...(observation.candidateCount ? { candidateCount: observation.candidateCount } : {}),
          ...(observation.commandKinds ? { commandKinds: observation.commandKinds } : {}),
        },
      });
    }
  };

  const processAction = (action: ReturnType<typeof readAgentActions>[number]): void => {
    const proposalId = cleanId(action.proposalId, 160);
    const runId = cleanId(action.runId, 160);
    const trajectoryId = cleanId(action.trajectoryId, 240);
    const aliases = aliasesFromIds({ trajectoryId, runId, proposalId });
    if (aliases.length === 0) return;
    const fallbackKey = fallbackTrajectoryKey({
      ts: action.ts,
      repo: action.repo,
      itemId: action.itemId,
      runId,
      proposalId,
      outcome: action.outcome,
      backend: action.backend,
    });
    const terminalCarrier = action.outcome === 'no-proposal' ||
      action.kind === 'dispatch' ||
      action.action === 'daemon:dispatch';
    const record = findOrCreateRecord(
      records,
      aliasToRecord,
      aliases,
      fallbackKey,
      action.ts,
      terminalCarrier
        ? (conflictedRecords) => {
            for (const conflictedRecord of conflictedRecords) {
              conflictedRecord.terminalCarrierConflict = true;
            }
          }
        : undefined,
    );
    if (!record) return;
    fillRecordMetadata(record, {
      repo: action.repo,
      itemId: action.itemId,
      source: action.source,
      proposalId,
      runId,
      trajectoryId,
      backend: action.backend,
      tier: action.tier,
      model: action.model,
      routeSnapshot: action.routeSnapshot,
      runEventSummary: action.runEventSummary,
      evidenceOutcome: action.evidenceOutcome,
      learningSource: action.learningSource,
      labelBasis: action.labelBasis,
      routerPolicyVersion: action.routerPolicyVersion,
      learningEpoch: action.learningEpoch,
    });
    record.coverage.agentAction = true;
    noteTimeline(record, {
      ts: action.ts,
      kind: 'agent-action',
      outcome: action.outcome,
      action: action.action,
      actor: action.actor,
      carrierKind: action.kind,
      repo: action.repo,
      itemId: action.itemId,
      source: action.source,
      proposalId,
      runId,
      trajectoryId: trajectoryId && !isDerivedWorkTrajectory(trajectoryId) ? trajectoryId : undefined,
      backend: action.backend,
      tier: action.tier,
      model: action.model,
      reason: action.reason ? bounded(action.reason, 180) : bounded(action.summary, 180),
      routeSnapshot: action.routeSnapshot,
      runEventSummary: action.runEventSummary,
      evidenceOutcome: action.evidenceOutcome,
      learningSource: action.learningSource,
      labelBasis: action.labelBasis,
      routerPolicyVersion: action.routerPolicyVersion,
      learningEpoch: action.learningEpoch,
      ...(action.semanticEvents ? { semanticEvents: action.semanticEvents } : {}),
      ...(action.workTransitions && workTransitionSourceUsable
        ? { workTransitions: action.workTransitions }
        : {}),
    });
  };

  // The ledgers are independently newest-first. Replay one global causal
  // stream so cross-ledger bridges cannot change meaning with read order.
  const causalEvents = [
    ...dispatches.map((event) => ({ ts: event.ts, rank: 0, apply: () => processDispatch(event) })),
    ...outcomes.filter((outcome) => Date.parse(outcome.proposal.createdAt) <= asOfMs).map((outcome) => ({
      ts: outcome.proposal.createdAt,
      rank: 1,
      apply: () => processOutcome(outcome),
    })),
    ...actions.filter((action) => Date.parse(action.ts) <= asOfMs).map((action) => ({ ts: action.ts, rank: 2, apply: () => processAction(action) })),
  ].sort((a, b) => eventMs(a.ts) - eventMs(b.ts) || a.rank - b.rank);
  for (const event of causalEvents) event.apply();

  const eligibleRecords = [...records.values()]
    .filter((record) => eventMs(record.latestAt) >= sinceMs)
    .sort((a, b) => eventMs(b.latestAt) - eventMs(a.latestAt) || a.id.localeCompare(b.id));
  const productionRecords = eligibleRecords.filter((record) => record.coverage.dispatch).slice(0, limit);
  const productionRecordIds = new Set(productionRecords.map((record) => record.id));
  const remainingCapacity = Math.max(0, limit - productionRecords.length);
  const diagnosticRecords = eligibleRecords
    .filter((record) => !productionRecordIds.has(record.id))
    .slice(0, remainingCapacity);
  const includedRecords = [...productionRecords, ...diagnosticRecords]
    .sort((a, b) => eventMs(b.latestAt) - eventMs(a.latestAt) || a.id.localeCompare(b.id));
  const includedRecordIds = new Set(includedRecords.map((record) => record.id));
  const skillObservation = emptySkillObservationCounts();
  const selectionKeysByRecord = new Map<string, Set<string>>();
  const skillObservationByRecordId = new Map<string, SkillObservationCounts>();
  const skillSelectionsByRecordId = new Map<string, Map<string, TrajectorySkillSelection>>();
  for (const event of skillUses) {
    const observedMs = Date.parse(event.ts);
    if (!Number.isFinite(observedMs) || observedMs < sinceMs || observedMs > asOfMs) continue;
    // A selection stamped after the snapshot is not yet evidence, even when
    // the receipt's event time is already inside the window.
    if (event.selectedAt !== undefined && eventMs(event.selectedAt) > asOfMs) continue;
    const aliases = aliasesFromIds({
      trajectoryId: cleanId(event.trajectoryId, 240),
      runId: cleanId(event.runId, 160),
      proposalId: cleanId(event.proposalId, 160),
    });
    const resolvedRecordIds = new Set(
      aliases
        .map((candidate) => aliasToRecord.get(candidate))
        .filter((recordId): recordId is string => Boolean(recordId)),
    );
    if (resolvedRecordIds.size === 0) {
      skillObservation.unjoined++;
      continue;
    }
    if (resolvedRecordIds.size !== 1) {
      skillObservation.conflicting++;
      continue;
    }
    const [recordId] = resolvedRecordIds;
    const record = recordId && includedRecordIds.has(recordId) ? records.get(recordId) : undefined;
    if (!record) {
      skillObservation.unjoined++;
      continue;
    }
    // An unmatched alias is compatible only if the trajectory has no
    // recorded identity in that namespace.
    const contradictsRecord = aliases.some((candidate) => {
      if (record.aliases.has(candidate)) return false;
      const namespace = candidate.slice(0, candidate.indexOf(':') + 1);
      return [...record.aliases].some((known) => known.startsWith(namespace));
    });
    if (contradictsRecord) {
      skillObservation.conflicting++;
      continue;
    }
    const selectionIdentity = skillSelectionIdentity(event);
    const selectionKeys = selectionKeysByRecord.get(record.id) ?? new Set<string>();
    if (selectionKeys.has(selectionIdentity)) continue;
    selectionKeys.add(selectionIdentity);
    selectionKeysByRecord.set(record.id, selectionKeys);
    record.coverage.skillUse = true;
    skillObservation.joined++;
    skillObservation.modeCounts[event.mode]++;
    skillObservation.stageCounts[event.stage]++;
    const recordObservation = skillObservationByRecordId.get(record.id) ?? emptySkillObservationCounts();
    recordObservation.joined++;
    recordObservation.modeCounts[event.mode]++;
    recordObservation.stageCounts[event.stage]++;
    skillObservationByRecordId.set(record.id, recordObservation);
    // Collapse lifecycle stages, but retain distinct hashes so the outcome
    // summary can detect a revision linked to different card contents.
    const { skillId, skillRevision, contentHash } = event;
    const selectionKey = JSON.stringify([skillId, skillRevision, contentHash]);
    const selections = skillSelectionsByRecordId.get(record.id) ?? new Map<string, TrajectorySkillSelection>();
    if (!selections.has(selectionKey)) {
      selections.set(selectionKey, { skillId, skillRevision, contentHash });
      skillSelectionsByRecordId.set(record.id, selections);
    }
  }

  const result = includedRecords
    .map((record): TrajectoryRecord => {
      const timeline = record.timeline
        .sort((a, b) => {
          const time = eventMs(a.ts) - eventMs(b.ts);
          if (time !== 0) return time;
          return timelineRank(a.kind) - timelineRank(b.kind) || a.kind.localeCompare(b.kind);
        })
        .slice(-40);
      const { aliases: _aliases, ...publicRecord } = record;
      const resultRecord: TrajectoryRecord = {
        ...publicRecord,
        ...(agentActionSourceQuality ? { agentActionSourceQuality } : {}),
        timeline,
        terminalOutcome: record.terminalOutcome === 'unknown' && record.coverage.proposal
          ? 'pending'
          : record.terminalOutcome,
      };
      skillObservationByRecord.set(
        resultRecord,
        skillObservationByRecordId.get(record.id) ?? emptySkillObservationCounts(),
      );
      const selections = skillSelectionsByRecordId.get(record.id);
      if (selections && selections.size > 0) {
        skillSelectionOutcomesByRecord.set(
          resultRecord,
          [...selections.values()].map((selection) => ({
            ...selection,
            terminalOutcome: resultRecord.terminalOutcome,
            ...(resultRecord.realizedOutcome ? { realizedOutcome: resultRecord.realizedOutcome } : {}),
          })),
        );
      }
      skillObservationDiagnosticsByRecord.set(resultRecord, {
        unjoined: skillObservation.unjoined,
        conflicting: skillObservation.conflicting,
      });
      return resultRecord;
    });
  skillObservationByRecords.set(result, skillObservation);
  dispatchTraceReadStateByRecords.set(
    result,
    combinedTraceReadState(dispatchReadQuality, outcomeReadQuality, actionReadQuality),
  );
  return result;
}

function failedDispatchJoinRead(): DispatchProductionEventsReadResult {
  return {
    events: [],
    sourceState: 'degraded',
    sourcePresent: false,
    complete: false,
    stopReasons: ['io-error'],
    filesRead: 0,
    datedFilesRead: 0,
    looseFilesRead: 0,
    bytesRead: 0,
    rowsScanned: 0,
    invalidRows: 0,
    unreadableFiles: 1,
  };
}

function failedAgentActionJoinRead(): AgentActionsReadResult {
  return {
    events: [],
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

function joinSourceHealthy(source: {
  sourceState: 'missing' | 'healthy' | 'degraded';
  complete: boolean;
}): boolean {
  return source.sourceState === 'healthy' && source.complete;
}

function combinedJoinSourceQuality(
  dispatch: DispatchProductionSourceQuality,
  outcomes: OutcomeRecordSourceQuality,
  agentActions: AgentActionSourceQuality,
): TrajectoryJoinSourceQuality {
  const sources = { dispatch, outcomes, agentActions };
  const values = Object.values(sources);
  const sourceState = combineAutonomySourceState(values);
  return {
    sourceState,
    sourcePresent: values.every((source) => source.sourcePresent),
    complete: sourceState === 'healthy' && values.every((source) => source.complete),
    sources,
  };
}

interface MutableJoinEdge {
  denominator: number;
  joined: number;
  unjoined: number;
  conflicting: number;
  unjoinedSampleRefs: Set<string>;
  conflictingSampleRefs: Set<string>;
}

function emptyJoinEdge(): MutableJoinEdge {
  return {
    denominator: 0,
    joined: 0,
    unjoined: 0,
    conflicting: 0,
    unjoinedSampleRefs: new Set(),
    conflictingSampleRefs: new Set(),
  };
}

function opaqueJoinRef(kind: string, values: Array<string | undefined>): string {
  return `join:${createHash('sha256')
    .update(JSON.stringify(['ashlr:trajectory-join-quality:v1', kind, ...values]))
    .digest('hex')
    .slice(0, 12)}`;
}

function noteJoin(
  edge: MutableJoinEdge,
  matchCount: number,
  ref: string,
  sampleLimit: number,
): void {
  edge.denominator++;
  if (matchCount === 1) {
    edge.joined++;
  } else if (matchCount === 0) {
    edge.unjoined++;
    if (edge.unjoinedSampleRefs.size < sampleLimit) edge.unjoinedSampleRefs.add(ref);
  } else {
    edge.conflicting++;
    if (edge.conflictingSampleRefs.size < sampleLimit) edge.conflictingSampleRefs.add(ref);
  }
}

function finalizeJoinEdge(edge: MutableJoinEdge, publishRate: boolean): TrajectoryJoinEdgeQuality {
  return {
    denominator: edge.denominator,
    joined: edge.joined,
    unjoined: edge.unjoined,
    conflicting: edge.conflicting,
    ...(publishRate && edge.denominator > 0 ? { rate: edge.joined / edge.denominator } : {}),
    unjoinedSampleRefs: [...edge.unjoinedSampleRefs],
    conflictingSampleRefs: [...edge.conflictingSampleRefs],
  };
}

function joinAliases(values: {
  proposalId?: string;
  runId?: string;
  trajectoryId?: string;
}): string[] {
  return aliasesFromIds({
    proposalId: cleanId(values.proposalId, 160),
    runId: cleanId(values.runId, 160),
    trajectoryId: cleanId(values.trajectoryId, 240),
  });
}

function indexAliases<T>(
  values: T[],
  aliasesOf: (value: T) => string[],
): Map<string, Set<number>> {
  const index = new Map<string, Set<number>>();
  values.forEach((value, position) => {
    for (const identity of aliasesOf(value)) {
      const positions = index.get(identity) ?? new Set<number>();
      positions.add(position);
      index.set(identity, positions);
    }
  });
  return index;
}

function aliasMatches(index: Map<string, Set<number>>, aliases: string[]): Set<number> {
  const matches = new Set<number>();
  for (const identity of aliases) {
    for (const position of index.get(identity) ?? []) matches.add(position);
  }
  return matches;
}

function evidencePackObserved(evidence: OutcomeRecordEvidence, asOfMs: number): boolean {
  return Date.parse(evidence.generatedAt) <= asOfMs;
}

function outcomeActiveInWindow(outcome: OutcomeRecord, sinceMs: number, asOfMs: number): boolean {
  const createdMs = Date.parse(outcome.proposal.createdAt);
  if (!(createdMs <= asOfMs)) return false;
  const latestMs = eventMs(outcome.lastActivityAt);
  if (latestMs <= asOfMs) return latestMs >= sinceMs;

  // A future maximum can hide earlier, in-window activity in the same record.
  const inWindow = (ts: string | undefined) => {
    const ms = ts === undefined ? NaN : Date.parse(ts);
    return ms >= sinceMs && ms <= asOfMs;
  };
  return createdMs >= sinceMs || inWindow(outcome.proposal.decidedAt)
    || outcome.decisions.some((row) => inWindow(row.ts))
    || outcome.judgeTraces.some((row) => inWindow(row.ts) || inWindow(row.outcomeAt))
    || outcome.evidencePacks.some((row) => inWindow(row.generatedAt))
    || outcome.workedEvents.some((row) => inWindow(row.ts))
    || (outcome.postMergeObservations ?? []).some((row) => inWindow(row.observedAt));
}

function verificationStates(outcome: OutcomeRecord, asOfMs: number): Set<boolean> {
  const states = new Set<boolean>();
  if (outcome.proposal.verifyResult) states.add(outcome.proposal.verifyResult.passed);
  for (const evidence of outcome.evidencePacks) {
    if (evidencePackObserved(evidence, asOfMs)) states.add(evidence.verification.passed);
  }
  return states;
}

/**
 * Build one bounded, read-only join-quality snapshot.
 *
 * Counts are exact for the captured source snapshots. Rates are withheld unless
 * every source that defines the edge denominator is healthy and complete.
 */
export function listTrajectoryJoinQuality(
  opts: TrajectoryJoinQualityOptions = {},
): TrajectoryJoinQualityResult {
  const asOfMs = Date.now();
  const windowHours = opts.windowHours && opts.windowHours > 0
    ? opts.windowHours
    : DEFAULT_WINDOW_HOURS;
  const limit = opts.limit && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_LIMIT;
  const sampleLimit = opts.sampleLimit && opts.sampleLimit > 0
    ? Math.min(16, Math.floor(opts.sampleLimit))
    : 8;
  const sinceMs = asOfMs - windowHours * 60 * 60 * 1000;
  const deps = opts.deps ?? {};

  const maxFiles = trajectoryWindowMaxFiles(windowHours);
  let dispatchRead: DispatchProductionEventsReadResult;
  try {
    dispatchRead = (deps.readDispatchProductionEventsDetailed ?? readDispatchProductionEventsDetailed)({
      sinceMs,
      asOfMs,
      limit: Math.max(limit * 6, 200),
      maxFiles,
    });
  } catch {
    dispatchRead = failedDispatchJoinRead();
  }

  let outcomeRead: OutcomeRecordsDetailedResult;
  try {
    outcomeRead = (deps.listOutcomeRecordsDetailed ?? listOutcomeRecordsDetailed)({
      limit: Math.max(limit * 3, 100),
    });
  } catch {
    outcomeRead = failedOutcomeRecordsRead();
  }

  let actionRead: AgentActionsReadResult;
  try {
    actionRead = (deps.readAgentActionsDetailed ?? readAgentActionsDetailed)({
      sinceMs,
      asOfMs,
      limit: Math.max(limit * 4, 200),
      maxFiles,
      inspectionOnly: true,
    });
  } catch {
    actionRead = failedAgentActionJoinRead();
  }

  const dispatchQuality = (({ events: _events, ...quality }) => quality)(dispatchRead);
  const actionQuality = (({ events: _events, ...quality }) => quality)(actionRead);
  const outcomesInWindow = outcomeRead.records.filter(
    (outcome) => outcomeActiveInWindow(outcome, sinceMs, asOfMs),
  );
  const dispatches = attachReadQuality(
    dispatchRead.events.filter((event) => Date.parse(event.ts) <= asOfMs),
    dispatchQuality,
  );
  const outcomes = attachReadQuality(outcomesInWindow, outcomeRead.sourceQuality);
  const actions = attachReadQuality(
    actionRead.events.filter((action) => Date.parse(action.ts) <= asOfMs),
    actionQuality,
  );
  const records = listTrajectoryRecordsAt({
    windowHours,
    limit,
    deps: {
      readDispatchProductionEvents: () => dispatches,
      listOutcomeRecords: () => outcomes,
      readAgentActions: () => actions,
      readSkillUseEvents: () => [],
      ...(deps.loadProposal ? { loadProposal: deps.loadProposal } : {}),
    },
  }, asOfMs);

  const proposalIndex = indexAliases(outcomesInWindow, (outcome) => joinAliases({
    proposalId: outcome.proposal.id,
    runId: outcome.proposal.runId,
    trajectoryId: outcome.proposal.trajectoryId,
  }));
  const trajectoryIndex = indexAliases(
    records.filter((record) => record.coverage.dispatch || record.coverage.proposal),
    (record) => joinAliases(record),
  );

  const dispatchToProposal = emptyJoinEdge();
  for (const event of dispatches) {
    if (event.proposalCreated !== true && event.proposalId === undefined) continue;
    const aliases = joinAliases(event);
    const matches = aliasMatches(proposalIndex, aliases);
    noteJoin(
      dispatchToProposal,
      matches.size,
      opaqueJoinRef('dispatch', [event.trajectoryId, event.runId, event.proposalId, event.ts]),
      sampleLimit,
    );
  }

  const proposalToVerification = emptyJoinEdge();
  const verifiedOutcomes: OutcomeRecord[] = [];
  for (const outcome of outcomesInWindow) {
    const states = verificationStates(outcome, asOfMs);
    noteJoin(
      proposalToVerification,
      states.size,
      opaqueJoinRef('proposal', [
        outcome.proposal.trajectoryId,
        outcome.proposal.runId,
        outcome.proposal.id,
      ]),
      sampleLimit,
    );
    if (states.size === 1 && states.has(true)) verifiedOutcomes.push(outcome);
  }

  const verifiedToProtectedRealizedMerge = emptyJoinEdge();
  const protectedRealizedOutcomes: OutcomeRecord[] = [];
  for (const outcome of verifiedOutcomes) {
    const protectedRealized = outcome.proposal.status === 'applied' &&
      outcome.proposal.realizedMergeSource === 'github-host';
    noteJoin(
      verifiedToProtectedRealizedMerge,
      protectedRealized ? 1 : 0,
      opaqueJoinRef('verified', [
        outcome.proposal.trajectoryId,
        outcome.proposal.runId,
        outcome.proposal.id,
      ]),
      sampleLimit,
    );
    if (protectedRealized) protectedRealizedOutcomes.push(outcome);
  }

  const realizedMergeToPostMerge = emptyJoinEdge();
  for (const outcome of protectedRealizedOutcomes) {
    const outcomes = new Set((outcome.postMergeObservations ?? [])
      .filter((row) => postMergeObservedInWindow(row.observedAt, sinceMs, asOfMs))
      .map((row) => row.outcome));
    noteJoin(
      realizedMergeToPostMerge,
      outcomes.size,
      opaqueJoinRef('realized-merge', [
        outcome.proposal.trajectoryId,
        outcome.proposal.runId,
        outcome.proposal.id,
      ]),
      sampleLimit,
    );
  }

  const agentActions = emptyJoinEdge();
  let excludedIdentityFree = 0;
  for (const action of actions) {
    const aliases = joinAliases(action);
    if (aliases.length === 0) {
      excludedIdentityFree++;
      continue;
    }
    const matches = aliasMatches(trajectoryIndex, aliases);
    noteJoin(
      agentActions,
      matches.size,
      opaqueJoinRef('agent-action', [
        action.trajectoryId,
        action.runId,
        action.proposalId,
        action.ts,
      ]),
      sampleLimit,
    );
  }

  const proposalHealthy = joinSourceHealthy(outcomeRead.sourceQuality.sources.proposals);
  const evidenceHealthy = joinSourceHealthy(outcomeRead.sourceQuality.sources.evidence);
  const postMergeHealthy = joinSourceHealthy(outcomeRead.sourceQuality.sources.postMerge);
  const dispatchHealthy = joinSourceHealthy(dispatchQuality);
  const actionHealthy = joinSourceHealthy(actionQuality);

  return {
    records,
    sourceQuality: combinedJoinSourceQuality(
      dispatchQuality,
      outcomeRead.sourceQuality,
      actionQuality,
    ),
    edges: {
      dispatchToProposal: finalizeJoinEdge(
        dispatchToProposal,
        dispatchHealthy && proposalHealthy,
      ),
      proposalToVerification: finalizeJoinEdge(
        proposalToVerification,
        proposalHealthy && evidenceHealthy,
      ),
      verifiedToProtectedRealizedMerge: finalizeJoinEdge(
        verifiedToProtectedRealizedMerge,
        proposalHealthy && evidenceHealthy,
      ),
      realizedMergeToPostMerge: finalizeJoinEdge(
        realizedMergeToPostMerge,
        proposalHealthy && evidenceHealthy && postMergeHealthy,
      ),
    },
    agentActions: {
      ...finalizeJoinEdge(
        agentActions,
        actionHealthy && dispatchHealthy && proposalHealthy,
      ),
      excludedIdentityFree,
    },
  };
}

export function summarizeTrajectoryLearning(
  records: TrajectoryRecord[],
  windowHours = DEFAULT_WINDOW_HOURS,
): TrajectoryLearningStatus {
  const observedProductionRecords = records.filter((record) => record.coverage.dispatch);
  const sourceStates = observedProductionRecords.map((record) => ({
    record,
    sourceState: learningEligibilitySourceState(record),
  }));
  const productionRecords = sourceStates
    .filter(({ sourceState }) => sourceState === 'complete')
    .map(({ record }) => record);
  const denominator = productionRecords.length;
  const population = {
    observed: observedProductionRecords.length,
    learningEligible: denominator,
    incomplete: sourceStates.filter(({ sourceState }) => sourceState === 'incomplete').length,
    degraded: sourceStates.filter(({ sourceState }) => sourceState === 'degraded').length,
  };
  const terminalOutcomes: Record<TrajectoryTerminalOutcome, number> = {
    merged: 0,
    rejected: 0,
    handoff: 0,
    pending: 0,
    'no-proposal': 0,
    cancelled: 0,
    failed: 0,
    unknown: 0,
  };
  const realizedOutcomes: Record<TrajectoryRealizedOutcome, number> = {
    'followed-up': 0,
    reverted: 0,
    regressed: 0,
  };
  const coverageCounts: Record<keyof TrajectoryRecordCoverage, number> = {
    dispatch: 0,
    proposal: 0,
    evidence: 0,
    decision: 0,
    agentAction: 0,
    skillUse: 0,
  };
  const gapSamples: Record<keyof TrajectoryRecordCoverage, string[]> = {
    dispatch: [],
    proposal: [],
    evidence: [],
    decision: [],
    agentAction: [],
    skillUse: [],
  };
  let dispatchToDecision = 0;
  let dispatchToEvidence = 0;
  let dispatchToMerge = 0;
  const producerRows = new Map<string, {
    trajectories: number;
    terminalOutcomes: Partial<Record<TrajectoryTerminalOutcome, number>>;
    realizedOutcomes: Partial<Record<TrajectoryRealizedOutcome, number>>;
  }>();
  const promptArmRows = new Map<string, {
    classId: string;
    arm: string;
    mode: 'promoted' | 'ab';
    trajectories: number;
    terminalOutcomes: Partial<Record<TrajectoryTerminalOutcome, number>>;
    realizedOutcomes: Partial<Record<TrajectoryRealizedOutcome, number>>;
  }>();

  for (const record of productionRecords) {
    terminalOutcomes[record.terminalOutcome]++;
    if (record.realizedOutcome) realizedOutcomes[record.realizedOutcome]++;
    const backend = typeof record.backend === 'string' && record.backend.trim() !== ''
      ? record.backend
      : 'unknown';
    const producer = producerRows.get(backend) ?? {
      trajectories: 0,
      terminalOutcomes: {},
      realizedOutcomes: {},
    };
    producer.trajectories += 1;
    producer.terminalOutcomes[record.terminalOutcome] =
      (producer.terminalOutcomes[record.terminalOutcome] ?? 0) + 1;
    if (record.realizedOutcome) {
      producer.realizedOutcomes[record.realizedOutcome] =
        (producer.realizedOutcomes[record.realizedOutcome] ?? 0) + 1;
    }
    producerRows.set(backend, producer);
    const promptVariant = record.routeSnapshot?.promptVariant;
    if (promptVariant) {
      const armKey = JSON.stringify([promptVariant.classId, promptVariant.arm, promptVariant.mode]);
      const armRow = promptArmRows.get(armKey) ?? {
        classId: promptVariant.classId,
        arm: promptVariant.arm,
        mode: promptVariant.mode,
        trajectories: 0,
        terminalOutcomes: {},
        realizedOutcomes: {},
      };
      armRow.trajectories += 1;
      armRow.terminalOutcomes[record.terminalOutcome] =
        (armRow.terminalOutcomes[record.terminalOutcome] ?? 0) + 1;
      if (record.realizedOutcome) {
        armRow.realizedOutcomes[record.realizedOutcome] =
          (armRow.realizedOutcomes[record.realizedOutcome] ?? 0) + 1;
      }
      promptArmRows.set(armKey, armRow);
    }
    for (const key of TRAJECTORY_COVERAGE_KEYS) {
      if (record.coverage[key]) {
        coverageCounts[key]++;
      } else if (gapSamples[key].length < 5) {
        gapSamples[key].push(trajectoryRef(record));
      }
    }
    if (record.coverage.dispatch && record.coverage.decision) dispatchToDecision++;
    if (record.coverage.dispatch && record.coverage.evidence) dispatchToEvidence++;
    if (record.coverage.dispatch && record.terminalOutcome === 'merged') dispatchToMerge++;
  }

  const coverage: Record<keyof TrajectoryRecordCoverage, TrajectoryCoverageMetric> = {
    dispatch: metric(coverageCounts.dispatch, denominator),
    proposal: metric(coverageCounts.proposal, denominator),
    evidence: metric(coverageCounts.evidence, denominator),
    decision: metric(coverageCounts.decision, denominator),
    agentAction: metric(coverageCounts.agentAction, denominator),
    skillUse: metric(coverageCounts.skillUse, denominator),
  };
  const dispatchDenominator = coverageCounts.dispatch;
  const gaps = TRAJECTORY_COVERAGE_KEYS
    .filter((kind) => kind !== 'skillUse')
    .map((kind) => ({
      kind,
      count: denominator - coverageCounts[kind],
      sampleRefs: gapSamples[kind],
    }))
    .filter((gap) => gap.count > 0)
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  const batchObservation = skillObservationByRecords.get(records);
  const recordDiagnostics = records
    .map((record) => skillObservationDiagnosticsByRecord.get(record))
    .find((diagnostics) => diagnostics !== undefined);
  const recordObservations = observedProductionRecords
    .map((record) => skillObservationByRecord.get(record))
    .filter((observation): observation is SkillObservationCounts => Boolean(observation));
  const skillObservation = recordObservations.length > 0
    ? recordObservations.reduce((total, observation) => {
        total.joined += observation.joined;
        for (const mode of SKILL_USE_MODES) {
          total.modeCounts[mode] += observation.modeCounts[mode];
        }
        for (const stage of SKILL_USE_STAGES) {
          total.stageCounts[stage] += observation.stageCounts[stage];
        }
        return total;
      }, {
        ...emptySkillObservationCounts(),
        unjoined: batchObservation?.unjoined ?? recordDiagnostics?.unjoined ?? 0,
        conflicting: batchObservation?.conflicting ?? recordDiagnostics?.conflicting ?? 0,
      })
    : (batchObservation ?? emptySkillObservationCounts());
  const observedSkillCoverageCount = observedProductionRecords
    .filter((record) => record.coverage.skillUse).length;
  const rawObservedTrajectoryCoverage = metric(
    observedSkillCoverageCount,
    observedProductionRecords.length,
  );
  const eventState = skillObservation.joined + skillObservation.unjoined + skillObservation.conflicting > 0
    ? 'present'
    : 'none';
  const sampleState = rawObservedTrajectoryCoverage.count === 0
    ? 'none'
    : rawObservedTrajectoryCoverage.count < MIN_SKILL_OBSERVED_TRAJECTORIES
      ? 'insufficient-sample'
      : 'observed';
  const publishSkillMetrics = sampleState === 'observed';
  const publishSkillOutcomes = productionRecords.filter((record) => record.coverage.skillUse).length
    >= MIN_SKILL_OBSERVED_TRAJECTORIES;
  const { skillUse: _privateSkillCoverage, ...publishedCoverage } = coverage;
  const diagnosticRecords = records.filter(isActionOnlyPreclaimRoute);
  const routeReasonCounts = emptyRouteReasonCounts();
  for (const record of diagnosticRecords) {
    routeReasonCounts[generatedRepairRouteReason(record.routeSnapshot?.reason)]++;
  }

  const skillOutcomeRows = new Map<string, Omit<TrajectorySkillOutcomeRow, 'realized'> & {
    realized: Partial<Record<TrajectoryRealizedOutcome, number>>;
  }>();
  const skillOutcomeSkillIds = new Set<string>();
  let skillOutcomeSelections = 0;
  if (publishSkillOutcomes) {
    const hashesByRevision = new Map<string, string>();
    const unidentifiedRevisions = new Set<string>();
    const disputedRevisions = new Set<string>();
    for (const record of observedProductionRecords) {
      for (const selection of skillSelectionOutcomesByRecord.get(record) ?? []) {
        const key = JSON.stringify([selection.skillId, selection.skillRevision]);
        if (!selection.contentHash) {
          unidentifiedRevisions.add(key);
          continue;
        }
        const previousHash = hashesByRevision.get(key);
        if (previousHash && previousHash !== selection.contentHash) disputedRevisions.add(key);
        hashesByRevision.set(key, selection.contentHash);
      }
    }
    for (const record of productionRecords) {
      const countedRevisions = new Set<string>();
      for (const selection of skillSelectionOutcomesByRecord.get(record) ?? []) {
        const key = JSON.stringify([selection.skillId, selection.skillRevision]);
        if (disputedRevisions.has(key) || countedRevisions.has(key)) continue;
        countedRevisions.add(key);
        let row = skillOutcomeRows.get(key);
        if (!row) {
          const skillContentHash = hashesByRevision.get(key);
          row = {
            skillId: selection.skillId,
            skillRevision: selection.skillRevision,
            ...(skillContentHash && !unidentifiedRevisions.has(key) ? { skillContentHash } : {}),
            selections: 0,
            outcomes: {},
            realized: {},
          };
          skillOutcomeRows.set(key, row);
        }
        row.selections += 1;
        skillOutcomeSelections += 1;
        skillOutcomeSkillIds.add(selection.skillId);
        row.outcomes[selection.terminalOutcome] = (row.outcomes[selection.terminalOutcome] ?? 0) + 1;
        if (selection.realizedOutcome) {
          row.realized[selection.realizedOutcome] = (row.realized[selection.realizedOutcome] ?? 0) + 1;
        }
      }
    }
  }

  return {
    version: 1,
    windowHours,
    trajectories: observedProductionRecords.length,
    population,
    terminalOutcomes,
    realizedOutcomes,
    producerOutcomes: {
      backends: [...producerRows.entries()]
        .sort((a, b) => b[1].trajectories - a[1].trajectories || a[0].localeCompare(b[0]))
        .map(([backend, row]) => ({
          backend,
          trajectories: row.trajectories,
          terminalOutcomes: row.terminalOutcomes,
          ...(Object.keys(row.realizedOutcomes).length > 0
            ? { realizedOutcomes: row.realizedOutcomes }
            : {}),
        })),
    },
    ...(promptArmRows.size > 0
      ? {
          promptArmOutcomes: {
            arms: [...promptArmRows.values()]
              .sort((a, b) => b.trajectories - a.trajectories
                || a.classId.localeCompare(b.classId)
                || a.arm.localeCompare(b.arm)
                || a.mode.localeCompare(b.mode))
              .map((row) => ({
                classId: row.classId,
                arm: row.arm,
                mode: row.mode,
                trajectories: row.trajectories,
                terminalOutcomes: row.terminalOutcomes,
                ...(Object.keys(row.realizedOutcomes).length > 0
                  ? { realizedOutcomes: row.realizedOutcomes }
                  : {}),
              })),
          },
        }
      : {}),
    coverage: publishSkillMetrics
      ? { ...coverage, skillUse: rawObservedTrajectoryCoverage }
      : publishedCoverage,
    routeSpine: {
      dispatchToDecision: metric(dispatchToDecision, dispatchDenominator),
      dispatchToEvidence: metric(dispatchToEvidence, dispatchDenominator),
      dispatchToMerge: metric(dispatchToMerge, dispatchDenominator),
    },
    ...(diagnosticRecords.length > 0 ? {
      routeDiagnostics: {
        trajectories: diagnosticRecords.length,
        reasonCounts: routeReasonCounts,
      },
    } : {}),
    skillObservation: publishSkillMetrics
      ? {
          joined: skillObservation.joined,
          unjoined: skillObservation.unjoined,
          conflicting: skillObservation.conflicting,
          observedTrajectoryCoverage: rawObservedTrajectoryCoverage,
          modeCounts: { ...skillObservation.modeCounts },
          stageCounts: { ...skillObservation.stageCounts },
          eventState,
          sampleState,
        }
      : { eventState, sampleState },
    ...(publishSkillOutcomes ? {
      skillOutcomes: {
        skills: skillOutcomeSkillIds.size,
        selections: skillOutcomeSelections,
        perSkill: [...skillOutcomeRows.values()]
          .sort((a, b) => b.selections - a.selections || a.skillId.localeCompare(b.skillId) || a.skillRevision - b.skillRevision)
          .slice(0, MAX_SKILL_OUTCOME_ROWS)
          .map(({ realized, ...row }) => ({
            ...row,
            ...(Object.keys(realized).length > 0 ? { realized } : {}),
          })),
      },
    } : {}),
    traces: projectTrajectoryTraces(records),
    gaps,
    recent: productionRecords.slice(0, 8).map((record) => ({
      ref: trajectoryRef(record),
      latestAt: record.latestAt,
      terminalOutcome: record.terminalOutcome,
      ...(record.realizedOutcome ? { realizedOutcome: record.realizedOutcome } : {}),
      ...(record.backend !== undefined ? { backend: record.backend } : {}),
      ...(record.source ? { source: record.source } : {}),
      coverage: publishSkillMetrics
        ? record.coverage
        : (({ skillUse: _skillUse, ...publicCoverage }) => publicCoverage)(record.coverage),
    })),
  };
}
