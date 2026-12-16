import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildSpendLedgerReport, cmdFleetSpendLedger } from '../src/cli/fleet-spend-ledger.js';
import type { SpendDecision, SpendLedgerRead } from '../src/core/providers/coding-cli/ledger.js';

const row = (cost: number | null, quota: number | null = cost): SpendDecision => ({
  ts: '2026-12-16', poolId: 'fake', billing: 'credit', balanceKnown: false, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake', accountId: 'private-marker', model: null,
  escalations: 0, verification: 'unknown', ci: 'unknown', merged: false, timeMs: 0, quota, cost,
});
const report = (rows: SpendDecision[]) => {
  const read: SpendLedgerRead = { rows, validRows: rows.length, invalidRows: 0, fileBytes: 1, bytesRead: 1,
    bytesTruncated: false, rowsTruncated: false, mtimeMs: 0 };
  return buildSpendLedgerReport('/fake', read);
};

describe('spend ledger finite aggregates', () => {
  it('marks overflow explicitly in both metrics and preserves rows through JSON', () => {
    const result = report([row(Number.MAX_VALUE), row(Number.MAX_VALUE)]);
    const serialized = JSON.parse(JSON.stringify(result));
    for (const metric of ['cost', 'quota'] as const) {
      expect(result.measured[metric]).toEqual({ known: 2, unknown: 0, total: null, overflow: true });
      expect(serialized.measured[metric]).toEqual(result.measured[metric]);
    }
    expect(serialized.rows.map((r: SpendDecision) => r.cost)).toEqual([Number.MAX_VALUE, Number.MAX_VALUE]);
    expect(JSON.stringify(serialized)).not.toContain('private-marker');
  });

  it.each([
    [[1, 2], { known: 2, unknown: 0, total: 3 }],
    [[0], { known: 1, unknown: 0, total: 0 }],
    [[null, 2], { known: 1, unknown: 1, total: 2 }],
    [[null, null], { known: 0, unknown: 2, total: null }],
    [[], { known: 0, unknown: 0, total: null }],
  ])('retains finite and unknown semantics for %j', (values, expected) => {
    expect(report(values.map((value) => row(value))).measured.cost).toEqual(expected);
  });

  it('discloses overflow through the CLI using a temporary ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spend-overflow-'));
    const file = join(dir, 'ledger.jsonl');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      writeFileSync(file, [row(Number.MAX_VALUE, null), row(Number.MAX_VALUE, null)].map((r) => JSON.stringify(r)).join('\n'));
      expect(await cmdFleetSpendLedger(['--file', file, '--json'])).toBe(0);
      const json = JSON.parse(String(log.mock.calls[0]?.[0]));
      expect(json.measured.cost).toEqual({ known: 2, unknown: 0, total: null, overflow: true });
      log.mockClear();
      expect(await cmdFleetSpendLedger(['--file', file])).toBe(0);
      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('cost aggregate unavailable: arithmetic overflow');
      expect(output).not.toContain('private-marker');
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
