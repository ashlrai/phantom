import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSpendLedgerReport, cmdFleetSpendLedger } from '../src/cli/fleet-spend-ledger.js';
import { readSpendLedger, SPEND_LEDGER_MAX_ROWS } from '../src/core/providers/coding-cli/ledger.js';

const row = JSON.stringify({
  ts: '2026-12-15', poolId: 'pool', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'test', accountId: 'private-account-marker', model: null,
  escalations: 0, verification: 'passed', ci: 'unknown', merged: false, timeMs: 1, quota: null, cost: null,
});
const invalid = 'malformed-private-row-marker';
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'spend-evidence-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  writeFileSync(file, content);
  return file;
}
async function run(file: string, json: boolean) {
  const output: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((value: unknown) => { output.push(String(value)); });
  const code = await cmdFleetSpendLedger(['--file', file, ...(json ? ['--json'] : [])]);
  log.mockRestore();
  return { code, output: output.join('\n') };
}

describe('spend ledger evidence quality', () => {
  it.each([
    ['empty', '', 'empty', 'complete', 0, 0],
    ['valid', `${row}\n`, 'ok', 'complete', 1, 0],
    ['invalid only', `${invalid}\n`, 'ok', 'degraded', 0, 1],
    ['mixed', `${row}\n${invalid}\n`, 'ok', 'degraded', 1, 1],
    ['row truncated', `${row}\n`.repeat(SPEND_LEDGER_MAX_ROWS + 1), 'ok', 'degraded', SPEND_LEDGER_MAX_ROWS + 1, 0],
  ])('qualifies %s in JSON and text without exposing private data', async (_name, content, status, evidence, valid, invalidCount) => {
    const file = fixture(content);
    const json = await run(file, true);
    const human = await run(file, false);
    const expectedCode = evidence === 'degraded' ? 1 : 0;
    expect(json.code).toBe(expectedCode);
    expect(human.code).toBe(expectedCode);
    expect(JSON.parse(json.output)).toMatchObject({ status, evidence, counts: { valid, invalid: invalidCount } });
    expect(human.output).toContain(`Evidence: ${evidence}.`);
    for (const output of [json.output, human.output]) {
      expect(output).not.toContain(invalid);
      expect(output).not.toContain('private-account-marker');
    }
  });

  it('marks byte and row truncation as degraded independently, including when no rows were read', () => {
    const file = fixture(`${row}\n${row}\n`);
    const bytes = readSpendLedger(file, { maxBytes: 1 });
    const rows = readSpendLedger(file, { maxRows: 1 });
    expect(bytes.bytesTruncated).toBe(true);
    expect(bytes.validRows).toBe(0);
    expect(buildSpendLedgerReport(file, bytes).evidence).toBe('degraded');
    expect(rows.rowsTruncated).toBe(true);
    expect(buildSpendLedgerReport(file, rows).evidence).toBe('degraded');
  });
});
