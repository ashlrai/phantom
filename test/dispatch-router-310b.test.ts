/**
 * V3.10 Track B (U5): the fleet dispatch router — SPEC-310B §3 "Routing" /
 * "Lanes" / §7 U5 key tests:
 *   - Claude is excluded while its 5-hour window is above 70%;
 *   - Codex waits for its machine `resetsAt`, with explicit Off respected;
 *   - an item that fits no seat is split — NEVER sent to a local model;
 *   - presence protects the shared local runtime without closing native lanes;
 *   - lanes outside the grant, seats without the producer role, demoted routes.
 * Pure: no I/O, fixed clock.
 */
import { describe, expect, it } from 'vitest';
import { ADAPTIVE_START_LEVEL, resetAdaptiveThroughput } from '../src/core/daemon/count-preferences.js';

import {
  FLEET_LOCAL_SEAT_ID,
  LANE_DEFAULT_SLOTS,
  FANOUT_LOCAL_EXTRA_MAX,
  LAND_FIRST_OPEN_PR_LIMIT,
  anyFanoutCandidate,
  bestOfNCandidates,
  difficultyOf,
  fitBestOfNToLanes,
  fleetLaneOf,
  landFirstClassOf,
  landFirstPriority,
  landFirstRefusal,
  planFanoutReserve,
  planStandingBestOfN,
  countOf,
  grantSeatFor,
  grokDispatchBatchCapacity,
  planLanes,
  laneOfSeat,
  resolveLaneEngines,
  routeWorkItem,
  executionForSeat,
  routingRequestFor,
  type DispatchRouterContext,
  type LanePlan,
  type LegacyRoute,
  type OperatorPresence,
} from '../src/core/fleet/dispatch-router.js';
import { resolveLeaderPreferences, unavailableLeaderPreferences } from '../src/core/vision/leader-preferences.js';
import { defaultBudgetPolicy } from '../src/core/routing/policy.js';
import { standingSeatFor } from '../src/core/authority/effective-config.js';
import { resolveEngineSpec } from '../src/core/run/engine-registry.js';
import { indexLaneAutoScores } from '../src/core/router/lane-auto-score.js';
import type { LaneAutoEvidence } from '../src/core/fleet/lane-auto-model.js';
import type { SeatCapacity } from '../src/core/routing/headroom.js';
import type { BudgetPolicy } from '../src/core/routing/types.js';
import type { EffectivePolicy, EffectiveSeatPolicy } from '../src/core/authority/types.js';
import type { FleetEngine } from '../src/core/fleet/fleet-types.js';
import type { AshlrConfig, EngineId, WorkItem } from '../src/core/types.js';

const NOW = Date.parse('2026-09-24T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();
const IN_3H = new Date(NOW + 3 * 3_600_000).toISOString();
const REPO = 'ashlrai/binshield';
const REPO_PATH = '/tmp/mirrors/ashlrai__binshield';

function claude(fiveHour: number, weekly: number): SeatCapacity {
  return {
    seatId: 'claude',
    engine: 'claude',
    label: 'Claude',
    free: false,
    windows: [
      { id: 'five_hour', usedPercent: fiveHour, resetsAt: null, resetDescription: 'in 3 hours', limitReached: false },
      { id: 'seven_day', usedPercent: weekly, resetsAt: null, resetDescription: 'Friday 7pm', limitReached: false },
    ],
    signedOut: false,
    reachable: null,
    contextWindow: 200_000,
    observedAt: NOW_ISO,
    spentTodayUsd: null,
  };
}

function grok(used = 10, observedAt: string | null = NOW_ISO): SeatCapacity {
  return {
    seatId: 'grok',
    engine: 'grok',
    label: 'Grok',
    free: false,
    windows: [{ id: 'grok_billing', usedPercent: used, resetsAt: new Date(NOW + 5 * 86_400_000).toISOString(), resetDescription: null, limitReached: false }],
    signedOut: false,
    reachable: null,
    contextWindow: 256_000,
    observedAt,
    spentTodayUsd: null,
  };
}

function codex(used: number, resetsAt: string): SeatCapacity {
  return {
    seatId: 'codex-personal',
    engine: 'codex',
    label: 'Codex',
    free: false,
    windows: [{ id: 'codex_personal_secondary', usedPercent: used, resetsAt, resetDescription: null, limitReached: used >= 100 }],
    signedOut: false,
    reachable: null,
    contextWindow: 400_000,
    observedAt: NOW_ISO,
    spentTodayUsd: null,
  };
}

function local(window = 65_536): SeatCapacity {
  return {
    seatId: FLEET_LOCAL_SEAT_ID,
    engine: 'local',
    label: 'Local fleet',
    free: true,
    windows: [],
    signedOut: false,
    reachable: true,
    contextWindow: window,
    observedAt: null,
    spentTodayUsd: null,
  };
}

function seat(seatId: string, roles: EffectiveSeatPolicy['roles'], enabled = true): EffectiveSeatPolicy {
  return { seatId, enabled, reserveFloorPercent: 0, maxSessionWindowPercent: null, roles };
}

function policy(over: Partial<Pick<EffectivePolicy, 'engines' | 'spend' | 'repos'>> = {}): Pick<EffectivePolicy, 'engines' | 'spend' | 'repos'> {
  return {
    engines: ['local', 'grok-cli', 'claude-cli', 'codex'],
    spend: {
      maxMode: 'balanced',
      meteredUsdPerDay: 0,
      seats: {
        claude: seat('claude', ['producer', 'judge', 'leader']),
        grok: seat('grok', ['producer', 'judge']),
        'codex-personal': seat('codex-personal', ['producer']),
        local: seat('local', ['producer']),
      },
    },
    repos: [{
      nameWithOwner: REPO,
      stage: 'merge',
      enforcement: 'server',
      maxRisk: 'low',
      maxFiles: 4,
      maxLines: 150,
      maxMergesPerDay: 6,
      selfRepo: null,
    }],
    ...over,
  };
}

const ABSENT: OperatorPresence = { present: false, reason: 'Nobody is at the keyboard.', evidenceAt: null };

function lanes(over: Partial<Record<FleetEngine, number>> = {}): Record<FleetEngine, LanePlan> {
  const out = {} as Record<FleetEngine, LanePlan>;
  for (const lane of ['local', 'grok-cli', 'claude-cli', 'codex'] as FleetEngine[]) {
    out[lane] = { lane, slots: over[lane] ?? LANE_DEFAULT_SLOTS[lane], capReason: null };
  }
  return out;
}

function ctx(capacity: SeatCapacity[], over: Partial<DispatchRouterContext> = {}): DispatchRouterContext {
  const budget: BudgetPolicy = defaultBudgetPolicy();
  return {
    nowMs: NOW,
    policy: policy(),
    budget,
    capacity,
    lanes: lanes(),
    laneEngines: { local: 'llama-server' as EngineId, 'grok-cli': 'grok-cli' as EngineId, 'claude-cli': 'claude' as EngineId, codex: 'codex' as EngineId, 'devin-cli': null },
    demotions: [],
    repoOf: (path) => (path === REPO_PATH ? REPO : null),
    tierOf: (engine) => {
      // Registry ids beyond the EngineId union (llama-server, grok-cli) are compared as strings.
      const id: string = engine;
      return id === 'llama-server' || id === 'local-coder' ? 'mid' : id === 'builtin' ? 'local' : 'frontier';
    },
    ...over,
  };
}

function item(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'item-1',
    repo: REPO_PATH,
    source: 'todo',
    title: 'Fix the parser edge case',
    detail: 'Short detail.',
    value: 3,
    effort: 3,
    score: 1,
    tags: [],
    ts: NOW_ISO,
    ...over,
  };
}

const LEGACY_LOCAL: LegacyRoute = { backend: 'builtin' as EngineId, tier: 'local', reason: 'legacy: builtin' };

describe('resident lane auto', () => {
  const prior = 'gpt-6.2-sol', alternative = 'gpt-6.1-sol';
  const accountHint = 'a'.repeat(64);
  const paidSeat = codex(5, IN_3H);
  const included: SeatCapacity = { ...paidSeat, accountHint, subscriptionOnlyBoundary: {
    source: 'codex-siwc-app-credit-control', accountHint, creditsEnabled: false,
    observedAt: NOW_ISO, expiresAt: new Date(NOW + 60_000).toISOString(),
  } };
  const task = item({ tags: ['tier:work'] });
  const row = (model: string): Parameters<typeof indexLaneAutoScores>[0][number] => ({
    lane: 'codex-personal', tier: 'work', work_class: 'feature',
    model, merged: true, reverted: false, ci_first_pass: true, cost_usd: 1,
    sublane: null,
  });
  const evidence = (rows = [row(alternative)], over: Partial<LaneAutoEvidence> = {}): LaneAutoEvidence => ({
    models: new Map([['codex', 'auto']]), registry: [], docs: [], score: indexLaneAutoScores(rows), workClassFor: () => 'feature',
    nativeModels: () => new Set([prior, alternative, 'claude-opus-5-5']), ...over,
  });
  const pick = (input: LaneAutoEvidence, cap = included) =>
    executionForSeat(task, LEGACY_LOCAL, cap, ctx([cap], { laneAuto: input }));

  it('falls back to the tier default without enough comparable samples; honors more specific pins', () => {
    expect(pick(evidence())).toMatchObject({ model: prior, autoModel: { via: 'codex', reason: 'threshold-fallback' } });
    expect(pick(evidence([], { models: new Map([['codex.work', 'auto'], ['codex-personal', prior]]) }))?.autoModel).toBeUndefined();
  });

  it('ranks held merges and CI before observed USD and ignores other tiers, providers, and unknown work classes', () => {
    const rows = [...Array.from({ length: 5 }, () => row(prior)),
      ...Array.from({ length: 5 }, () => ({ ...row(alternative), cost_usd: 0.5 })),
      { ...row(alternative), reverted: true, lane: 'claude' },
      { ...row(alternative), reverted: true, lane: 'codex-cmp' },
      { ...row(alternative), reverted: true, tier: 'fast' },
      { ...row(alternative), reverted: true, work_class: 'repair' },
      { ...row(alternative), reverted: true, work_class: '' }];
    expect(pick(evidence(rows))).toMatchObject({ model: alternative, autoModel: { reason: 'scored',
      candidates: [{ model: alternative, samples: 5, heldMergeRate: 1, firstPassCiRate: 1, usdPerHeldMerge: 0.5 },
        { model: prior, samples: 5 }] } });
    expect(pick(evidence(rows, { workClassFor: () => null }))).toMatchObject({
      model: prior, autoModel: { reason: 'threshold-fallback' },
    });
    rows.push({ ...row(alternative), reverted: true, ci_first_pass: false, cost_usd: 0 });
    expect(pick(evidence(rows))).toMatchObject({ model: prior, autoModel: { reason: 'scored' } });
    rows.pop();
    rows.push({ ...row(alternative), cost_usd: NaN });
    expect(pick(evidence(rows))).toMatchObject({ model: prior, autoModel: { candidates: [
      { model: alternative, usdPerHeldMerge: null }, { model: prior },
    ] } });
  });

  it('never counts broker-share sublane picks as catalog-model samples', () => {
    const fable = { ...row(prior), sublane: 'fable' };
    const rows = [
      ...Array.from({ length: 4 }, () => row(prior)),
      ...Array.from({ length: 5 }, () => fable),
      ...Array.from({ length: 5 }, () => ({ ...row(alternative), cost_usd: 0.5 })),
    ];
    expect(pick(evidence(rows))).toMatchObject({ model: alternative, autoModel: { reason: 'scored',
      candidates: [{ model: alternative, samples: 5 }, { model: prior, samples: 4 }] } });
    expect(pick(evidence([...Array.from({ length: 5 }, () => fable)]))).toMatchObject({
      model: prior, autoModel: { reason: 'threshold-fallback' },
    });
  });

  it('breaks held-merge ties on CI only when every tied model has a recorded rate', () => {
    const rows = (ci: boolean | null, cost: number) => [
      ...Array.from({ length: 5 }, () => ({ ...row(prior), ci_first_pass: ci })),
      ...Array.from({ length: 5 }, () => ({ ...row(alternative), ci_first_pass: true, cost_usd: cost })),
    ];
    expect(pick(evidence(rows(null, 1)))).toMatchObject({ model: prior, autoModel: { candidates: [
      { model: alternative, firstPassCiRate: 1 }, { model: prior, firstPassCiRate: null },
    ] } });
    expect(pick(evidence(rows(null, 0.5)))?.model).toBe(alternative);
    expect(pick(evidence(rows(false, 2)))?.model).toBe(alternative);
  });

  it.each([
    { priorCi: null, alternativeCi: false, alternativeCost: 1, expected: prior },
    { priorCi: null, alternativeCi: false, alternativeCost: 0.5, expected: alternative },
    { priorCi: true, alternativeCi: false, alternativeCost: 0.5, expected: prior },
  ])('compares CI only when all held-merge leaders have a measured rate (case %#)', ({
    priorCi, alternativeCi, alternativeCost, expected,
  }) => {
    const rows = [
      ...Array.from({ length: 5 }, () => ({ ...row(prior), ci_first_pass: priorCi })),
      ...Array.from({ length: 5 }, () => ({ ...row(alternative), ci_first_pass: alternativeCi, cost_usd: alternativeCost })),
    ];
    expect(pick(evidence(rows))).toMatchObject({ model: expected, autoModel: { reason: 'scored',
      candidates: [{ model: alternative, firstPassCiRate: 0 },
        { model: prior, firstPassCiRate: priorCi === null ? null : 1 }] } });
  });

  it('uses first-pass CI for tied models only when both samples have complete CI coverage', () => {
    const priorRows = Array.from({ length: 5 }, () => ({ ...row(prior), ci_first_pass: false }));
    const alternativeRows = Array.from({ length: 5 }, () => row(alternative));
    const partialRows = priorRows.map((entry, index) => ({ ...entry, ci_first_pass: index === 0 ? false : null }));
    expect(pick(evidence([...partialRows, ...alternativeRows]))).toMatchObject({ model: prior, autoModel: { reason: 'scored',
      candidates: [{ model: alternative, firstPassCiRate: 1 }, { model: prior, firstPassCiRate: null }] } });
    expect(pick(evidence([...priorRows, ...alternativeRows])))
      .toMatchObject({ model: alternative, autoModel: { reason: 'scored' } });
    expect(pick(evidence([...partialRows, ...alternativeRows.map(entry => ({ ...entry, cost_usd: 0.5 }))])))
      .toMatchObject({ model: alternative, autoModel: { reason: 'scored' } });
  });

  it.each([
    paidSeat, { ...included, costBasis: 'per-token' as const }, { ...included, costBasis: 'credits' as const },
    { ...included, onDemandEnabled: true },
  ])('holds an auto lane without a non-metered billing boundary (row %#)', cap => {
    expect(pick(evidence(), cap)).toMatchObject({ model: null, autoModel: { reason: 'held', candidates: [] } });
  });

  it('drops deprecated, retired, and unlisted models, including the tier default', () => {
    const docs: LaneAutoEvidence['docs'] = [
      { id: alternative, provider: 'openai', status: 'deprecated', source_url: 'https://developers.openai.com', seen_at: NOW_ISO },
      { id: prior, provider: 'openai', status: 'retired', source_url: 'https://developers.openai.com', seen_at: NOW_ISO },
    ];
    expect(pick(evidence([], { docs }))).toMatchObject({ model: null, autoModel: { reason: 'held', candidates: [] } });
    expect(pick(evidence([], { nativeModels: () => new Set([alternative]) }))).toMatchObject({
      model: null, autoModel: { reason: 'held', candidates: [{ model: alternative, samples: 0 }] },
    });
    expect(pick(evidence([], { nativeModels: () => null }))).toMatchObject({
      model: prior, autoModel: { reason: 'threshold-fallback', candidates: [{ model: prior }] },
    });
  });

  it('excludes explicit-only Fable even when the account lists it', () => {
    const cap: SeatCapacity = { ...claude(5, 15), accountHint, subscriptionOnlyBoundary: {
      source: 'claude-native-extra-usage', accountHint, creditsEnabled: false,
      observedAt: NOW_ISO, expiresAt: new Date(NOW + 60_000).toISOString(),
    } };
    const laneAuto = evidence([], { models: new Map([['claude-cli', 'auto']]),
      nativeModels: () => new Set(['claude-opus-5-5', 'claude-fable-5-2']) });
    expect(executionForSeat(task, LEGACY_LOCAL, cap, ctx([cap], { laneAuto }))).toMatchObject({
      model: 'claude-opus-5-5', autoModel: { candidates: [{ model: 'claude-opus-5-5' }] },
    });
  });
});

describe('exact candidate model identity', () => {
  it('preserves a captured same-engine model unless the operator explicitly changes it', () => {
    const legacy: LegacyRoute = { backend: 'claude', tier: 'frontier', model: 'captured-model', reason: 'captured' };
    const capacity = claude(10, 10);
    expect(executionForSeat(item(), legacy, capacity, ctx([capacity]))?.model).toBe('captured-model');
    const cfg = { foundry: { models: { claude: ' explicit-model ' } } } as AshlrConfig;
    for (const work of [item(), item({ tags: ['outcome-manager'], source: 'goal', effort: 5 })]) {
      expect(executionForSeat(work, legacy, capacity, ctx([capacity], { cfg }))?.model).toBe('explicit-model');
    }
  });

  it('never carries another backend model into the selected local candidate', () => {
    const legacy: LegacyRoute = { backend: 'claude', tier: 'frontier', model: 'cloud-model', reason: 'cloud' };
    const cfg = { foundry: { models: { 'llama-server': 'local-selected-model' } } } as AshlrConfig;
    const execution = executionForSeat(item(), legacy, local(), ctx([local()], { cfg }));
    expect(execution?.backend).toBe('llama-server');
    expect(execution?.model).toBe('local-selected-model');
  });

  it('uses the concrete Grok default for low-difficulty work without a family-based fast substitution', () => {
    const execution = executionForSeat(item({ effort: 1, score: 1 }), LEGACY_LOCAL, grok(), ctx([grok()]));
    expect(execution?.backend).toBe('grok-cli');
    expect(execution?.model).toBe(resolveEngineSpec('grok-cli')?.defaultModel);
  });
});

describe('Claude and the 5-hour window (balanced: 100% ceiling, 0% weekly reserve)', () => {
  it('keeps Claude eligible under the included window and does not treat reserve 0 as paid overage', () => {
    const route = routeWorkItem(item({ tags: ['difficulty:high'] }), LEGACY_LOCAL, ctx([claude(75, 20), grok(), local()]));
    expect(route.hold).toBeNull();
    expect(route.seatDecision?.exclusions.find((e) => e.seatId === 'claude')).toBeUndefined();
    expect(route.backend).toBe('grok-cli');
  });

  it('still excludes Claude when on-demand billing is on, even at reserve 0', () => {
    const seats = [claude(10, 10), grok(), local()];
    const claudeSeat = seats[0]!;
    (claudeSeat as { onDemandEnabled?: boolean }).onDemandEnabled = true;
    const route = routeWorkItem(item({ tags: ['difficulty:high'] }), LEGACY_LOCAL, ctx(seats));
    const excluded = route.seatDecision?.exclusions.find((e) => e.seatId === 'claude');
    expect(excluded?.reasons.join(' ')).toMatch(/paid overage/);
    expect(route.backend).not.toBe('claude');
  });

  it('uses Claude for hard work when the 5-hour window is under the ceiling and the reserve holds', () => {
    const route = routeWorkItem(item({ tags: ['difficulty:high'] }), LEGACY_LOCAL, ctx([claude(40, 30), grok(70)], {
      lanes: lanes({ 'claude-cli': 1 }),
    }));
    expect(route.backend).toBe('claude');
    expect(route.lane).toBe('claude-cli');
  });

  it('keeps Claude off when the grant gives claude-a no producer role, even with headroom', () => {
    const base = policy();
    const p = { ...base, spend: { ...base.spend, seats: { ...base.spend.seats, claude: seat('claude', ['judge', 'leader']) } } };
    const work = item({ tags: ['difficulty:high', 'context:80000'] });
    const capacity = [claude(10, 10), grok(50), local()];
    expect(routeWorkItem(work, LEGACY_LOCAL, ctx(capacity)).seatDecision?.seatId).toBe('claude');
    const route = routeWorkItem(work, LEGACY_LOCAL, ctx(capacity, { policy: p }));
    expect(route.backend).toBe('grok-cli');
    const claudeOut = route.seatDecision?.exclusions.find((e) => e.seatId === 'claude');
    expect(claudeOut?.reasons.join(' ')).toMatch(/no producer role/);
    expect(claudeOut?.details?.map((r) => r.kind)).toEqual(['grant']);
  });
});

describe('Codex waits for its reset', () => {
  it('parks work until the spent window\'s machine resetsAt when Codex is the only seat that fits', () => {
    const big = item({ tags: ['difficulty:high', 'context:150000'] });
    // Local cannot fit 150k; Grok is not connected; Codex is spent until IN_3H.
    const budget: BudgetPolicy = { mode: 'balanced', updatedAt: NOW_ISO, seats: { 'codex-personal': { seatId: 'codex-personal', enabled: true, reservePercent: 0 } } };
    const route = routeWorkItem(big, LEGACY_LOCAL, ctx([codex(100, IN_3H), local()], { budget }));
    expect(route.hold?.kind).toBe('park');
    expect(route.hold?.nextEligibleAt).toBe(IN_3H);
    expect(route.backend).not.toBe('llama-server');
  });

  it.each([null, true])('opens grant-authorized Codex lanes with directive %s', async (codexEnabled) => {
    const planned = await planLanes({
      policy: policy(),
      directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: null, codexEnabled },
      presence: ABSENT,
      localServingSlots: 4,
      engineUnavailable: {},
    });
    expect(planned.codex).toEqual({ lane: 'codex', slots: 2, capReason: null });
  });

  it('opens eligible Codex without a Leader directive, but preserves explicit Off', async () => {
    const input = {
      policy: policy(), directives: null,
      presence: ABSENT,
      localServingSlots: 4,
      engineUnavailable: {},
    };
    const open = await planLanes(input);
    expect(open.codex.slots).toBe(2);
    const capacity = [codex(20, IN_3H)];
    const work = item({ tags: ['difficulty:high', 'context:150000'] });
    expect(routeWorkItem(work, LEGACY_LOCAL, ctx(capacity, { lanes: open })).backend).toBe('codex');
    const off = await planLanes({ ...input, directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: null, codexEnabled: false } });
    expect(off.codex).toEqual({ lane: 'codex', slots: 0, capReason: 'The Leader has switched Codex lanes off.' });
    expect(routeWorkItem(work, LEGACY_LOCAL, ctx(capacity, { lanes: off })).hold?.kind).toBe('park');
  });

  it.each(['off', 'stale', 'unknown', 'exhausted'] as const)('still denies Codex with %s account evidence despite an open lane', async (state) => {
    const reading = codex(state === 'exhausted' ? 100 : 20, IN_3H);
    if (state === 'stale') reading.observedAt = new Date(NOW - 60 * 60_000).toISOString();
    if (state === 'unknown') { reading.observedAt = null; reading.windows = []; }
    const budget = defaultBudgetPolicy();
    if (state === 'off') budget.seats[reading.seatId] = { seatId: reading.seatId, enabled: false, reservePercent: 0 };
    const planned = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {} });
    const route = routeWorkItem(item({ tags: ['difficulty:high', 'context:150000'] }), LEGACY_LOCAL, ctx([reading], { budget, lanes: planned }));
    expect(planned.codex.slots).toBe(2);
    expect(route.hold?.kind).toBe('park');
    expect(route.backend).toBe('builtin');
  });

  it('keeps Codex grant roles and unavailable-engine checks authoritative', async () => {
    const input = { policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {} };
    const p = policy();
    p.spend.seats = { ...p.spend.seats, 'codex-personal': seat('codex-personal', ['judge']) };
    expect((await planLanes({ ...input, policy: p })).codex.slots).toBe(0);
    expect((await planLanes({ ...input, engineUnavailable: { codex: 'Account-bound native adapter unavailable.' } })).codex).toMatchObject({ slots: 0, capReason: 'Account-bound native adapter unavailable.' });
  });

  it('routes to Codex once its window has headroom and its lane is open', () => {
    const budget: BudgetPolicy = { mode: 'balanced', updatedAt: NOW_ISO, seats: { 'codex-personal': { seatId: 'codex-personal', enabled: true, reservePercent: 0 } } };
    const route = routeWorkItem(item({ tags: ['difficulty:high', 'context:150000'] }), LEGACY_LOCAL, ctx([codex(20, IN_3H), local()], { budget }));
    expect(route.hold).toBeNull();
    expect(route.backend).toBe('codex');
  });
});

describe('split items never go local', () => {
  it('holds as `split` when the work fits no seat at all — never downgraded to a local model', () => {
    const route = routeWorkItem(item({ tags: ['context:900000'] }), LEGACY_LOCAL, ctx([claude(10, 10), grok(), local()]));
    expect(route.hold?.kind).toBe('split');
    expect(route.hold?.reason).toMatch(/never handed to a local model/);
    expect(route.lane).toBeNull();
  });

  it('parks (not local) when only a budget-held frontier seat could fit it', () => {
    // 120k fits Grok's 256k window but not the 64k local slot; Grok's reading is stale.
    const stale = new Date(NOW - 60 * 60_000).toISOString();
    const route = routeWorkItem(item({ tags: ['context:120000'] }), LEGACY_LOCAL, ctx([grok(10, stale), local()]));
    expect(route.hold?.kind).toBe('park');
    expect(route.backend).toBe('builtin');
    expect(route.lane).toBeNull();
    expect(route.seatDecision?.exclusions.find((e) => e.seatId === FLEET_LOCAL_SEAT_ID)?.reasons.join(' ')).toMatch(/context/);
  });

  it('sends small work to the local fleet (free, fits)', () => {
    const route = routeWorkItem(item({ effort: 1 }), LEGACY_LOCAL, ctx([grok(), local()]));
    expect(route.hold).toBeNull();
    expect(route.lane).toBe('local');
    // A planning-only legacy engine must not absorb the qualified local lane.
    expect(route.backend).toBe('llama-server');
  });

  it.each(['llama-server', 'local-coder'] as const)('binds local runtime evidence to the capable %s producer, preserving a real local pin', (engine) => {
    const context = ctx([local()], { laneEngines: { ...ctx([]).laneEngines, local: engine } });
    expect(routeWorkItem(item(), LEGACY_LOCAL, context)).toMatchObject({ backend: engine, lane: 'local', hold: null });
    const pinned: LegacyRoute = { backend: engine, tier: 'mid', model: 'exact-local-model', reason: 'local pin' };
    expect(routeWorkItem(item(), pinned, context)).toMatchObject({ backend: engine, model: 'exact-local-model', lane: 'local', hold: null });
  });

  it('rejects a planning-only injected local producer, then uses an eligible coding account', () => {
    const context = ctx([local(), grok()], { laneEngines: { ...ctx([]).laneEngines, local: 'builtin' } });
    const route = routeWorkItem(item(), LEGACY_LOCAL, context);
    expect(route).toMatchObject({ backend: 'grok-cli', lane: 'grok-cli', hold: null });
    expect(route.seatDecision?.exclusions.find(e => e.seatId === FLEET_LOCAL_SEAT_ID)?.reasons.join(' ')).toMatch(/tool-capable local producer/);
    const onlyLocal = routeWorkItem(item(), LEGACY_LOCAL, { ...context, capacity: [local()] });
    expect(onlyLocal.hold?.kind).toBe('park');
    expect(onlyLocal.lane).toBeNull();
  });

  it('has no coding lane when only builtin is allowed, including a configured builtin fleet runtime', () => {
    const resolved = resolveLaneEngines({ allowedBackends: ['builtin'], installed: () => true, localFleetEngine: 'builtin' });
    expect(resolved.engines.local).toBeNull();
    const route = routeWorkItem(item(), LEGACY_LOCAL, ctx([local()], { laneEngines: resolved.engines }));
    expect(route.hold?.kind).toBe('park');
    expect(route.lane).toBeNull();
  });

  it('uses the lane engine when the legacy engine is in another lane', () => {
    const legacyCloud: LegacyRoute = { backend: 'claude' as EngineId, tier: 'frontier', reason: 'legacy: claude' };
    const route = routeWorkItem(item({ effort: 1 }), legacyCloud, ctx([grok(), local()]));
    expect(route.lane).toBe('local');
    expect(route.backend).toBe('llama-server');
  });
});

describe('lane cap reasons are plain sentences at the source', () => {
  it('does not open the native Claude producer lane with an API-only seat', async () => {
    expect(laneOfSeat({ engine: 'claude-api' })).toBeNull();
    const p = policy();
    p.spend.seats = { 'claude-api': seat('claude-api', ['producer']) };
    const planned = await planLanes({ policy: p, directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {} });
    expect(planned['claude-cli'].slots).toBe(0);
  });
  // The Verse UI prints these as they arrive, so the router must never write
  // "slot(s)", an action class, or a lane id like "grok-cli" into them.
  const plan = async (over: Partial<Parameters<typeof planLanes>[0]>) => await planLanes({
    policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {}, ...over,
  });

  it('pluralises counts by the number', async () => {
    expect(countOf(0, 'slot')).toBe('0 slots');
    expect(countOf(1, 'local slot')).toBe('1 local slot');
    expect(countOf(2, 'local slot')).toBe('2 local slots');
    expect((await plan({ localServingSlots: 1 })).local.capReason).toBe('The local runtime serves 1 slot.');
    expect((await plan({ localServingSlots: 0 })).local.capReason).toBe('The local runtime serves 0 slots.');
    expect((await plan({ localServingSlots: 3 })).local.capReason).toBe('The local runtime serves 3 slots.');
  });

  it('names lanes as the operator does and keeps the machine-readable lane id', async () => {
    const one = await plan({ directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: 1, codexEnabled: null } });
    expect(one['grok-cli']).toEqual({ lane: 'grok-cli', slots: 1, capReason: 'The Leader set 1 Grok lane.' });
    const three = await plan({ directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: 3, codexEnabled: null } });
    expect(three['grok-cli'].capReason).toBe('The Leader set 3 Grok lanes.');
    for (const lane of Object.values(await plan({}))) {
      expect(lane.capReason ?? '', lane.lane).not.toMatch(/\(s\)|class-[A-Z]|grok-cli|claude-cli|\bcodex\b/);
    }
  });
});

describe('presence caps', () => {
  it.each([33, 64, 128, Number.MAX_SAFE_INTEGER])('uses %s measured local slots while absent', async (slots) => {
    const planned = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: slots, engineUnavailable: {} });
    expect(planned.local).toEqual({ lane: 'local', slots, capReason: `The local runtime serves ${slots} slots.` });
  });

  it.each([null, NaN, Infinity, -1, 33.5, Number.MAX_SAFE_INTEGER + 1])('holds local dispatch with missing or invalid capacity %s', async (slots) => {
    const planned = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: slots, engineUnavailable: {} });
    expect(planned.local).toMatchObject({ slots: 0, capReason: 'The local runtime has no usable serving-slot reading.' });
  });

  it('still enforces presence, grant exclusion and unavailable engines on a wide runtime', async () => {
    const input = { policy: policy(), directives: null, presence: { present: true, reason: 'An active chat', evidenceAt: NOW_ISO }, localServingSlots: 64, engineUnavailable: {} };
    expect((await planLanes(input)).local).toMatchObject({ slots: 2, capReason: expect.stringMatching(/You are active/) });
    expect((await planLanes({ ...input, presence: { present: null, reason: 'Unknown', evidenceAt: null } })).local).toMatchObject({ slots: 2, capReason: expect.stringMatching(/Presence is unknown/) });
    expect((await planLanes({ ...input, policy: policy({ engines: ['codex'] }) })).local.slots).toBe(0);
    expect((await planLanes({ ...input, engineUnavailable: { local: 'Runtime unavailable' } })).local).toMatchObject({ slots: 0, capReason: 'Runtime unavailable' });
  });

  it('protects the local runtime while keeping the Claude producer lane available when present', async () => {
    const present: OperatorPresence = { present: true, reason: 'A Verse chat turn is running.', evidenceAt: NOW_ISO };
    const planned = await planLanes({ policy: policy(), directives: null, presence: present, localServingSlots: 4, engineUnavailable: {} });
    expect(planned.local.slots).toBe(2);
    expect(planned.local.capReason).toMatch(/You are active/);
    expect(planned['claude-cli'].slots).toBe(1);
  });

  it('treats unknown presence as present', async () => {
    const unknown: OperatorPresence = { present: null, reason: 'Claude Code activity could not be read.', evidenceAt: null };
    const planned = await planLanes({ policy: policy(), directives: null, presence: unknown, localServingSlots: 4, engineUnavailable: {} });
    expect(planned.local.slots).toBe(2);
    expect(planned.local.capReason).toMatch(/Presence is unknown/);
    expect(planned['claude-cli'].slots).toBe(1);
  });

  it.each([true, null])('routes eligible Claude work with presence %s using actual account limits', async (present) => {
    const planned = await planLanes({ policy: policy(), directives: null, presence: { present, reason: 'Interactive state', evidenceAt: null }, localServingSlots: 4, engineUnavailable: {} });
    const work = item({ tags: ['difficulty:high', 'context:150000'] });
    expect(routeWorkItem(work, LEGACY_LOCAL, ctx([claude(20, 20)], { lanes: planned })).backend).toBe('claude');
    for (const reading of [claude(100, 20), claude(20, 100)]) {
      const held = routeWorkItem(work, LEGACY_LOCAL, ctx([reading], { lanes: planned }));
      expect(held.hold?.kind).toBe('park');
      expect(held.backend).toBe('builtin');
    }
  });

  it('runs the full local width when absent, bounded by the runtime\'s serving slots', async () => {
    const full = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {} });
    expect(full.local.slots).toBe(4);
    expect(full.local.capReason).toBeNull();
    const three = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: 3, engineUnavailable: {} });
    expect(three.local.slots).toBe(3);
  });

  it('uses the admitted Grok directive without an invented default maximum', async () => {
    const planned = await planLanes({
      policy: policy(),
      directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: 9, codexEnabled: null },
      presence: ABSENT,
      localServingSlots: 4,
      engineUnavailable: {},
    });
    expect(planned['grok-cli'].slots).toBe(9);
    const bounded = await planLanes({
      policy: policy(), directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: 9, codexEnabled: null },
      presence: ABSENT, localServingSlots: 4, engineUnavailable: {}, admittedBatchCapacity: 6,
    });
    expect(bounded['grok-cli'].slots).toBe(6);
  });

  it('closes every lane outside the grant\'s current stage', async () => {
    const planned = await planLanes({ policy: policy({ engines: ['local'] }), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {} });
    expect(planned['grok-cli'].slots).toBe(0);
    expect(planned['grok-cli'].capReason).toBe("The grant's current rollout stage does not include Grok.");
    expect(planned.local.slots).toBe(4);
  });

  it('closes a lane whose engine is not installed or allowed', async () => {
    const engines = resolveLaneEngines({ allowedBackends: ['builtin', 'claude'], installed: () => true, localFleetEngine: null });
    expect(engines.engines['grok-cli']).toBeNull();
    expect(engines.unavailable['grok-cli']).toMatch(/not in foundry.allowedBackends/);
    expect(engines.engines.local).toBeNull();
    expect(engines.unavailable.local).toMatch(/No free local engine/);
    const planned = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: engines.unavailable });
    expect(planned['grok-cli'].slots).toBe(0);
  });
});

describe('grant scope and backpressure demotion', () => {
  it('holds work for a repo outside the current rollout stage', () => {
    const other = item({ repo: '/tmp/mirrors/ashlrai__other' });
    const route = routeWorkItem(other, LEGACY_LOCAL, ctx([grok(), local()], {
      repoOf: (path) => (path === '/tmp/mirrors/ashlrai__other' ? 'ashlrai/other' : REPO),
    }));
    expect(route.hold?.kind).toBe('park');
    expect(route.hold?.reason).toMatch(/not in the grant's current rollout stage/);
  });

  it('holds work whose repo has no GitHub identity', () => {
    const route = routeWorkItem(item({ repo: '/tmp/unknown' }), LEGACY_LOCAL, ctx([grok(), local()]));
    expect(route.hold?.reason).toMatch(/no GitHub identity/);
  });

  it('skips a demoted engine × repo × kind route and takes the next candidate', () => {
    const capacity = [grok(10), claude(50, 40)];
    expect(routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity)).lane).toBe('grok-cli');
    const route = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      demotions: [{ engine: 'grok-cli', repo: REPO, kind: 'todo', since: NOW_ISO, until: IN_3H, reason: '3 consecutive rejects.' }],
    }));
    expect(route.lane).toBe('claude-cli');
    const grokOut = route.seatDecision?.exclusions.find((e) => e.seatId === 'grok');
    expect(grokOut?.reasons.join(' ')).toMatch(/demoted until/);
    // 3.10.1: the same reason as data — its end is `resetsAt`, not prose.
    expect(grokOut?.details).toEqual([{ kind: 'demoted', text: `This route (grok-cli on ${REPO} for todo work) is demoted: 3 consecutive rejects.`, resetsAt: IN_3H }]);
  });
});

describe('routing weights reach the seat ranking', () => {
  // Explicit category/headroom facts exercise ranking only: a credits label
  // does not authorize spending or prove a native account's billing boundary.
  it('trades reported headroom for included funding when lambdaCost rises', () => {
    const capacity: SeatCapacity[] = [
      { ...grok(10), costBasis: 'credits' },
      { ...claude(10, 10), costBasis: 'subscription' },
    ];
    const pinned = {
      mode: 'balanced' as const,
      updatedAt: NOW_ISO,
      seats: {
        claude: { seatId: 'claude', enabled: true, reservePercent: 40, maxSessionWindowPercent: 70 },
        grok: { seatId: 'grok', enabled: true, reservePercent: 0 },
      },
    };
    const baseline = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      budget: pinned,
      weights: { lambdaCost: 1, lambdaPressure: 1, lambdaLatency: 0.25 },
    }));
    expect(baseline.lane).toBe('grok-cli');
    expect(baseline.seatDecision?.candidates).toEqual(['grok', 'claude']);
    const cheap = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      budget: pinned,
      weights: { lambdaCost: 3, lambdaPressure: 1, lambdaLatency: 0.25 },
    }));
    expect(cheap.lane).toBe('claude-cli');
    expect(cheap.seatDecision?.candidates).toEqual(['claude', 'grok']);
  });
});

describe('learned seat penalties reach the seat ranking', () => {
  const capacity: SeatCapacity[] = [
    { ...grok(10), costBasis: 'credits' },
    { ...claude(10, 10), costBasis: 'subscription' },
  ];
  const pinned = {
    mode: 'balanced' as const,
    updatedAt: NOW_ISO,
    seats: {
      claude: { seatId: 'claude', enabled: true, reservePercent: 40, maxSessionWindowPercent: 70 },
      grok: { seatId: 'grok', enabled: true, reservePercent: 0 },
    },
  };

  it('demotes the seat the pooled outcome record penalizes and keeps the provenance note', () => {
    const baseline = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, { budget: pinned }));
    expect(baseline.seatDecision?.candidates).toEqual(['grok', 'claude']);
    const learned = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      budget: pinned,
      learnedPenalty: { grok: 1 },
      learningNote: 'Fleet outcome learning ranked seats using their recorded merge outcomes.',
    }));
    expect(learned.seatDecision?.candidates).toEqual(['claude', 'grok']);
    expect(learned.lane).toBe('claude-cli');
    expect(learned.seatDecision?.why).toContain('Fleet outcome learning ranked seats');
  });

  it('leaves the ranking byte-identical when the evidence map is empty or names no seat', () => {
    const baseline = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, { budget: pinned }));
    const learnedCases: Readonly<Record<string, number>>[] = [{}, { 'codex-personal': 1 }];
    for (const learnedPenalty of learnedCases) {
      const route = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, { budget: pinned, learnedPenalty }));
      expect(route.seatDecision?.candidates).toEqual(baseline.seatDecision?.candidates);
      expect(route.backend).toBe(baseline.backend);
      expect(route.seatDecision?.why).toBe(baseline.seatDecision?.why);
    }
  });

  it('lets the item repo override the pooled penalty for covered resources', () => {
    const pooled = {
      budget: pinned,
      learnedPenalty: { grok: 1 },
      learningNote: 'Fleet outcome learning ranked seats using their recorded merge outcomes.',
    };
    // The fleet-wide record penalizes grok, flipping the baseline order.
    const flipped = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, pooled));
    expect(flipped.seatDecision?.candidates).toEqual(['claude', 'grok']);
    // On this repo grok's own record is clean (penalty 0 = repo-best), so the
    // repo-scoped map restores it ahead of claude; a repo with no evidence
    // keeps the pooled verdict.
    const restored = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      ...pooled,
      penaltyForRepo: (repo) => (repo === REPO ? { grok: 0 } : undefined),
    }));
    expect(restored.seatDecision?.candidates).toEqual(['grok', 'claude']);
    // A repo the evidence has nothing for keeps the pooled verdict.
    const uncovered = routeWorkItem(item({ effort: 3 }), LEGACY_LOCAL, ctx(capacity, {
      ...pooled,
      penaltyForRepo: () => undefined,
    }));
    expect(uncovered.seatDecision?.candidates).toEqual(['claude', 'grok']);
  });
});

describe('lanes and requests', () => {
  const cfg = { user: { id: 't', name: 'T' } } as unknown as AshlrConfig;

  it('maps engines to lanes by locality AND spend', () => {
    expect(fleetLaneOf('grok-cli', cfg)).toBe('grok-cli');
    expect(fleetLaneOf('claude', cfg)).toBe('claude-cli');
    expect(fleetLaneOf('codex', cfg)).toBe('codex');
    // The per-token xAI API is never a fleet lane.
    expect(fleetLaneOf('grok', cfg)).toBeNull();
    // Local process, but handed paid credentials: not local capacity.
    expect(fleetLaneOf('ashlrcode', cfg)).toBeNull();
    expect(fleetLaneOf('builtin', cfg)).toBe('local');
    expect(fleetLaneOf('llama-server', cfg)).toBe('local');
    const remote = {
      foundry: {
        engines: {
          'local-coder': {
            id: 'local-coder', kind: 'api-model', tier: 'mid',
            api: { envKey: '', defaultBaseUrl: 'https://api.example.com/v1', defaultModel: 'm', protocol: 'openai' },
          },
        },
      },
    } as unknown as AshlrConfig;
    expect(fleetLaneOf('local-coder', remote)).toBeNull();
  });

  it('derives difficulty from tags, effort and source', () => {
    expect(difficultyOf({ effort: 1, source: 'todo', tags: [] })).toBe('low');
    expect(difficultyOf({ effort: 3, source: 'todo', tags: [] })).toBe('medium');
    expect(difficultyOf({ effort: 4, source: 'todo', tags: [] })).toBe('high');
    expect(difficultyOf({ effort: 1, source: 'invent', tags: [] })).toBe('high');
    expect(difficultyOf({ effort: 5, source: 'todo', tags: ['difficulty:low'] })).toBe('low');
  });

  it('builds an autonomous request with a context estimate (or the tagged size)', () => {
    const request = routingRequestFor(item({ source: 'lint', effort: 1 }));
    expect(request.autonomous).toBe(true);
    expect(request.task).toBe('bulk');
    expect(request.contextTokens).toBeGreaterThan(8_000);
    expect(routingRequestFor(item({ tags: ['context:42000'] })).contextTokens).toBe(42_000);
  });

  it('picks best-of-N candidates from distinct engines, grok first', () => {
    const open = lanes();
    const engines = { local: 'llama-server' as EngineId, 'grok-cli': 'grok-cli' as EngineId, 'claude-cli': null, codex: null, 'devin-cli': null };
    expect(bestOfNCandidates(open, engines, ['llama-server' as EngineId, 'local-coder' as EngineId])).toEqual(['grok-cli', 'llama-server', 'local-coder']);
    expect(bestOfNCandidates(open, engines, ['llama-server' as EngineId, 'llama-server' as EngineId])).toEqual(['grok-cli', 'llama-server']);
    expect(bestOfNCandidates(lanes({ 'grok-cli': 0 }), engines, ['llama-server' as EngineId])).toEqual([]);
  });
});

describe('grant seats (mirrors B-U1 standingSeatFor)', () => {
  it('answers exactly like authority/effective-config.ts standingSeatFor', () => {
    const withWildcard = policy().spend;
    const { local: _wildcard, ...rest } = withWildcard.seats;
    const withoutWildcard = { ...withWildcard, seats: rest };
    const exactLocal = { ...withWildcard, seats: { ...withWildcard.seats, 'local:qwen': seat('local:qwen', ['judge']) } };
    const ids = ['claude', 'claude-b', 'grok', 'grok-2', 'codex-personal', 'codex-work', 'local', 'local:qwen', 'local:other', 'mystery', 'LOCAL:caps'];
    for (const spend of [withWildcard, withoutWildcard, exactLocal]) {
      for (const id of ids) expect(grantSeatFor(spend, id)).toEqual(standingSeatFor(spend, id));
    }
    // A local-runtime seat falls back to the `local` wildcard; a paid one never does.
    expect(grantSeatFor(withWildcard, 'local:other')?.seatId).toBe('local');
    expect(grantSeatFor(withWildcard, 'claude-b')).toBeNull();
    // An exact entry wins over the wildcard.
    expect(grantSeatFor(exactLocal, 'local:qwen')?.roles).toEqual(['judge']);
  });

  it('routes to a local seat the grant covers only through its `local` wildcard', () => {
    const tagged: SeatCapacity = { ...local(), seatId: 'local:qwen' };
    const route = routeWorkItem(item({ effort: 1 }), LEGACY_LOCAL, ctx([tagged]));
    expect(route.hold).toBeNull();
    expect(route.lane).toBe('local');
    expect(route.seatDecision?.seatId).toBe('local:qwen');
  });
});

// ---------------------------------------------------------------------------
// Review c15: best-of-N candidates are charged against the lanes.
// ---------------------------------------------------------------------------

describe('best-of-N lane accounting (review c15)', () => {
  const CFG15 = { foundry: { models: { 'llama-server': 'qwen3-coder' } } } as unknown as AshlrConfig;
  const planned = {
    run: true as const,
    reason: 'planned' as const,
    candidates: [
      { engine: 'grok-cli' as EngineId },
      { engine: 'llama-server' as EngineId, model: 'q' },
      { engine: 'llama-server' as EngineId, model: 'q' },
    ],
  };
  const zero = { local: 0, 'grok-cli': 0, 'claude-cli': 0, codex: 0, 'devin-cli': 0 };

  it('reserves fan-out slots only when a fan-out is plausible, always leaving the pool a local slot', () => {
    expect(planFanoutReserve(lanes({ local: 2 }), false)).toEqual(zero);
    expect(planFanoutReserve(lanes({ local: 2 }), true)).toMatchObject({ local: 1, 'grok-cli': 1, 'claude-cli': 0, codex: 0 });
    expect(planFanoutReserve(lanes({ local: 4 }), true).local).toBe(FANOUT_LOCAL_EXTRA_MAX);
    expect(planFanoutReserve(lanes({ local: 1, 'grok-cli': 1 }), true)).toEqual(zero);
  });

  it('a grok-routed item uses its own slot for Grok and only reserved turns for local candidates', () => {
    const fitted = fitBestOfNToLanes(planned, 'grok-cli', { ...zero, local: 1 }, CFG15);
    expect(fitted.run).toBe(true);
    expect(fitted.candidates.map((c) => c.engine)).toEqual(['grok-cli', 'llama-server']);
    expect(fitted.laneCharge).toEqual({ ...zero, local: 1 });
  });

  it('a local-routed item runs one local candidate on its own slot and charges the frontier lane', () => {
    const fitted = fitBestOfNToLanes(planned, 'local', { ...zero, 'grok-cli': 1 }, CFG15);
    expect(fitted.candidates.map((c) => c.engine)).toEqual(['grok-cli', 'llama-server']);
    expect(fitted.laneCharge).toEqual({ ...zero, 'grok-cli': 1 });
  });

  it('no reserve ⇒ no fan-out (engine diversity cannot be met), never an over-cap run', () => {
    expect(fitBestOfNToLanes(planned, 'grok-cli', zero, CFG15)).toMatchObject({ run: false, reason: 'no-engine-diversity', candidates: [], laneCharge: zero });
  });

  it('planStandingBestOfN applies the budget when given one', () => {
    const plan = planStandingBestOfN({
      item: { effort: 5, source: 'todo', tags: [] },
      route: { hold: null, lane: 'grok-cli' },
      lanes: lanes({ local: 2 }),
      laneEngines: { local: 'llama-server' as EngineId, 'grok-cli': 'grok-cli' as EngineId, 'claude-cli': null, codex: null, 'devin-cli': null },
      mode: 'balanced',
      weights: { lambdaCost: 1, lambdaPressure: 1, lambdaLatency: 1, bonThreshold: 'high' },
      priorFailures: 0,
      grokAllowed: true,
      claudeAllowed: false,
      fanoutBudget: { ...zero, local: 1 },
      cfg: CFG15,
    });
    expect(plan.run).toBe(true);
    expect(plan.candidates.filter((c) => String(c.engine) === 'llama-server')).toHaveLength(1);
    expect(plan.laneCharge.local).toBe(1);
  });

  it('predicts a fan-out from difficulty or a prior failure', () => {
    expect(anyFanoutCandidate([{ id: 'a', effort: 1, source: 'todo', tags: [] }], 'high', () => 0)).toBe(false);
    expect(anyFanoutCandidate([{ id: 'a', effort: 5, source: 'todo', tags: [] }], 'high', () => 0)).toBe(true);
    expect(anyFanoutCandidate([{ id: 'a', effort: 1, source: 'todo', tags: [] }], 'high', () => 1)).toBe(true);
    expect(anyFanoutCandidate([{ id: 'a', effort: 3, source: 'todo', tags: [] }], 'medium', () => 0)).toBe(true);
  });
});


describe('operator Grok preference and finite dispatch capacity', () => {
  const plan = async (maxGrokLanes: number | null, desired: number | null, admittedBatchCapacity = 64) => await planLanes({
    policy: policy(), presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
    directives: { v: 1, updatedAt: NOW_ISO, routerTuning: null, grokLanes: desired, codexEnabled: null },
    leaderPreferences: resolveLeaderPreferences({ foundry: { leaderPreferences: { maxGrokLanes } } } as AshlrConfig),
    admittedBatchCapacity,
  });
  it('admits more than4 without imposing one-session-per-account, and keeps null directive concrete2', async () => {
    expect((await plan(20, 17))['grok-cli'].slots).toBe(17);
    expect((await plan(null, 17))['grok-cli'].slots).toBe(17);
    expect((await plan(null, null))['grok-cli'].slots).toBe(2);
    expect((await plan(5, 17))['grok-cli'].slots).toBe(5);
  });
  it('bounds huge representable directives by the actual finite batch and holds unavailable policy', async () => {
    expect((await plan(null, Number.MAX_SAFE_INTEGER, 12))['grok-cli'].slots).toBe(12);
    const input = { policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
      leaderPreferences: unavailableLeaderPreferences(), admittedBatchCapacity: 12 };
    expect((await planLanes(input))['grok-cli']).toMatchObject({ slots: 0, capReason: expect.stringMatching(/could not be checked/) });
    expect((await plan(null, 17, NaN))['grok-cli'].slots).toBe(0);
    expect((await plan(null, 17, 0))['grok-cli'].slots).toBe(0);
    expect((await planLanes({ ...input, leaderPreferences: resolveLeaderPreferences(), policy: policy({ engines: ['local'] }) }))['grok-cli'].slots).toBe(0);
  });
  it('uses existing configured pool/batch defaults and finite journal capacity without allocating workers', () => {
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: null, parallel: null } } as AshlrConfig)).toBe(64);
    expect(grokDispatchBatchCapacity({ daemon: { mode: 'continuous', perTickItems: null, maxConcurrent: null, concurrency: { cloud: null, total: 1 } } } as AshlrConfig)).toBe(64);
    expect(grokDispatchBatchCapacity({ daemon: { mode: 'continuous', perTickItems: null, maxConcurrent: 5, concurrency: { cloud: null, total: null } } } as AshlrConfig)).toBe(5);
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: null, parallel: null, maxConcurrent: null, concurrency: { cloud: 1, total: null } } } as AshlrConfig)).toBe(1);
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: null, parallel: 2, maxConcurrent: null, concurrency: { cloud: null, total: null } } } as AshlrConfig)).toBe(2);
    resetAdaptiveThroughput();
    // Unset daemon counts follow the adaptive first ramp step, not the lane default of 2.
    expect(grokDispatchBatchCapacity({} as AshlrConfig)).toBe(ADAPTIVE_START_LEVEL);
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: 20, parallel: 17 } } as AshlrConfig)).toBe(17);
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: Number.MAX_SAFE_INTEGER, parallel: Number.MAX_SAFE_INTEGER } } as AshlrConfig)).toBe(64);
    expect(grokDispatchBatchCapacity({ daemon: { mode: 'continuous', perTickItems: 20, concurrency: { cloud: 17, total: 18 } } } as AshlrConfig)).toBe(17);
    expect(grokDispatchBatchCapacity({ daemon: { perTickItems: 20, parallel: 0 } } as AshlrConfig)).toBe(0);
  });
});


describe('shared outcome manager routing', () => {
  const manager = () => item({ id: 'outcome-manager:outcome:basis', source: 'goal',
    effort: 5, score: 25, tags: ['outcome-manager', 'difficulty:high'] });
  it('resolves the concrete manager model when no model override is configured', () => {
    const route = routeWorkItem(manager(), LEGACY_LOCAL, ctx([grok()]));
    expect(route.hold).toBeNull();
    expect(route.model).toBe(resolveEngineSpec(route.backend)?.defaultModel);
    expect(route.model).toEqual(expect.any(String));
  });
  it('keeps an eligible cheaper native Manager instead of requiring frontier tier', () => {
    const capacity: SeatCapacity[] = [
      { ...grok(40), costBasis: 'credits' },
      { ...claude(10, 10), costBasis: 'subscription' },
    ];
    const route = routeWorkItem(manager(), LEGACY_LOCAL, ctx(capacity, {
      tierOf: engine => String(engine) === 'grok-cli' ? 'frontier' : 'mid',
    }));
    expect(route.hold).toBeNull();
    expect(route.backend).toBe('claude'); expect(route.tier).toBe('mid');
    expect(route.seatDecision?.seatId).toBe('claude');
    expect(route.model).toBe(resolveEngineSpec('claude')?.defaultModel);
    expect(route.seatDecision?.exclusions.some(row => row.reasons.some(reason => reason.includes('frontier manager')))).toBe(false);
    expect(routeWorkItem(manager(), LEGACY_LOCAL, ctx(capacity, {
      tierOf: engine => String(engine) === 'claude' ? 'frontier' : 'mid',
    })).seatDecision?.seatId).toBe('claude');
  });
  it('admits qualified non-frontier execution using the same grant and fit checks', () => {
    const route = routeWorkItem(manager(), LEGACY_LOCAL, ctx([grok(), local()], { tierOf: () => 'mid' }));
    expect(route.hold).toBeNull(); expect(route.backend).toBe('grok-cli'); expect(route.tier).toBe('mid');
    expect(route.model).toEqual(expect.any(String));
  });
  it('admits the selected tool-capable local Manager with its actual configured model and tier', () => {
    const cfg = { foundry: { models: { 'llama-server': 'selected-local-model' } } } as unknown as AshlrConfig;
    const route = routeWorkItem({ ...manager(), tags: [...manager().tags, 'context:20000'] }, LEGACY_LOCAL, ctx([local()], { cfg, tierOf: () => 'local' }));
    expect(route.hold).toBeNull(); expect(route.backend).toBe('llama-server');
    expect(route.model).toBe('selected-local-model'); expect(route.tier).toBe('local');
    expect(route.seatDecision?.seatId).toBe(FLEET_LOCAL_SEAT_ID);
  });
  it('keeps local Manager admission behind producer grants and measured context fit', () => {
    const base = policy();
    const noProducer = { ...base, spend: { ...base.spend, seats: { ...base.spend.seats, local: seat('local', ['judge']) } } };
    expect(routeWorkItem(manager(), LEGACY_LOCAL, ctx([local()], { policy: noProducer })).hold).not.toBeNull();
    expect(routeWorkItem({ ...manager(), tags: [...manager().tags, 'context:150000'] }, LEGACY_LOCAL, ctx([local()])).hold?.kind).toBe('split');
  });
  it('uses an admitted Devin CLI overflow Manager and keeps its actual middle tier', () => {
    const base = policy();
    const p = { ...base, engines: [...base.engines, 'devin' as const], spend: { ...base.spend,
      seats: { ...base.spend.seats, devin: seat('devin', ['producer']) } } };
    const context = ctx([], { policy: p, tierOf: () => 'mid',
      lanes: { ...lanes(), 'devin-cli': { lane: 'devin-cli', slots: 1, capReason: null } },
      laneEngines: { ...ctx([]).laneEngines, 'devin-cli': 'devin-cli' as EngineId } });
    const route = routeWorkItem(manager(), LEGACY_LOCAL, context);
    expect(route.hold).toBeNull(); expect(route.backend).toBe('devin-cli'); expect(route.tier).toBe('mid');
    expect(route.seatDecision?.seatId).toBe('devin'); expect(route.model).toEqual(expect.any(String));
    const auto = routeWorkItem(manager(), LEGACY_LOCAL, { ...context, laneAuto: {
      models: new Map([['devin-cli', 'auto']]), registry: [], docs: [], score: indexLaneAutoScores([]),
      nativeModels: () => new Set(['swe-2-1']),
    } });
    expect(auto).toMatchObject({ hold: { kind: 'park' }, autoModel: { reason: 'held', model: null } });
    const wrong = routeWorkItem(manager(), LEGACY_LOCAL, { ...context,
      laneEngines: { ...context.laneEngines, 'devin-cli': 'codex' as EngineId } });
    expect(wrong.hold).not.toBeNull(); expect(wrong.seatDecision?.exclusions).toContainEqual(expect.objectContaining({ seatId: 'devin',
      reasons: ['This execution has no qualified tool-capable Manager adapter.'] }));
  });
  it('preserves normal worker routing to cheaper models', () => {
    const route = routeWorkItem(item({ tags: ['difficulty:high'] }), LEGACY_LOCAL, ctx([grok(), local()], { tierOf: () => 'mid' }));
    expect(route.hold).toBeNull();
    expect(route.backend).toBe('grok-cli');
    expect(route.tier).toBe('mid');
  });
});

// ---------------------------------------------------------------------------
// RQ-V4-LAND-FIRST-1: land-first scheduling — a repo with more than 30 counted
// open PRs launches no new feature work; its free slots go to LAND and FIXUP.
// ---------------------------------------------------------------------------

describe('land-first scheduling', () => {
  const OTHER_PATH = '/tmp/mirrors/ashlrai__other';
  const OTHER_REPO = 'ashlrai/other';
  const SATURATED = { [REPO]: LAND_FIRST_OPEN_PR_LIMIT + 1 };
  const repoOfBoth = (path: string) => (path === REPO_PATH ? REPO : path === OTHER_PATH ? OTHER_REPO : null);

  describe('landFirstClassOf', () => {
    it('classifies land jobs by tag, namespaced tag and title prefix', () => {
      for (const tags of [['land'], ['merge'], ['land-pr'], ['merge-pr'], ['land:pr-42'], [' Land ']]) {
        expect(landFirstClassOf({ title: 'Ship it', tags }), tags.join()).toBe('land');
      }
      expect(landFirstClassOf({ title: 'LAND the queue follow-up', tags: [] })).toBe('land');
      expect(landFirstClassOf({ title: '[land] merge the release PR', tags: [] })).toBe('land');
    });

    it('classifies fixup jobs by the fleet repair vocabulary', () => {
      for (const tags of [
        ['fixup'], ['repair'], ['fixup:ci'], ['repair:lint'],
        ['self-heal', 'proposal-repair', 'verify'],
        ['dispatch-capture-repair'], ['rejected-capture-recovery'],
        ['diagnostic-reslice'], ['dispatch-no-diff-reslice'],
        ['fleet-task', 'fleet-source:repair'], ['fleet-source:revert'],
      ]) {
        expect(landFirstClassOf({ title: 'Repair it', tags }), tags.join()).toBe('fixup');
      }
      expect(landFirstClassOf({ title: 'FIXUP the failing lint lane', tags: [] })).toBe('fixup');
    });

    it('treats unstated work as a feature launch, and a land signal beats a fixup one', () => {
      expect(landFirstClassOf({ title: 'Add the parser option', tags: ['todo', 'difficulty:low'] })).toBe('feature');
      expect(landFirstClassOf({ title: 'Land it', tags: ['fixup'] })).toBe('land');
      expect(landFirstClassOf({ title: 'Do both', tags: ['fixup', 'land'] })).toBe('land');
    });
  });

  describe('the 30-PR threshold', () => {
    it.each([0, 1, LAND_FIRST_OPEN_PR_LIMIT - 1, LAND_FIRST_OPEN_PR_LIMIT])('launches feature work at %s counted open PRs', (open) => {
      const route = routeWorkItem(item(), LEGACY_LOCAL, ctx([grok(), local()], { openPrsByRepo: { [REPO]: open } }));
      expect(route.hold).toBeNull();
      expect(route.lane).not.toBeNull();
    });

    it.each([LAND_FIRST_OPEN_PR_LIMIT + 1, LAND_FIRST_OPEN_PR_LIMIT + 20])('parks a feature launch at %s counted open PRs', (open) => {
      const route = routeWorkItem(item(), LEGACY_LOCAL, ctx([grok(), local()], { openPrsByRepo: { [REPO]: open } }));
      expect(route.hold?.kind).toBe('park');
      expect(route.hold?.reason).toMatch(new RegExp(`${open} open PRs.*land-first limit ${LAND_FIRST_OPEN_PR_LIMIT}`));
      expect(route.hold?.reason).toMatch(/land and fixup jobs/);
      expect(route.lane).toBeNull();
    });

    it('holds only the saturated repo — another repo launches while one is saturated', () => {
      const base = policy();
      const both = { ...base, repos: [...base.repos, { ...base.repos[0]!, nameWithOwner: OTHER_REPO }] };
      const context = ctx([grok(), local()], { openPrsByRepo: { [OTHER_REPO]: 40 }, policy: both, repoOf: repoOfBoth });
      expect(routeWorkItem(item(), LEGACY_LOCAL, context).hold).toBeNull();
      expect(routeWorkItem(item({ repo: OTHER_PATH }), LEGACY_LOCAL, context).hold?.kind).toBe('park');
    });

    it('compares repo keys case-insensitively', () => {
      const route = routeWorkItem(item(), LEGACY_LOCAL, ctx([grok()], { openPrsByRepo: { 'ASHLRAI/BINSHIELD': 40 } }));
      expect(route.hold?.kind).toBe('park');
    });

    it('keeps land and fixup jobs dispatching while the repo is saturated', () => {
      const context = ctx([grok(), local()], { openPrsByRepo: SATURATED });
      for (const work of [
        item({ tags: ['land'] }),
        item({ title: 'LAND the docs PR' }),
        item({ tags: ['fleet-task', 'fleet-source:repair'] }),
        item({ tags: ['self-heal', 'proposal-repair', 'verify'] }),
        item({ tags: ['fixup'] }),
      ]) {
        const route = routeWorkItem(work, LEGACY_LOCAL, context);
        expect(route.hold, `${work.title} ${work.tags.join()}`).toBeNull();
        expect(route.lane).not.toBeNull();
      }
    });

    it('fails closed on uncountable PRs — feature launches wait, land and fixup still run', () => {
      const context = ctx([grok(), local()], { openPrsByRepo: null });
      const route = routeWorkItem(item(), LEGACY_LOCAL, context);
      expect(route.hold?.kind).toBe('park');
      expect(route.hold?.reason).toMatch(/could not be counted/);
      expect(routeWorkItem(item({ tags: ['land'] }), LEGACY_LOCAL, context).hold).toBeNull();
      expect(routeWorkItem(item({ tags: ['fixup'] }), LEGACY_LOCAL, context).hold).toBeNull();
    });

    it('is off when the caller never counted (the field is absent)', () => {
      const context = ctx([grok(), local()]);
      expect(routeWorkItem(item(), LEGACY_LOCAL, context).hold).toBeNull();
      expect(landFirstRefusal({ title: 'x', tags: [] }, REPO, undefined)).toBeNull();
    });
  });

  describe('landFirstPriority ordering', () => {
    it('ranks land, then fixup, then ordinary work, then a saturated feature launch', () => {
      const context = ctx([grok()], { openPrsByRepo: SATURATED });
      expect(landFirstPriority(item({ tags: ['land'] }), context)).toBe(0);
      expect(landFirstPriority(item({ title: 'LAND the queue PR' }), context)).toBe(0);
      expect(landFirstPriority(item({ tags: ['fleet-source:revert'] }), context)).toBe(1);
      expect(landFirstPriority(item({ tags: ['fixup'] }), context)).toBe(1);
      expect(landFirstPriority(item(), context)).toBe(3);
      // Work on a healthy repo keeps the scheduler's normal rank.
      const both = { ...context, openPrsByRepo: { ...SATURATED, [OTHER_REPO]: 2 }, repoOf: repoOfBoth };
      expect(landFirstPriority(item({ repo: OTHER_PATH }), both)).toBe(2);
      expect(landFirstPriority(item({ repo: OTHER_PATH, tags: ['land'] }), both)).toBe(2);
    });

    it('orders a saturated repo\'s queue land-first in a stable sort', () => {
      const both = policy();
      const context = ctx([grok()], {
        openPrsByRepo: SATURATED,
        policy: { ...both, repos: [...both.repos, { ...both.repos[0]!, nameWithOwner: OTHER_REPO }] },
        repoOf: repoOfBoth,
      });
      const feature = item({ id: 'feature' });
      const normalElsewhere = item({ id: 'normal', repo: OTHER_PATH });
      const fixupJob = item({ id: 'fixup', tags: ['fixup'] });
      const landJob = item({ id: 'land', tags: ['land'] });
      const ordered = [feature, normalElsewhere, fixupJob, landJob]
        .sort((a, b) => landFirstPriority(a, context) - landFirstPriority(b, context))
        .map((work) => work.id);
      expect(ordered).toEqual(['land', 'fixup', 'normal', 'feature']);
    });

    it('paces Codex down when included usage would run dry, and ignores an unknown burn', async () => {
      const resetAt = new Date(NOW + 10 * 3_600_000).toISOString();
      const early = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW,
        sensorPace: { codex: { remaining: 10, resetAt, burnPerHour: 40 } },
      });
      expect(early.codex.slots).toBe(0);
      const unknown = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW,
        sensorPace: { codex: { remaining: 80, resetAt, burnPerHour: null } },
      });
      expect(unknown.codex.slots).toBe(LANE_DEFAULT_SLOTS.codex);
    });

    it('zeroes a lane with nothing left until the reset and leaves every other lane alone', async () => {
      const resetAt = new Date(NOW + 10 * 3_600_000).toISOString();
      const open = await planLanes({ policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {}, nowMs: NOW });
      const plan = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW,
        sensorPace: { 'grok-cli': { remaining: 0, resetAt, burnPerHour: null } },
      });
      expect(plan['grok-cli'].slots).toBe(0);
      expect(plan['grok-cli'].capReason).toContain('Other lanes keep running');
      for (const lane of Object.keys(plan) as (keyof typeof plan)[]) {
        if (lane !== 'grok-cli') expect(plan[lane]).toEqual(open[lane]);
      }
    });

    it('keeps a pay-per-use lane at 0 when the owner budget is 0', async () => {
      const resetAt = new Date(NOW + 10 * 3_600_000).toISOString();
      const plan = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW,
        sensorPace: { codex: { remaining: 80, resetAt, burnPerHour: 1, payPerUse: true, balanceFresh: true, budgetUsd: 0, spentUsd: 0 } },
      });
      expect(plan.codex.slots).toBe(0);
      const invented = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW,
        sensorPace: { codex: { remaining: 80, resetAt, burnPerHour: 1, payPerUse: true, balanceFresh: true, budgetUsd: 100, spentUsd: 1 } },
      });
      expect(invented.codex.slots).toBe(0);
      const killed = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {},
        nowMs: NOW, killed: true,
        sensorPace: { codex: { remaining: 80, resetAt, burnPerHour: 1, payPerUse: true, balanceFresh: true, budgetUsd: 100, spentUsd: 1 } },
      });
      expect(killed.codex.slots).toBe(0);
    });

    it('zeroes every lane when KILL is on', async () => {
      const plan = await planLanes({
        policy: policy(), directives: null, presence: ABSENT, localServingSlots: 4, engineUnavailable: {}, killed: true,
      });
      expect(Object.values(plan).every((lane) => lane.slots === 0)).toBe(true);
    });

    it('changes nothing while counts are healthy or never taken', () => {
      const countsCases: (Readonly<Record<string, number>> | undefined)[] = [undefined, {}, { [REPO]: LAND_FIRST_OPEN_PR_LIMIT }];
      for (const counts of countsCases) {
        const context = ctx([grok()], { openPrsByRepo: counts });
        expect(landFirstPriority(item(), context)).toBe(2);
        expect(landFirstPriority(item({ tags: ['land'] }), context)).toBe(2);
      }
    });
  });
});
