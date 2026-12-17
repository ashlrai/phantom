import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildSpendLedgerReport, cmdFleetSpendLedger } from '../src/cli/fleet-spend-ledger.js';
import { readSpendLedger } from '../src/core/providers/coding-cli/ledger.js';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const row = (overrides: Record<string, unknown> = {}) => ({
  ts: '2026-01-01', poolId: 'alpha', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake', accountId: 'private-marker', model: null,
  escalations: 0, verification: 'passed', ci: 'passed', merged: true, timeMs: 1, quota: 1, cost: 2, ...overrides,
});
function fixture(rows: object[]) {
  const dir = mkdtempSync(join(tmpdir(), 'pool-totals-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
async function run(file: string, json = true) {
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((value: unknown) => { output.push(String(value)); });
  const code = await cmdFleetSpendLedger(['--file', file, ...(json ? ['--json'] : [])]);
  log.mockRestore();
  return { code, output: output.join('\n') };
}

it('separates mixed pool units and preserves public output', async () => {
  const file = fixture([row({ poolId: 'beta', cost: 3 }), row()]);
  const result = await run(file);
  expect(result.code).toBe(0);
  const report = JSON.parse(result.output);
  expect(report.measured).toMatchObject({ basis: 'listed-rows', merged: 2, verificationPassed: 2, ciPassed: 2,
    cost: { known: 2, unknown: 0, total: null, reason: 'mixed-pool-units' },
    quota: { total: null, reason: 'mixed-pool-units' },
    pools: [{ poolId: 'alpha', billing: 'credit', cost: { total: 2 } }, { poolId: 'beta', billing: 'credit', cost: { total: 3 } }] });
  expect(result.output).not.toContain('private-marker');
  const human = await run(file, false);
  expect(human.output).toContain('different pool and billing units cannot be combined');
  expect(human.output).toContain('Pool alpha credit: quota=1 cost=2');
});

it('separates billing and counts unknown values', async () => {
  const result = await run(fixture([row(), row({ billing: 'local', cost: null, quota: null })]));
  const measured = JSON.parse(result.output).measured;
  expect(measured.cost).toMatchObject({ known: 1, unknown: 1, total: null, reason: 'mixed-pool-units' });
  expect(measured.pools[1]).toMatchObject({ billing: 'local', cost: { known: 0, unknown: 1, total: null } });
});

it('keeps compatible totals and explains overflow', async () => {
  const result = await run(fixture([row(), row({ cost: 3 })]));
  expect(JSON.parse(result.output).measured.cost).toEqual({ known: 2, unknown: 0, total: 5 });
  const overflow = await run(fixture([row({ cost: Number.MAX_VALUE }), row({ cost: Number.MAX_VALUE })]));
  const measured = JSON.parse(overflow.output).measured;
  expect(measured.cost).toMatchObject({ total: null, reason: 'overflow' });
  expect(measured.pools[0].cost).toMatchObject({ total: null, reason: 'overflow' });
});

it('labels truncated and empty evidence using only listed rows', () => {
  const file = fixture([row(), row({ cost: 3 })]);
  const report = buildSpendLedgerReport(file, readSpendLedger(file, { maxRows: 1 }));
  expect(report.truncated.rows).toBe(true);
  expect(report.measured).toMatchObject({ basis: 'listed-rows', cost: { total: 2 } });
  const empty = buildSpendLedgerReport(file, readSpendLedger(file, { maxRows: 0 }));
  expect(empty.measured.cost.total).toBeNull();
  expect(empty.measured.pools).toEqual([]);
});
