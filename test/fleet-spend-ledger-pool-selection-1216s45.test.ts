import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSpendLedgerReport, cmdFleetSpendLedger } from '../src/cli/fleet-spend-ledger.js';
import { readSpendLedger } from '../src/core/providers/coding-cli/ledger.js';

const row = (poolId: string, quota: number | null, cost: number | null) => JSON.stringify({
  ts: '2026-12-15', poolId, billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'test', accountId: 'private-account-marker', model: null,
  escalations: 0, verification: 'passed', ci: 'unknown', merged: true, timeMs: 1, quota, cost,
});
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'pool-select-')); dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  writeFileSync(file, `${row('pool', null, 2)}\n${row('pool-extra-secret-marker', 9, 7)}\nmalformed-secret-marker\n`);
  return file;
}
async function run(args: string[]) {
  const output: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((v: unknown) => { output.push(String(v)); });
  vi.spyOn(console, 'error').mockImplementation((v: unknown) => { output.push(String(v)); });
  const code = await cmdFleetSpendLedger(args);
  vi.restoreAllMocks();
  return { code, output: output.join('\n') };
}

describe('spend ledger pool selection', () => {
  it('selects exact IDs, preserves source counts and hides unrelated rows in both formats', async () => {
    const file = fixture();
    const json = await run(['--json', '--pool', 'pool', '--file', file]);
    const text = await run(['--file', file, '--pool', 'pool']);
    expect(json.code).toBe(1); expect(text.code).toBe(1);
    expect(JSON.parse(json.output)).toMatchObject({ counts: { valid: 2, invalid: 1, listed: 2 },
      selection: { pool: 'pool', matched: 1, listed: 1, observation: 'observed' },
      measured: { merged: 1, quota: { known: 0, unknown: 1, total: null }, cost: { total: 2 } } });
    for (const output of [json.output, text.output]) {
      expect(output).not.toContain('pool-extra-secret-marker');
      expect(output).not.toContain('private-account-marker');
      expect(output).not.toContain('malformed-secret-marker');
    }
  });
  it('returns unknown for no match and keeps default output compatible', async () => {
    const file = fixture();
    const missing = await run(['--file', file, '--pool', 'po', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.output)).toMatchObject({ selection: { matched: 0, observation: 'unknown' }, rows: [], measured: { cost: { total: null } } });
    const all = await run(['--file', file, '--json']);
    expect(all.code).toBe(1);
    expect(JSON.parse(all.output)).toMatchObject({ counts: { listed: 2 }, measured: { cost: { total: 9 } } });
    expect(JSON.parse(all.output)).not.toHaveProperty('selection');
  });
  it('qualifies both matches and misses in truncated reads', () => {
    const file = fixture();
    const read = readSpendLedger(file, { maxRows: 1 });
    expect(buildSpendLedgerReport(file, read, 'pool')).toMatchObject({ truncated: { rows: true }, selection: { matched: 1, coverage: 'inconclusive' } });
    expect(buildSpendLedgerReport(file, read, 'pool-extra-secret-marker')).toMatchObject({ selection: { matched: 0, observation: 'unknown', coverage: 'inconclusive' } });
    expect(buildSpendLedgerReport(file, readSpendLedger(file, { maxBytes: 1 }), 'pool')).toMatchObject({ truncated: { bytes: true }, selection: { observation: 'unknown', coverage: 'inconclusive' } });
  });
  it.each([['--pool'], ['--pool', '--json'], ['--pool', 'a', '--pool', 'b'], ['--pool', 'bad/id'], ['--pool', 'a'.repeat(129)], ['--pool=pool']])('rejects invalid selectors before file access (#%#): %j', async (...args) => {
    const result = await run(['--file', '/nonexistent-pool-select', ...args]);
    expect(result.code).toBe(2);
    expect(result.output).not.toContain('Spend ledger is unavailable');
  });
});
