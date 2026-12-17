/**
 * Interactive rollup callers use buildRollupAsync.
 *
 * buildRollup refills each stale repo's commit count with one blocking
 * `git log` (execFileSync), one repo after another; a CLI process starts with
 * a cold cache, so `phm status` and `phm pulse` paid one serial spawn per
 * tracked repo (~600 ms of 970 ms with 30 repos). buildRollupAsync warms the
 * same cache with bounded concurrent spawns first. These checks keep the
 * user-facing entry points on the async variant.
 *
 * HOME is relocated by test/setup/home.ts; the rollup module is mocked, so no
 * git, usage source or index is read.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const FIXTURE = vi.hoisted(() => ({
  window: '1d', since: '2026-12-15T00:00:00.000Z',
  totals: { tokensIn: 0, tokensOut: 0, estCostUsd: 0, sessions: 0, commits: 3 },
  byProject: [], byModel: [], byDay: [],
  budget: { level: 'ok', window: '1d', message: '', spentUsd: 0, capUsd: null, spentTokens: 0, capTokens: null },
}));

const rollupMocks = vi.hoisted(() => ({
  buildRollupAsync: vi.fn(async () => FIXTURE),
  buildRollup: vi.fn(() => { throw new Error('synchronous buildRollup must not be called'); }),
}));

vi.mock('../src/core/observability/rollup.js', () => rollupMocks);

const { callNativeTool } = await import('../src/core/mcp-native.js');

describe('rollup callers use the async variant', () => {
  it('the ashlr_pulse MCP tool awaits buildRollupAsync', async () => {
    const result = await callNativeTool('ashlr_pulse', { window: '1d' });
    expect(result.isError).toBeUndefined();
    expect(rollupMocks.buildRollupAsync).toHaveBeenCalledWith('1d', expect.any(Object));
    expect(rollupMocks.buildRollup).not.toHaveBeenCalled();
    expect(result.content.map((c) => c.text).join('')).toContain('"commits": 3');
  });

  it('phm status builds its activity line with buildRollupAsync', () => {
    // src/cli/index.ts runs main() on import, so pin the call site in source.
    const source = readFileSync(new URL('../src/cli/index.ts', import.meta.url), 'utf8');
    expect(source).toContain("m.buildRollupAsync('7d', cfg)");
    expect(source).not.toMatch(/\bbuildRollup\(/);
  });
});
