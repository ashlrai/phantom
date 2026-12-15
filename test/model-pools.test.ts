import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildModelPools, narrowModelPoolsView, pacingLine } from '../src/core/resources/model-pools-types.js';
import { readModelPools } from '../src/core/resources/model-pools.js';
import { formatModelPools } from '../src/cli/model-pools.js';

const NOW = Date.parse('2026-12-15T22:30:00Z');
const catalog = {
  schema: 'ashlr.model-catalog/v1', generated_at: '2026-12-15T17:20:00-0500',
  pools: [
    { id: 'devin', label: 'Devin Max', lanes: ['devin', 'devin-flash'], limit: 'SWE free', billing: 'included', source: 'devin models',
      models: [
        { id: 'swe-2-1-max', tier: 'frontier', billing: 'included', new: true },
        { id: 'swe-2-max', tier: 'frontier', billing: 'included' },
        { id: 'swe-2-1-lightning', tier: 'fast', billing: 'paid_per_token' },
      ] },
    { id: 'claude-duet', label: 'Claude Duet', kind: 'proactive_agent', lanes: [], models: [{ id: 'claude-duet-agent', tier: 'frontier' }] },
  ],
};
const routing = {
  schema: 'ashlr.model-routing/v1', generated_at: '2026-12-15T17:25:00-0500',
  decisions: { 'devin.work': { current: 'swe-2-max', action: 'trial_start swe-2-1-max' }, 'claude.work': { current: 'claude-sonnet-5-5', action: 'keep' } },
  trials: { 'devin.work': { model: 'swe-2-1-max', incumbent: 'swe-2-max' } },
  stats: { 'devin|swe-2-max': { launches: 73, merged: 11, median_wall_s: 1800 } },
  pacing: [{ pool: 'devin', used_pct: 1, hours_to_reset: 100, needed_pct_per_h: 0.99, actual_pct_per_h: 0, projected_unused_pct: 99, verdict: 'stale reading' }],
};

describe('model pools view', () => {
  it('joins catalog, routing trials, outcomes and pacing per pool', () => {
    const view = buildModelPools(catalog, routing, NOW);
    expect(narrowModelPoolsView(view)).not.toBeNull();
    const devin = view.pools.find(p => p.id === 'devin')!;
    expect(devin.modelCount).toBe(3);
    expect(devin.includedCount).toBe(2);
    expect(devin.tiers).toEqual({ frontier: 2, work: 0, fast: 1 });
    expect(devin.newModels).toEqual(['swe-2-1-max']);
    expect(devin.routed).toEqual([{ key: 'devin.work', model: 'swe-2-1-max', action: 'trial_start swe-2-1-max' }]);
    expect(devin.topModels[0]).toMatchObject({ id: 'swe-2-max', launches: 73, merged: 11, mergeRate: 0.151 });
    expect(pacingLine(devin.pacing)).toBe('needs 0.99%/h · actual 0.00%/h · 99% would go unused');
    expect(view.pools.find(p => p.id === 'claude-duet')!.kind).toBe('proactive_agent');
    expect(view.trials).toEqual([{ key: 'devin.work', model: 'swe-2-1-max', incumbent: 'swe-2-max' }]);
  });

  it('renders an empty view when the runtime files are missing, and the CLI says how to fix it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-pools-'));
    dirs.push(dir);
    const view = await readModelPools(dir, NOW);
    expect(view.pools).toEqual([]);
    expect(formatModelPools(view).join('\n')).toContain('model_catalog.py');
  });

  it('reads the two state files from the runs dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'model-pools-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'state'));
    writeFileSync(join(dir, 'state', 'model-catalog.json'), JSON.stringify(catalog));
    writeFileSync(join(dir, 'state', 'model-routing.json'), JSON.stringify(routing));
    const view = await readModelPools(dir, NOW);
    expect(view.catalogAt).toBe('2026-12-15T17:20:00-0500');
    expect(formatModelPools(view).join('\n')).toContain('devin.work');
  });

  it('rejects an unrecognised shape', () => {
    expect(narrowModelPoolsView({ schema: 'other' })).toBeNull();
    expect(narrowModelPoolsView({ schema: 'phantom.model-pools/v1', generatedAt: 'x', pools: [{ id: 1 }], trials: [] })).toBeNull();
  });
});

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
