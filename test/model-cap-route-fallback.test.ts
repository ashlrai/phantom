/**
 * modelForSelectedEngine honors the observed model-cap ledger.
 *
 * <runs>/metrics/model-caps.json (fleet/model-caps.ts) records models whose
 * worker logs hit a usage cap. The fleet dispatch path has no
 * RoutingContext.cappedModels, so enrichment reads the ledger itself: a capped
 * claude family steps the resolved default to the next lighter uncapped
 * family, learned candidates exclude every capped-family catalog id, and an
 * explicit foundry.models pin still wins over observed caps.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
  subscriptionAllows: vi.fn(() => ({ allowed: true, reason: 'mock' })),
  isSubscriptionEngine: vi.fn((e: string) => e === 'claude' || e === 'codex'),
  subscriptionUsage: vi.fn(() => null),
}));

import type { AshlrConfig, WorkItem, WorkSource } from '../src/core/types.js';
import { modelForSelectedEngine } from '../src/core/run/router.js';
import {
  claudeCapFallback,
  claudeCappedEntryIds,
  claudeModelFamily,
  DEFAULT_CLAUDE_MODEL_ID,
} from '../src/core/run/model-catalog.js';
import { liveCappedModelNames, type ModelCap } from '../src/core/fleet/model-caps.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RUNS_DIR = join(homedir(), '.ashlr-runs');
const CAPS_PATH = join(RUNS_DIR, 'metrics', 'model-caps.json');

function cap(model: string, over: Partial<ModelCap> = {}): ModelCap {
  return {
    model,
    capped_at: new Date().toISOString(),
    source: 'worker-log',
    lane: 'claude',
    reset_at: null,
    ...over,
  };
}

function writeCaps(caps: readonly ModelCap[]): void {
  mkdirSync(join(RUNS_DIR, 'metrics'), { recursive: true });
  writeFileSync(CAPS_PATH, JSON.stringify({ schema: 'model-caps.v1', caps }));
}

afterEach(() => {
  rmSync(RUNS_DIR, { recursive: true, force: true });
});

let _seq = 0;
function makeItem(over: Partial<WorkItem> & { source: WorkSource }): WorkItem {
  _seq++;
  return {
    id: `cap-item-${_seq}`,
    repo: '/mock/repo',
    title: 'mock task',
    detail: 'mock detail',
    value: 3,
    effort: 3,
    score: 5,
    tags: [],
    ts: new Date().toISOString(),
    ...over,
  };
}

function baseConfig(): AshlrConfig {
  return {
    version: 1,
    roots: [homedir()],
    editor: { name: 'vscode' },
    models: { providerChain: ['ollama'], routing: [] },
    foundry: { allowedBackends: ['claude', 'builtin'] },
  } as unknown as AshlrConfig;
}

// 'work' tier is the ordinary-item default → claude-opus-5-5.
const WORK_ITEM = () => makeItem({ source: 'issue' });
const MID_ITEM = () => makeItem({ source: 'issue', tags: ['tier=mid'] });
const FAST_ITEM = () => makeItem({ source: 'issue', tags: ['tier=fast'] });

// ---------------------------------------------------------------------------
// liveCappedModelNames
// ---------------------------------------------------------------------------

describe('liveCappedModelNames', () => {
  it('returns active cap names for the lane and ignores other lanes', () => {
    writeCaps([cap('opus'), cap('sonnet', { lane: 'codex' })]);
    expect([...liveCappedModelNames('claude')]).toEqual(['opus']);
    expect([...liveCappedModelNames('codex')]).toEqual(['sonnet']);
  });

  it('drops caps whose reset time already passed', () => {
    writeCaps([cap('opus', { reset_at: new Date(Date.now() - 60_000).toISOString() })]);
    expect(liveCappedModelNames('claude').size).toBe(0);
  });

  it('returns the empty set for missing and malformed ledgers', () => {
    expect(liveCappedModelNames('claude').size).toBe(0);
    mkdirSync(join(RUNS_DIR, 'metrics'), { recursive: true });
    writeFileSync(CAPS_PATH, 'not json{');
    expect(liveCappedModelNames('claude').size).toBe(0);
    writeFileSync(CAPS_PATH, JSON.stringify({ schema: 'model-caps.v1' }));
    expect(liveCappedModelNames('claude').size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// claudeModelFamily / claudeCapFallback / claudeCappedEntryIds (pure)
// ---------------------------------------------------------------------------

describe('claude cap family helpers', () => {
  it('maps resolved model ids to cap family words', () => {
    expect(claudeModelFamily('claude-opus-5-5')).toBe('opus');
    expect(claudeModelFamily(DEFAULT_CLAUDE_MODEL_ID)).toBe('opus');
    expect(claudeModelFamily('claude-sonnet-5-5')).toBe('sonnet');
    expect(claudeModelFamily('claude-sonnet-5')).toBe('sonnet');
    expect(claudeModelFamily('claude-haiku-5-5')).toBe('haiku');
    expect(claudeModelFamily('claude-fable-5-1')).toBe('fable');
    expect(claudeModelFamily(null)).toBeNull();
  });

  it('descends families only, never upgrades, and keeps the model when all are capped', () => {
    const opusCapped = new Set(['opus']);
    expect(claudeCapFallback('claude-opus-5-5', opusCapped))
      .toEqual({ model: 'claude-sonnet-5-5', skippedFamilies: ['opus'] });
    expect(claudeCapFallback('claude-opus-5-5', new Set(['opus', 'sonnet'])))
      .toEqual({ model: 'claude-haiku-5-5', skippedFamilies: ['opus', 'sonnet'] });
    expect(claudeCapFallback('claude-opus-5-5', new Set(['opus', 'sonnet', 'haiku'])))
      .toEqual({ model: 'claude-opus-5-5', skippedFamilies: ['opus', 'sonnet', 'haiku'] });
    // A mid-tier sonnet pick steps to haiku when sonnet is capped.
    expect(claudeCapFallback('claude-sonnet-5-5', new Set(['sonnet'])))
      .toEqual({ model: 'claude-haiku-5-5', skippedFamilies: ['sonnet'] });
    // Fable and unknown spellings are untouched.
    expect(claudeCapFallback('claude-fable-5-1', new Set(['fable']))).toEqual({ model: 'claude-fable-5-1', skippedFamilies: [] });
    expect(claudeCapFallback('my-custom-model', new Set(['opus']))).toEqual({ model: 'my-custom-model', skippedFamilies: [] });
  });

  it('excludes every catalog id inside a capped family for learned candidates', () => {
    const fableIds = claudeCappedEntryIds(new Set(['fable']));
    expect(fableIds.has('claude:claude-fable-5-1')).toBe(true);
    expect(fableIds.has('claude:fable-5')).toBe(true);
    expect(fableIds.has('claude:claude-fable-5-2')).toBe(true);
    expect(fableIds.has('claude:claude-opus-5-5')).toBe(false);
    const sonnetIds = claudeCappedEntryIds(new Set(['sonnet']));
    expect(sonnetIds.has('claude:claude-sonnet-5-5')).toBe(true);
    expect(sonnetIds.has('claude:sonnet-5')).toBe(true);
    expect(sonnetIds.has('claude:sonnet')).toBe(true);
    expect(sonnetIds.has('claude:claude-opus-5-5')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// modelForSelectedEngine integration
// ---------------------------------------------------------------------------

describe('modelForSelectedEngine observed caps', () => {
  it('keeps the tier default when the ledger is absent', () => {
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe(DEFAULT_CLAUDE_MODEL_ID);
    expect(selected.reason).toBe('Claude work model default.');
  });

  it('steps a capped opus default to sonnet with the cap named in the reason', () => {
    writeCaps([cap('opus')]);
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe('claude-sonnet-5-5');
    expect(selected.reason).toContain('Observed model cap on opus');
    expect(selected.catalogEntry?.id).toBe('claude:claude-sonnet-5-5');
  });

  it('walks the family order until an uncapped model remains', () => {
    writeCaps([cap('opus'), cap('sonnet')]);
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe('claude-haiku-5-5');
    expect(selected.reason).toContain('opus, sonnet');
  });

  it('keeps the resolved model when every lighter family is capped too', () => {
    writeCaps([cap('opus'), cap('sonnet'), cap('haiku')]);
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe(DEFAULT_CLAUDE_MODEL_ID);
    expect(selected.reason).toContain('no lighter uncapped claude model');
  });

  it('steps a capped mid-tier sonnet default to haiku', () => {
    writeCaps([cap('sonnet')]);
    const selected = modelForSelectedEngine(MID_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe('claude-haiku-5-5');
    expect(selected.reason).toContain('Observed model cap on sonnet');
  });

  it('keeps a capped fast-tier haiku default — nothing lighter exists', () => {
    writeCaps([cap('haiku')]);
    const selected = modelForSelectedEngine(FAST_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe('claude-haiku-5-5');
    expect(selected.reason).toContain('no lighter uncapped claude model');
  });

  it('ignores caps recorded against other lanes', () => {
    writeCaps([cap('opus', { lane: 'codex' })]);
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', baseConfig());
    expect(selected.model).toBe(DEFAULT_CLAUDE_MODEL_ID);
    expect(selected.reason).toBe('Claude work model default.');
  });

  it('never overrides an explicit configured model pin', () => {
    writeCaps([cap('opus'), cap('sonnet'), cap('haiku')]);
    const cfg = {
      ...baseConfig(),
      foundry: { allowedBackends: ['claude', 'builtin'], models: { claude: 'operator-model' } },
    } as unknown as AshlrConfig;
    const selected = modelForSelectedEngine(WORK_ITEM(), 'claude', cfg);
    expect(selected.model).toBe('operator-model');
    expect(selected.reason).toBe('Explicit configured model for the selected engine.');
  });

  it('leaves non-claude engines untouched', () => {
    writeCaps([cap('opus')]);
    const selected = modelForSelectedEngine(WORK_ITEM(), 'codex', baseConfig());
    expect(selected.engine).toBe('codex');
    expect(selected.reason).not.toContain('Observed model cap');
  });
});
