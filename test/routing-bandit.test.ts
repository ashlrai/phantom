/**
 * routing-bandit.test.ts - RQ-OT-P1-BANDIT: contextual Thompson sampler over
 * the routing arm registry (src/core/routing/arms.ts + bandit.ts), wired into
 * run/router.ts routeTask behind cfg.router.bandit (default off).
 *
 * Mirrors m128/routing-arms conventions: vi.mock the quota/subscription/engine
 * boundaries before importing the router; HOME is already relocated by
 * test/setup/home.ts, so the default arm registry path resolves under a
 * scratch ~/.ashlr.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

// ---------------------------------------------------------------------------
// Route boundary mocks - must hoist before the router import (m128 pattern).
// ---------------------------------------------------------------------------

vi.mock('../src/core/run/engines.js', () => ({
  engineInstalled: vi.fn(() => true),
  engineTierOf: (engine: string) => {
    if (engine === 'claude' || engine === 'codex') return 'frontier';
    if (engine === 'local-coder' || engine === 'nim') return 'mid';
    return 'local';
  },
}));

vi.mock('../src/core/run/sandboxed-engine.js', () => ({
  engineTierOf: (engine: string) => {
    if (engine === 'claude' || engine === 'codex') return 'frontier';
    if (engine === 'local-coder' || engine === 'nim') return 'mid';
    return 'local';
  },
}));

vi.mock('../src/core/fleet/quota.js', () => ({
  withinLimit: vi.fn(() => true),
  evalQuota: vi.fn(() => 'ok'),
  recordUse: vi.fn(),
}));

vi.mock('../src/core/fleet/subscription-usage.js', () => ({
  subscriptionAllows: vi.fn(() => ({ allowed: true, reason: 'mock: within limit' })),
  isSubscriptionEngine: vi.fn((e: string) => e === 'claude' || e === 'codex'),
  subscriptionUsage: vi.fn(() => null),
}));

vi.mock('../src/core/resources/local-memory-fit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/resources/local-memory-fit.js')>();
  return {
    ...actual,
    // Hermetic homes have no host memory snapshot; fixtures assume a fitting machine
    // so local-engine routing stays deterministic (same convention as leader-cloud-311).
    localModelFit: () => actual.memoryFit('qwen', 8 * 1024 ** 3, 65536,
      { totalBytes: 64 * 1024 ** 3, freeBytes: 48 * 1024 ** 3, swapGrowth: 0 }),
  };
});

import type { AshlrConfig, EngineId, WorkItem, WorkSource } from '../src/core/types.js';
import * as learnedRouter from '../src/core/run/learned-router.js';
import type { EngineScore, EngineScoreMap } from '../src/core/run/learned-router.js';
import { banditSeededArmRegistry, routeTask, type RoutingContext } from '../src/core/run/router.js';
import {
  armKey,
  armPrior,
  armRegistryPath,
  loadArmRegistry,
  saveArmRegistry,
  updateArm,
  type ArmRegistry,
} from '../src/core/routing/arms.js';
import {
  banditContextLabel,
  banditReward,
  contextualArmKey,
  createSeededRng,
  recordOutcome,
  sanitizeContextPart,
  selectArm,
  updateArmWeighted,
} from '../src/core/routing/bandit.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ctx = { tier: 'work', repo: 'phantom', diffClass: 'medium' };
const armA = { provider: 'claude', model: 'sonnet-5', effort: 'medium' };
const armB = { provider: 'codex', model: 'gpt-6.1-terra', effort: 'medium' };
const armC = { provider: 'local-coder', model: 'qwen2.5:72b', effort: 'medium' };

function baseConfig(): AshlrConfig {
  return {
    version: 1,
    roots: [homedir()],
    editor: { name: 'vscode' },
    models: { providerChain: ['ollama'], routing: [] },
  } as unknown as AshlrConfig;
}

let _seq = 0;
function makeItem(over: Partial<WorkItem> & { source: WorkSource }): WorkItem {
  _seq++;
  return {
    id: `bandit-item-${_seq}`,
    repo: '/mock/repo',
    title: 'mock task',
    detail: 'mock detail',
    value: 3,
    effort: 3,
    score: 5,
    tags: [],
    ts: new Date(0).toISOString(),
    ...over,
  } as WorkItem;
}

const ROUTE_CTX: RoutingContext = {
  availableEngines: ['claude', 'codex', 'nim', 'local-coder', 'builtin'],
};

// ---------------------------------------------------------------------------
// Key encoding and sanitization
// ---------------------------------------------------------------------------

describe('contextualArmKey', () => {
  it('keeps the plain arm key as a prefix and stays registry-compatible', () => {
    const key = contextualArmKey(armA, ctx);
    expect(key.startsWith(`${armKey(armA)}.`)).toBe(true);
    expect(key).toBe('claude:sonnet-5:medium.work.phantom.medium');
    // loadArmRegistry validates every stored key with parseArmKey; a
    // contextual key must satisfy it, otherwise the one-store design fails.
    const registry: ArmRegistry = new Map([[key, armPrior()]]);
    const dir = mkdtempSync(join(tmpdir(), 'bandit-'));
    try {
      const file = join(dir, 'arms.json');
      saveArmRegistry(registry, file);
      expect(loadArmRegistry(file)).toEqual(registry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes model tags and repo paths that armKey alone would reject', () => {
    // 'qwen2.5:72b' contains ':' and '/a b/My Repo' contains slashes/spaces;
    // the key is an address, so both are folded into the store alphabet.
    const key = contextualArmKey(armC, { tier: 'Work', repo: '/a b/My Repo', diffClass: 'Large' });
    expect(key).toBe('local-coder:qwen2.5-72b:medium.work.a-b-my-repo.large');
    expect(() => armKey(armC)).toThrow(); // proves the sanitizer is required
    expect(sanitizeContextPart('')).toBe('x');
    expect(sanitizeContextPart('___')).toBe('x');
  });
});

// ---------------------------------------------------------------------------
// Reward + weighted posterior update
// ---------------------------------------------------------------------------

describe('reward and updateArmWeighted', () => {
  it('computes merged x impact / allowance, zero for unmerged', () => {
    expect(banditReward({ merged: true, allowanceSpent: 2, impact: 3 })).toBeCloseTo(1.5);
    expect(banditReward({ merged: true, allowanceSpent: 2 })).toBeCloseTo(0.5); // impact absent => 1
    expect(banditReward({ merged: false, allowanceSpent: 2, impact: 9 })).toBe(0);
    expect(banditReward({ merged: true, allowanceSpent: 0, impact: 1 })).toBeGreaterThan(0);
    expect(() => banditReward({ merged: true, allowanceSpent: -1 })).toThrow();
    expect(() => banditReward({ merged: true, allowanceSpent: 1, impact: 0 })).toThrow();
  });

  it('is byte-identical to updateArm at weight 1 and scales alpha by impact', () => {
    const p = armPrior();
    expect(updateArmWeighted(p, true, 2, 1)).toEqual(updateArm(p, true, 2));
    expect(updateArmWeighted(p, false, 2, 4)).toEqual(updateArm(p, false, 2));
    const boosted = updateArmWeighted(p, true, 2, 3);
    expect(boosted.merge.alpha).toBeCloseTo(4); // 1 prior + 3 impact-weighted
    expect(boosted.merge.beta).toBeCloseTo(1);
    expect(boosted.cost).toEqual({ shape: 2, rate: 3 }); // 1 prior + observed 2
    expect(() => updateArmWeighted(p, true, 2, -1)).toThrow();
    expect(() => updateArmWeighted(p, true, -2, 1)).toThrow();
  });

  it('partitions posteriors by context and never touches a cold key', () => {
    const registry: ArmRegistry = new Map();
    recordOutcome(registry, ctx, armA, { merged: true, allowanceSpent: 1 });
    const other = { ...ctx, repo: 'other-repo' };
    expect(registry.has(contextualArmKey(armA, other))).toBe(false);
    const before = registry.get(contextualArmKey(armA, ctx))!;
    selectArm(registry, other, [armA, armB], createSeededRng('s'));
    expect(registry.get(contextualArmKey(armA, ctx))).toEqual(before); // selection is read-only
    expect(registry.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Seeded sampler determinism + convergence
// ---------------------------------------------------------------------------

describe('selectArm', () => {
  it('is deterministic for a fixed seed, registry and candidate set', () => {
    const registry: ArmRegistry = new Map();
    recordOutcome(registry, ctx, armA, { merged: true, allowanceSpent: 1 });
    recordOutcome(registry, ctx, armB, { merged: false, allowanceSpent: 3 });
    const candidates = [armA, armB, armC];
    const first = selectArm(registry, ctx, candidates, createSeededRng('seed-1'));
    for (let i = 0; i < 10; i++) {
      expect(selectArm(registry, ctx, candidates, createSeededRng('seed-1'))).toEqual(first);
    }
    // Shuffled candidate order samples the same rng stream in sorted key
    // order, so the pick is order-independent too.
    expect(selectArm(registry, ctx, [...candidates].reverse(), createSeededRng('seed-1'))).toEqual(first);
  });

  it('explores cold arms and returns null only for an empty candidate set', () => {
    const registry: ArmRegistry = new Map();
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const pick = selectArm(registry, ctx, [armA, armB, armC], createSeededRng(`explore-${i}`));
      seen.add(contextualArmKey(pick!.arm, ctx));
    }
    expect(seen.size).toBeGreaterThan(1); // not pinned to the first candidate
    expect(selectArm(registry, ctx, [], createSeededRng('x'))).toBeNull();
  });

  it('converges to the better arm on synthetic merge outcomes', () => {
    const registry: ArmRegistry = new Map();
    for (let i = 0; i < 60; i++) {
      recordOutcome(registry, ctx, armA, { merged: true, allowanceSpent: 1 });
      recordOutcome(registry, ctx, armB, { merged: false, allowanceSpent: 1 });
    }
    let wins = 0;
    const seeds = 400;
    for (let i = 0; i < seeds; i++) {
      if (selectArm(registry, ctx, [armA, armB], createSeededRng(`conv-${i}`))!.arm === armA) wins++;
    }
    expect(wins / seeds).toBeGreaterThan(0.97);
  });

  it('converges to the cheaper arm when allowance spent is the difference', () => {
    const registry: ArmRegistry = new Map();
    for (let i = 0; i < 40; i++) {
      recordOutcome(registry, ctx, armA, { merged: true, allowanceSpent: 100 });
      recordOutcome(registry, ctx, armB, { merged: true, allowanceSpent: 1 });
    }
    // Equal merge evidence; the gamma cost channel (reward / allowance) must
    // carry the pick to the arm that spent less plan-allowance per merge.
    let wins = 0;
    const seeds = 400;
    for (let i = 0; i < seeds; i++) {
      if (selectArm(registry, ctx, [armA, armB], createSeededRng(`cheap-${i}`))!.arm === armB) wins++;
    }
    expect(wins / seeds).toBeGreaterThan(0.97);
  });

  it('learns each context independently: the same arm can win here and lose there', () => {
    const registry: ArmRegistry = new Map();
    const other = { ...ctx, repo: 'other-repo' };
    for (let i = 0; i < 60; i++) {
      recordOutcome(registry, ctx, armA, { merged: true, allowanceSpent: 1 });
      recordOutcome(registry, other, armA, { merged: false, allowanceSpent: 1 });
      recordOutcome(registry, other, armB, { merged: true, allowanceSpent: 1 });
      recordOutcome(registry, ctx, armB, { merged: false, allowanceSpent: 1 });
    }
    expect(selectArm(registry, ctx, [armA, armB], createSeededRng('s'))!.arm).toEqual(armA);
    expect(selectArm(registry, other, [armA, armB], createSeededRng('s'))!.arm).toEqual(armB);
  });
});

// ---------------------------------------------------------------------------
// banditSeededArmRegistry: M240 ship-rate evidence seeds cold arm priors
// ---------------------------------------------------------------------------

describe('banditSeededArmRegistry', () => {
  const seedCtx = { tier: 'work', repo: 'phantom', diffClass: 'medium' };
  const engineScore = (
    key: string,
    engine: EngineId,
    model: string | null,
    score: number,
    samples: number,
  ): EngineScore => ({ key, engine, model, score, samples });
  const scoreMap = (...entries: EngineScore[]): EngineScoreMap =>
    new Map(entries.map((e) => [e.key, e]));

  it('returns the loaded registry untouched for null or empty scores', () => {
    const registry: ArmRegistry = new Map();
    expect(banditSeededArmRegistry(registry, seedCtx, [armA], null)).toBe(registry);
    expect(banditSeededArmRegistry(registry, seedCtx, [armA], new Map())).toBe(registry);
  });

  it('seeds a cold arm prior from its exact engine:model ship-rate', () => {
    const seeded = banditSeededArmRegistry(
      new Map(),
      seedCtx,
      [armB],
      scoreMap(engineScore('codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra', 0.9, 10)),
    );
    const prior = seeded.get(contextualArmKey(armB, seedCtx));
    // armPrior: merge.alpha = 1 + samples*rate, merge.beta = 1 + samples*(1-rate).
    expect(prior?.merge.alpha).toBeCloseTo(10);
    expect(prior?.merge.beta).toBeCloseTo(2);
    expect(prior?.cost).toEqual({ shape: 1, rate: 1 });
    // Arms without evidence stay absent so selectArm falls back to armPrior().
    expect(seeded.has(contextualArmKey(armA, seedCtx))).toBe(false);
  });

  it('never overwrites a recorded posterior', () => {
    const registry: ArmRegistry = new Map();
    const key = contextualArmKey(armB, seedCtx);
    const recorded = updateArm(armPrior(), true, 4);
    registry.set(key, recorded);
    const seeded = banditSeededArmRegistry(
      registry,
      seedCtx,
      [armB],
      // Even hostile evidence cannot displace what the arm actually recorded.
      scoreMap(engineScore('codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra', 0.05, 50)),
    );
    expect(seeded.get(key)).toEqual(recorded);
  });

  it('aggregates an engine’s scored models for default and unmatched arms', () => {
    const defaultArm = { provider: 'codex', model: 'default', effort: 'medium' };
    const unscoredArm = { provider: 'codex', model: 'unscored-tag', effort: 'medium' };
    const seeded = banditSeededArmRegistry(
      new Map(),
      seedCtx,
      [defaultArm, unscoredArm],
      scoreMap(
        engineScore('codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra', 0.8, 10),
        engineScore('codex:gpt-5', 'codex', 'gpt-5', 0.4, 10),
      ),
    );
    // Aggregate: ship = 0.8*10 + 0.4*10 = 12 over 20 samples → rate 0.6,
    // the same exact-then-aggregate fallback engineScoreFor applies.
    for (const arm of [defaultArm, unscoredArm]) {
      const prior = seeded.get(contextualArmKey(arm, seedCtx));
      expect(prior?.merge.alpha).toBeCloseTo(13);
      expect(prior?.merge.beta).toBeCloseTo(9);
    }
  });

  it('seeds a neutral prior below the sample floor and skips evidence-free engines', () => {
    const seeded = banditSeededArmRegistry(
      new Map(),
      seedCtx,
      [armA, armB, armC],
      scoreMap(
        engineScore('codex:gpt-6.1-terra', 'codex', 'gpt-6.1-terra', 0.9, 10),
        // Sub-threshold claude evidence: armPrior treats it as no observed rate.
        engineScore('claude:opus', 'claude', 'opus', 0.9, 2),
      ),
    );
    expect(seeded.get(contextualArmKey(armA, seedCtx))).toEqual(armPrior());
    expect(seeded.get(contextualArmKey(armB, seedCtx))?.merge.alpha).toBeCloseTo(10);
    // local-coder has no scored evidence at all → no seed entry.
    expect(seeded.has(contextualArmKey(armC, seedCtx))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// routeTask wiring: flag off is byte-identical, flag on samples constrained arms
// ---------------------------------------------------------------------------

describe('routeTask + router.bandit', () => {
  const trivialDoc = () => makeItem({ source: 'doc', effort: 1, score: 2, title: 'update docs' });
  const hardGoal = () => makeItem({ source: 'goal', effort: 5, score: 9, title: 'redesign the router' });
  const mediumTodo = () => makeItem({ source: 'todo', effort: 3, score: 5, title: 'implement the thing' });

  it('flag off and absent flag keep the current routes', () => {
    const base = baseConfig();
    for (const item of [trivialDoc(), hardGoal(), mediumTodo()]) {
      const off = routeTask(item, { ...base, router: { bandit: false } }, ROUTE_CTX);
      const absent = routeTask(item, base, ROUTE_CTX);
      expect(off).toEqual(absent);
      expect(off.reason).not.toContain('bandit[');
    }
    // A concrete route pins that the comparison was not vacuous.
    expect(routeTask(trivialDoc(), baseConfig(), ROUTE_CTX).engine).toBe('local-coder');
  });

  it('flag on returns a permitted, deterministic, catalog-consistent decision', () => {
    const cfg = { ...baseConfig(), router: { bandit: true } };
    const item = mediumTodo();
    const decision = routeTask(item, cfg, ROUTE_CTX);
    expect(decision.reason).toContain('bandit[');
    expect(ROUTE_CTX.availableEngines).toContain(decision.engine);
    if (decision.catalogEntry) {
      expect(decision.catalogEntry.engine).toBe(decision.engine);
      expect(decision.catalogEntry.historical ?? false).toBe(false);
      expect(decision.catalogEntry.explicitOnly ?? false).toBe(false);
    }
    expect(routeTask(item, cfg, ROUTE_CTX)).toEqual(decision); // seeded by item.id
    // A different item id may sample a different arm, but stays admitted.
    const other = routeTask({ ...item, id: 'bandit-item-other' }, cfg, ROUTE_CTX);
    expect(ROUTE_CTX.availableEngines).toContain(other.engine);
  });

  it('flag on with no admitted engines falls back to the static route', () => {
    const item = mediumTodo();
    const base = routeTask(item, baseConfig(), { availableEngines: [] });
    const on = routeTask(item, { ...baseConfig(), router: { bandit: true } }, { availableEngines: [] });
    expect(on).toEqual(base);
  });

  it('a corrupt arm registry disables the bandit instead of dispatching', () => {
    const file = armRegistryPath();
    mkdirSync(dirname(file), { recursive: true });
    // An unreadable snapshot under the relocated HOME: loadArmRegistry
    // rejects it and routeTaskBandit must degrade to the static route.
    writeFileSync(file, '{broken');
    try {
      const item = mediumTodo();
      const off = routeTask(item, baseConfig(), ROUTE_CTX);
      const on = routeTask(item, { ...baseConfig(), router: { bandit: true } }, ROUTE_CTX);
      expect(on).toEqual(off);
      expect(on.reason).not.toContain('bandit[');
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('a trained registry steers the route to the better arm', () => {
    // Record merges for codex:gpt-6.1-terra under this item's context at a
    // near-zero allowance cost, so its sampled reward-per-allowance dominates
    // any cold prior. Context mirrors banditContextFor(mediumTodo()):
    // tier=work, repo='repo', diffClass='medium'.
    const registry: ArmRegistry = new Map();
    const banditCtx = { tier: 'work', repo: 'repo', diffClass: 'medium' };
    for (let i = 0; i < 120; i++) {
      recordOutcome(registry, banditCtx, armB, { merged: true, allowanceSpent: 0.001 });
    }
    const file = armRegistryPath();
    try {
      saveArmRegistry(registry); // under relocated HOME/.ashlr/routing/arms.json
      const cfg = { ...baseConfig(), router: { bandit: true } };
      const decision = routeTask(mediumTodo(), cfg, ROUTE_CTX);
      expect(decision.reason).toContain('bandit[');
      expect(decision.engine).toBe('codex');
      expect(decision.model).toBe('gpt-6.1-terra');
    } finally {
      rmSync(file, { force: true });
    }
  });

  describe('learnedRouting prior seeding', () => {
    // learned-router and router import each other, so vi.mock cannot reach
    // router.ts's binding through the cycle. spyOn patches the shared module
    // namespace instead — vite resolves router's call through it at call time.
    let scoresSpy: MockInstance<() => EngineScoreMap>;
    beforeEach(() => {
      scoresSpy = vi
        .spyOn(learnedRouter, 'operationalEngineScoresForRouting')
        .mockImplementation(() => new Map());
    });
    afterEach(() => {
      scoresSpy.mockRestore();
    });

    const learnedCfg = () =>
      ({ ...baseConfig(), router: { bandit: true }, foundry: { learnedRouting: true } }) as AshlrConfig;
    const codexScore = () =>
      new Map<string, EngineScore>([
        [
          'codex:gpt-6.1-terra',
          {
            key: 'codex:gpt-6.1-terra',
            engine: 'codex',
            model: 'gpt-6.1-terra',
            score: 0.95,
            samples: 40,
          },
        ],
      ]);

    it('seeds cold arm priors from verified engine ship-rates', () => {
      scoresSpy.mockReturnValue(codexScore());
      let codexWins = 0;
      let seededPicks = 0;
      let controlCodexWins = 0;
      const ids = 24;
      for (let i = 0; i < ids; i++) {
        const item = { ...mediumTodo(), id: `seed-sweep-${i}` };
        const seeded = routeTask(item, learnedCfg(), ROUTE_CTX);
        expect(seeded.reason).toContain('bandit[');
        // Every codex arm carries the seeded prior: gpt-6.1-terra by exact
        // engine:model match, the rest by the engine aggregate — the same
        // fallback engineScoreFor applies. armPrior(0.95 over 40 samples):
        // merge alpha = 1+38, beta = 1+2.
        if (seeded.reason.includes('merge a=39.0 b=3.0')) seededPicks++;
        if (seeded.engine === 'codex') codexWins++;
        // Same id, learnedRouting off: every arm keeps the flat Beta(1,1).
        const control = routeTask(
          item,
          { ...baseConfig(), router: { bandit: true } } as AshlrConfig,
          ROUTE_CTX,
        );
        if (control.engine === 'codex') controlCodexWins++;
      }
      expect(scoresSpy).toHaveBeenCalled();
      expect(seededPicks).toBeGreaterThan(0);
      // A seeded codex pick can only come from the seeded posterior.
      expect(seededPicks).toBe(codexWins);
      // Verified evidence must shift picks toward the evidenced engine, not
      // just relabel them: strictly more codex picks than the unseeded control.
      expect(codexWins).toBeGreaterThan(controlCodexWins);
    });

    it('never consults scores when learnedRouting is off', () => {
      scoresSpy.mockReturnValue(codexScore());
      const cfg = { ...baseConfig(), router: { bandit: true } } as AshlrConfig;
      const decision = routeTask(mediumTodo(), cfg, ROUTE_CTX);
      expect(decision.reason).toContain('bandit[');
      // Every arm drew from the flat prior — no seed reached the sampler.
      expect(decision.reason).toContain('merge a=1.0 b=1.0');
      expect(scoresSpy).not.toHaveBeenCalled();
    });

    it('empty scores leave every prior flat', () => {
      const decision = routeTask(mediumTodo(), learnedCfg(), ROUTE_CTX);
      expect(decision.reason).toContain('bandit[');
      expect(decision.reason).toContain('merge a=1.0 b=1.0');
    });
  });
});

describe('banditContextLabel', () => {
  it('renders a stable sanitized label for decision reasons', () => {
    expect(banditContextLabel(ctx)).toBe('work/phantom/medium');
  });
});
