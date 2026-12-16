import { afterEach, describe, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({ open: vi.fn(), check: vi.fn(), append: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  openSync: io.open,
}));
vi.mock('../src/core/providers/coding-cli/ledger-append.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/providers/coding-cli/ledger-append.js')>(),
  checkSpendLedgerTarget: io.check,
  appendSpendDecision: io.append,
}));
import { cmdFleetSpendRecord } from '../src/cli/fleet-spend-record.js';

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('fleet spend-record usage receipts', () => {
  const marker = 'synthetic-private-marker';
  it.each([
    ['unknown before JSON', [marker, '--json']],
    ['unknown after JSON', ['--json', marker]],
    ['missing row file', ['--file', '/synthetic/ledger', '--json']],
    ['duplicate file option', ['--file', '/synthetic/ledger', '--file', '/synthetic/other', '--row-file', '/synthetic/row', '--json']],
    ['relative path', ['--file', marker, '--row-file', '/synthetic/row', '--json']],
    ['missing option value before JSON', ['--file', '--json']],
  ])('%s refuses once before any file access', async (_name, args) => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetSpendRecord(args)).toBe(2);
    expect(out).toHaveBeenCalledOnce();
    expect(err).not.toHaveBeenCalled();
    const output = String(out.mock.calls[0]![0]);
    expect(JSON.parse(output)).toEqual({ schema: 'fleet.spend-record.v1', status: 'refused', appended: false, error: 'Invalid arguments. See fleet spend-record --help.' });
    expect(output).not.toContain(marker);
    expect(io.open).not.toHaveBeenCalled();
    expect(io.check).not.toHaveBeenCalled();
    expect(io.append).not.toHaveBeenCalled();
  });

  it('keeps text usage and standalone help', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleetSpendRecord(['--bad'])).toBe(2);
    expect(err).toHaveBeenCalledOnce();
    expect(err.mock.calls[0]![0]).toContain('Usage: phm fleet spend-record');
    expect(await cmdFleetSpendRecord(['--help'])).toBe(0);
    expect(out.mock.calls[0]![0]).toContain('Preview is the default');
    expect(io.open).not.toHaveBeenCalled();
  });
});
