import { describe, expect, it, vi } from 'vitest';
import { cmdFleetSpend } from '../src/cli/fleet-spend.js';
import type { SpendRow, SpendSnapshot } from '../src/core/usage/spend.js';

const row = (overrides: Partial<SpendRow> = {}): SpendRow => ({
  pool: 'example', unit: 'percent', reason: null, usedPercent: 0, resetAt: null,
  hoursLeft: null, burnPerHour: 0, projectedUnusedPercent: null, projectedUsedPercent: null,
  remainingUsd: null, projectedUnusedUsd: null, verdict: 'on-pace', status: 'on-pace',
  summary: 'ordinary', resetsIn: null, ...overrides,
});

describe('public fleet spend output', () => {
  it.each([[[]], [['--json']]])('scrubs the report without changing its source: %j', async (args) => {
    const home = process.env.HOME!;
    const unsafe = `${home}/private\nforged\u001b[31m\u2028more\u200e`;
    const snapshot: SpendSnapshot = {
      schema: 'usage.spend.v1', v: 1, asOf: null, headline: `Report ${unsafe}`,
      pools: [row(), row({ pool: 'other', usedPercent: null, burnPerHour: null,
        status: 'unknown', verdict: 'unknown', reason: unsafe, summary: unsafe })],
    };
    const original = structuredClone(snapshot);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdFleetSpend(args, async () => snapshot)).toBe(0);
      const output = log.mock.calls.map(call => String(call[0])).join('\n');
      expect(output).not.toContain(home);
      expect(snapshot).toEqual(original);
      if (args.length) {
        const parsed = JSON.parse(output) as SpendSnapshot;
        expect(parsed.schema).toBe('usage.spend.v1');
        expect(parsed.headline).toContain('~/private');
        expect(parsed.pools[1].summary).toContain('~/private');
        expect(parsed.pools[0].usedPercent).toBe(0);
        expect(parsed.pools[1].usedPercent).toBeNull();
      } else {
        expect(log).toHaveBeenCalledTimes(3);
        for (const [line] of log.mock.calls) expect(String(line)).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
        expect(output).toContain('~/private');
        expect(output).toContain('example: on-pace · 0% used · burn 0%/h');
        expect(output).toContain('other: unknown (');
      }
    } finally {
      log.mockRestore();
    }
  });
});
