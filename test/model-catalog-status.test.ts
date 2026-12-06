import { describe, expect, it, vi } from 'vitest';
import { catalogStatus, catalogStatusText, MODEL_CATALOG_STATUS_SCHEMA, type CatalogStatusInput } from '../src/core/run/model-catalog-status.js';
import { MODEL_CATALOG_UNASSIGNED, MODEL_MODE_TIERS } from '../src/core/run/model-catalog-data.js';
import { cmdRouterCatalog } from '../src/cli/router-catalog.js';

const NOW = new Date('2026-11-17T00:00:00.000Z');

function input(overrides: Partial<CatalogStatusInput> = {}): CatalogStatusInput {
  return { tiers: {}, unassigned: [], unseen: {}, ...overrides };
}

describe('model catalog status', () => {
  it('folds the applied catalog into tier counts, unseen rows and unassigned models', () => {
    const status = catalogStatus(input({
      tiers: { 'model-a': 'lite', 'model-b': 'normal', 'model-c': 'ultra', 'model-d': 'lite' },
      unassigned: ['mystery-z', 'mystery-a'],
      unseen: {
        'model-a': '2026-10-01T00:00:00.000Z',
        'model-b': '2026-09-01T12:00:00.000Z',
        'engine:sonnet': 'not-a-date',
      },
    }), NOW);

    expect(status.schema).toBe(MODEL_CATALOG_STATUS_SCHEMA);
    expect(status.generatedAt).toBe(NOW.toISOString());
    expect(status.catalog).toEqual({
      tiered: 4,
      byTier: { lite: 2, normal: 1, ultra: 1 },
      unassigned: 2,
    });
    expect(status.unassignedModels).toEqual(['mystery-a', 'mystery-z']);

    const [engineSonnet, a, b] = status.unseen;
    expect(a).toMatchObject({
      model: 'model-a',
      unseenSince: '2026-10-01T00:00:00.000Z',
      ageDays: 47,
      tier: 'lite',
      catalogued: true,
      unassigned: false,
      deprecationAt: '2026-10-31T00:00:00.000Z',
      proposedRemovalAt: '2026-12-30T00:00:00.000Z',
    });
    expect(b).toMatchObject({
      model: 'model-b',
      ageDays: 76.5,
      tier: 'normal',
      deprecationAt: '2026-10-01T12:00:00.000Z',
      proposedRemovalAt: '2026-11-30T12:00:00.000Z',
    });
    // An unparseable mark keeps the recorded value and reports unknowns, never zero.
    expect(engineSonnet).toMatchObject({
      model: 'engine:sonnet',
      unseenSince: 'not-a-date',
      ageDays: null,
      tier: null,
      catalogued: false,
      deprecationAt: null,
      proposedRemovalAt: null,
    });
    expect(status.inconsistencies).toEqual([{ model: 'engine:sonnet', issue: 'unseen-not-in-catalog' }]);
  });

  it('resolves the effective routing tier for engine-prefixed unseen ids', () => {
    const status = catalogStatus(input({
      tiers: { sonnet: 'lite' },
      unseen: { 'local-coder:sonnet': '2026-11-01T00:00:00.000Z' },
    }), NOW);
    expect(status.unseen[0]).toMatchObject({ tier: 'lite', catalogued: false });
    expect(status.inconsistencies).toEqual([{ model: 'local-coder:sonnet', issue: 'unseen-not-in-catalog' }]);
  });

  it('flags catalog drift: tiered-and-unassigned, duplicates and orphaned unseen marks', () => {
    const status = catalogStatus(input({
      tiers: { 'both-ways': 'normal' },
      unassigned: ['both-ways', 'dup', 'dup'],
      unseen: { ghost: '2026-10-01T00:00:00.000Z', 'dup': '2026-10-02T00:00:00.000Z' },
    }), NOW);
    expect(status.inconsistencies).toEqual([
      { model: 'both-ways', issue: 'unassigned-also-tiered' },
      { model: 'dup', issue: 'duplicate-unassigned' },
      { model: 'ghost', issue: 'unseen-not-in-catalog' },
    ]);
    expect(status.unseen.find(row => row.model === 'dup')).toMatchObject({ catalogued: true, unassigned: true, tier: null });
  });

  it('reports the real applied catalog with no fabricated marks', () => {
    const status = catalogStatus();
    expect(status.catalog.tiered).toBe(Object.keys(MODEL_MODE_TIERS).length);
    expect(status.catalog.byTier.lite + status.catalog.byTier.normal + status.catalog.byTier.ultra).toBe(status.catalog.tiered);
    expect(status.unseen).toEqual([]);
    expect(status.unassignedModels).toEqual([...MODEL_CATALOG_UNASSIGNED].sort());
    expect(status.inconsistencies).toEqual([]);
  });

  it('renders a text summary naming counts, rows and issues', () => {
    const status = catalogStatus(input({
      tiers: { 'model-a': 'lite' },
      unassigned: ['mystery'],
      unseen: { 'model-a': '2026-10-01T00:00:00.000Z', ghost: 'bad' },
    }), NOW);
    const text = catalogStatusText(status);
    expect(text).toContain('catalog status: 1 tiered (1 lite, 0 normal, 0 ultra), 1 unassigned, 2 unseen, 1 inconsistencies');
    expect(text).toContain('unseen model=model-a since=2026-10-01T00:00:00.000Z age_days=47 tier=lite catalogued=true unassigned=false');
    expect(text).toContain('unseen model=ghost since=bad age_days=unknown tier=none catalogued=false');
    expect(text).toContain('unassigned model=mystery');
    expect(text).toContain('inconsistency model=ghost issue=unseen-not-in-catalog');
  });

  it('serves phm router catalog status as read-only JSON or text', async () => {
    const out = vi.fn(); const err = vi.fn();
    const deps = { out, err };
    expect(await cmdRouterCatalog(['status', '--json'], deps)).toBe(0);
    const report = JSON.parse(out.mock.calls[0]![0] as string);
    expect(report.schema).toBe(MODEL_CATALOG_STATUS_SCHEMA);
    expect(report.unseen).toEqual([]);

    out.mockClear();
    expect(await cmdRouterCatalog(['status'], deps)).toBe(0);
    expect(out.mock.calls[0]![0]).toContain('catalog status:');

    expect(await cmdRouterCatalog(['status', '--apply'], deps)).toBe(2);
    expect(await cmdRouterCatalog(['status', '--out-dir', '/tmp/x'], deps)).toBe(2);
    expect(await cmdRouterCatalog(['bogus'], deps)).toBe(2);
    expect(err).toHaveBeenCalled();
  });
});
