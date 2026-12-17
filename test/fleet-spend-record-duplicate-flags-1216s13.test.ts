import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSpendRecord } from '../src/cli/fleet-spend-record.js';
import { parseSpendDecision } from '../src/core/providers/coding-cli/ledger.js';

const row = {
  ts: '2026-11-02T00:00:00.000Z', poolId: 'fake-pool', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake-backend', accountId: 'fake-account', model: 'fake-model',
  escalations: 0, verification: 'passed', ci: 'passed', merged: true, timeMs: 1200, quota: null, cost: null,
};
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'spend-flags-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  const rowFile = join(dir, 'row.json');
  const before = Buffer.from('existing synthetic ledger bytes\n');
  writeFileSync(file, before);
  writeFileSync(rowFile, JSON.stringify(row));
  return { file, rowFile, before };
}

describe('fleet spend-record duplicate switches', () => {
  it.each([
    ['apply', ['--apply', '--json', '--apply']],
    ['json', ['--apply', '--json', '--json']],
  ])('refuses repeated %s without touching the ledger', async (_name, flags) => {
    const { file, rowFile, before } = setup();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetSpendRecord(['--file', file, '--row-file', rowFile, ...flags])).toBe(2);
    expect(out).toHaveBeenCalledOnce();
    expect(err).not.toHaveBeenCalled();
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.spend-record.v1', status: 'refused', appended: false,
      error: 'Invalid arguments. See fleet spend-record --help.',
    });
    expect(readFileSync(file)).toEqual(before);
  });

  it('appends one parsed fake row with single switches', async () => {
    const { file, rowFile, before } = setup();
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetSpendRecord(['--file', file, '--row-file', rowFile, '--apply', '--json'])).toBe(0);
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ status: 'applied', appended: true });
    expect(readFileSync(file, 'utf8')).toBe(before.toString() + JSON.stringify(parseSpendDecision(JSON.stringify(row))) + '\n');
  });
});
