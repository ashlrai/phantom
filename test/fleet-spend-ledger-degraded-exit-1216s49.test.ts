import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSpendLedger } from '../src/cli/fleet-spend-ledger.js';
import { SPEND_LEDGER_MAX_BYTES, SPEND_LEDGER_MAX_ROWS } from '../src/core/providers/coding-cli/ledger.js';

const row = JSON.stringify({
  ts: '2026-01-01T00:00:00Z', poolId: 'example', billing: 'local', balanceKnown: false,
  expiryKnown: false, complexity: 'low', risk: 'low', backend: 'fake', accountId: null,
  model: null, escalations: 0, verification: 'unknown', ci: 'unknown', merged: false,
  timeMs: 0, quota: null, cost: null,
}) + '\n';
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(content?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-exit-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  if (content !== undefined) writeFileSync(file, content);
  return file;
}
async function run(file: string, json = true) {
  const output: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmdFleetSpendLedger(['--file', file, ...(json ? ['--json'] : [])]);
  vi.restoreAllMocks();
  return { code, output: output.join('\n') };
}

describe('spend ledger degraded exit status', () => {
  it.each([['one row', row], ['empty', '']])('%s is complete', async (_name, content) => {
    const file = fixture(content);
    const result = await run(file);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output).evidence).toBe('complete');
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('retains valid rows in degraded JSON and text', async () => {
    const content = row + 'invalid\n';
    const file = fixture(content);
    const result = await run(file);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.output);
    expect(report).toMatchObject({ evidence: 'degraded', counts: { valid: 1, invalid: 1, listed: 1 }, rows: [{ poolId: 'example', quota: null }] });
    expect(result.output).not.toContain('invalid\\n');
    const human = await run(file, false);
    expect(human.code).toBe(1);
    expect(human.output).toContain('Evidence: degraded');
    expect(human.output).toContain('example');
    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('exits 1 when bytes are truncated', async () => {
    const file = fixture(row + ' '.repeat(SPEND_LEDGER_MAX_BYTES));
    const result = await run(file);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.output).truncated.bytes).toBe(true);
  });

  it('exits 1 when rows are truncated', async () => {
    const file = fixture(row.repeat(SPEND_LEDGER_MAX_ROWS + 1));
    const result = await run(file);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.output).truncated.rows).toBe(true);
  });

  it('keeps unavailable and usage refusals at 2', async () => {
    const result = await run(fixture());
    expect(result.code).toBe(2);
    expect(JSON.parse(result.output).status).toBe('unavailable');
    expect((await run('relative')).code).toBe(2);
  });
});
