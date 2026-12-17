import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet.js';
import {
  readSpendLedger,
  SPEND_LEDGER_MAX_BYTES,
  SPEND_LEDGER_MAX_ROWS,
} from '../src/core/providers/coding-cli/ledger.js';

afterEach(() => vi.restoreAllMocks());

const loaders = { 'spend-record': () => import('../src/cli/fleet-spend-record.js') };

// Plainly fake data only. The account identifier must never reach CLI output.
const ACCOUNT = 'acct-fake-1216s14';
const NEW_TS = '2026-12-16T00:00:00.000Z';
const rowAt = (i: number) => JSON.stringify({
  ts: `2026-11-02T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
  poolId: 'pool-fake-1216s14', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake-backend', accountId: ACCOUNT, model: 'fake-model-1216s14',
  escalations: 0, verification: 'passed', ci: 'passed', merged: true, timeMs: 1000 + i, quota: null, cost: null,
});
const ledgerWith = (n: number) => Array.from({ length: n }, (_, i) => rowAt(i)).join('\n') + '\n';
const newRow = JSON.stringify({ ...JSON.parse(rowAt(0)), ts: NEW_TS });

function setup(ledger: string) {
  const dir = mkdtempSync(join(tmpdir(), 'spend-ceiling-1216s14-'));
  const file = join(dir, 'ledger.jsonl');
  const rowFile = join(dir, 'row.json');
  writeFileSync(file, ledger);
  writeFileSync(rowFile, newRow);
  return { dir, file, rowFile };
}

async function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((s?: unknown) => { out.push(String(s)); });
  vi.spyOn(console, 'error').mockImplementation((s?: unknown) => { err.push(String(s)); });
  const code = await cmdFleet(['spend-record', ...args], loaders);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('fleet spend-record row ceiling (RQ-PHX-SPENDROWCEILING1216S14)', () => {
  it('permits preview and one apply at 199 valid rows; the 200th stays in the default read', async () => {
    const { file, rowFile } = setup(ledgerWith(SPEND_LEDGER_MAX_ROWS - 1));
    const before = readFileSync(file, 'utf8');

    const preview = await run(['--file', file, '--row-file', rowFile, '--json']);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.out)).toMatchObject({ status: 'preview', appended: false });
    expect(readFileSync(file, 'utf8')).toBe(before);

    const apply = await run(['--file', file, '--row-file', rowFile, '--apply', '--json']);
    expect(apply.code).toBe(0);
    expect(JSON.parse(apply.out)).toMatchObject({ status: 'applied', appended: true });
    const read = readSpendLedger(file);
    expect(read.validRows).toBe(SPEND_LEDGER_MAX_ROWS);
    expect(read.rows).toHaveLength(SPEND_LEDGER_MAX_ROWS);
    expect(read.rowsTruncated).toBe(false);
    expect(read.rows[SPEND_LEDGER_MAX_ROWS - 1]).toMatchObject({ ts: NEW_TS, accountId: ACCOUNT });
  });

  it('refuses preview and apply at 200 valid rows with the same fixed error and no mutation', async () => {
    const { file, rowFile } = setup(ledgerWith(SPEND_LEDGER_MAX_ROWS));
    const before = readFileSync(file, 'utf8');
    for (const extra of [[], ['--apply']]) {
      const r = await run(['--file', file, '--row-file', rowFile, '--json', ...extra]);
      expect(r.code).toBe(2);
      const receipt = JSON.parse(r.out);
      expect(receipt).toMatchObject({ schema: 'fleet.spend-record.v1', status: 'refused', appended: false });
      expect(receipt.error).toBe('ledger is at the read ceiling; refusing to append');
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('does not count blank or malformed lines toward the row ceiling', async () => {
    const noise = ['', '   ', 'not json at all', '{"billing":"free"}', '[1,2,3]'].join('\n') + '\n';
    const { file, rowFile } = setup(noise + ledgerWith(SPEND_LEDGER_MAX_ROWS - 1) + noise);
    const apply = await run(['--file', file, '--row-file', rowFile, '--apply', '--json']);
    expect(apply.code).toBe(0);
    const read = readSpendLedger(file);
    expect(read.validRows).toBe(SPEND_LEDGER_MAX_ROWS);
    expect(read.rowsTruncated).toBe(false);
    expect(read.invalidRows).toBe(6);
    expect(read.rows[SPEND_LEDGER_MAX_ROWS - 1]).toMatchObject({ ts: NEW_TS });
    // One more row would now land past the ceiling and is refused.
    expect((await run(['--file', file, '--row-file', rowFile, '--apply', '--json'])).code).toBe(2);
  });

  it('keeps the unterminated-last-line and byte-ceiling refusals intact', async () => {
    const { dir, rowFile } = setup(ledgerWith(3));
    const unterminated = join(dir, 'unterminated.jsonl');
    writeFileSync(unterminated, ledgerWith(3).trimEnd());
    for (const extra of [[], ['--apply']]) {
      expect((await run(['--file', unterminated, '--row-file', rowFile, ...extra])).code).toBe(2);
    }
    expect(readFileSync(unterminated, 'utf8')).toBe(ledgerWith(3).trimEnd());

    const full = join(dir, 'full.jsonl');
    writeFileSync(full, '\n'.repeat(SPEND_LEDGER_MAX_BYTES));
    expect((await run(['--file', full, '--row-file', rowFile, '--apply', '--json'])).code).toBe(2);
    expect(readFileSync(full, 'utf8')).toBe('\n'.repeat(SPEND_LEDGER_MAX_BYTES));
  });

  it('reports refused receipts through the real preview/apply JSON path with no sensitive fields', async () => {
    const { dir, file, rowFile } = setup(ledgerWith(SPEND_LEDGER_MAX_ROWS));
    const before = readFileSync(file, 'utf8');
    for (const extra of [[], ['--apply']]) {
      const r = await run(['--file', file, '--row-file', rowFile, '--json', ...extra]);
      expect(r.code).toBe(2);
      const receipt = JSON.parse(r.out);
      expect(receipt).toMatchObject({ schema: 'fleet.spend-record.v1', status: 'refused', appended: false });
      expect(r.out).not.toContain(dir);
      expect(r.out).not.toContain('ledger.jsonl');
      expect(r.out).not.toContain('row.json');
      expect(r.out).not.toContain(ACCOUNT);
      expect(r.out).not.toContain('fake-model-1216s14');
      expect(r.out).not.toContain('pool-fake-1216s14');
      expect(r.out).not.toContain(NEW_TS);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
