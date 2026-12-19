// The Linux install smoke may compile incrementally on pull requests and the
// merge queue, but only from master's saved tsc state, only after pruning, and
// never as a writer of that state. Scheduled and dispatched smokes stay cold.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown> };

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ci = parse(readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, { steps: Step[] }>;
};
const steps = ci.jobs['install-smoke-linux']!.steps;
const index = (name: string): number => steps.findIndex((step) => step.name === name);
const restore = steps.find((step) => step.name === 'Restore incremental build state')!;

describe('install smoke (linux) incremental build state', () => {
  it('restores master tsc state only on pull requests and the merge queue', () => {
    expect(restore.id).toBe('incremental');
    expect(restore.if).toBe("github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
    expect(String(restore.with?.path).trim().split('\n')).toEqual(['dist', 'node_modules/.cache/phantom-backend.tsbuildinfo']);
    // The same family linux-general shard 1 saves from non-PR runs.
    const linuxGeneralSave = ci.jobs['linux-general']!.steps.find((step) => step.name === 'Save incremental build state')!;
    expect(restore.with?.key).toBe(linuxGeneralSave.with?.key);
    expect(String(restore.with?.['restore-keys']).trim()).toBe(
      "phantom-tsc-incremental-v1-${{ runner.os }}-${{ hashFiles('package-lock.json', 'tsconfig.json') }}-",
    );
  });

  it('prunes a restored tree before the unchanged pack-and-install smoke builds', () => {
    const prune = steps[index('Prune stale incremental outputs')]!;
    expect(prune.if).toBe("steps.incremental.outputs.cache-matched-key != ''");
    expect(prune.run).toBe('node scripts/ci-prune-incremental-dist.mjs');
    // npm ci empties node_modules, so the state lands after it; the smoke follows the prune.
    expect(index('Install dependencies')).toBeLessThan(index('Restore incremental build state'));
    expect(index('Restore incremental build state')).toBeLessThan(index('Prune stale incremental outputs'));
    expect(index('Prune stale incremental outputs')).toBeLessThan(index('Install this commit and run phm --version'));
    expect(steps[index('Install this commit and run phm --version')]!.run).toBe('node .github/scripts/ci-install-smoke.mjs commit');
  });

  it('never saves build state from the smoke', () => {
    expect(steps.some((step) => String(step.uses ?? '').startsWith('actions/cache/save@'))).toBe(false);
  });
});
