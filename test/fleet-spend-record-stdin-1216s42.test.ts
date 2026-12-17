import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSpendRecord } from '../src/cli/fleet-spend-record.js';
import { parseSpendDecision } from '../src/core/providers/coding-cli/ledger.js';
import { SPEND_ROW_MAX_BYTES } from '../src/core/providers/coding-cli/ledger-append.js';

const row = {
  ts: '2026-11-02T00:00:00.000Z', poolId: 'synthetic-private-marker', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake-backend', accountId: 'fake-account', model: 'fake-model',
  escalations: 0, verification: 'passed', ci: 'passed', merged: true, timeMs: 1200, quota: null, cost: null,
};
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'spend-stdin-'));
  dirs.push(dir);
  const file = join(dir, 'ledger');
  const before = 'synthetic ledger\n';
  writeFileSync(file, before);
  return { file, before };
}
async function run(args: string[], input: NodeJS.ReadableStream) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmdFleetSpendRecord([...args, '--json'], input);
  expect(out).toHaveBeenCalledOnce();
  expect(err).not.toHaveBeenCalled();
  const output = String(out.mock.calls[0]![0]);
  expect(output).not.toContain('synthetic-private-marker');
  const receipt = JSON.parse(output);
  out.mockRestore(); err.mockRestore();
  return { code, receipt };
}

describe('fleet spend-record stdin', () => {
  it('previews and applies one canonical row', async () => {
    const { file, before } = setup();
    const args = ['--file', file, '--row-stdin'];
    expect(await run(args, Readable.from([JSON.stringify(row)]))).toMatchObject({ code: 0, receipt: { status: 'preview', appended: false } });
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(await run([...args, '--apply'], Readable.from([JSON.stringify(row)]))).toMatchObject({ code: 0, receipt: { status: 'applied', appended: true } });
    expect(readFileSync(file, 'utf8')).toBe(before + JSON.stringify(parseSpendDecision(JSON.stringify(row))) + '\n');
  });

  it.each([
    ['empty', () => Readable.from([])],
    ['malformed', () => Readable.from(['synthetic-private-marker'])],
    ['multiple', () => Readable.from([JSON.stringify(row) + JSON.stringify(row)])],
    // eslint-disable-next-line require-yield -- the stream must fail before producing any chunk
    ['failure', () => Readable.from((async function* () { throw new Error('synthetic-private-marker'); })())],
    ['multibyte overflow', () => Readable.from(['é'.repeat(SPEND_ROW_MAX_BYTES / 2 + 1)])],
    ['interactive', () => Object.assign(Readable.from([]), { isTTY: true })],
  ])('refuses %s without appending', async (_name, input) => {
    const { file, before } = setup();
    expect(await run(['--file', file, '--row-stdin', '--apply'], input())).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false } });
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it.each([
    ['duplicate stdin', (file: string) => ['--file', file, '--row-stdin', '--row-stdin']],
    ['both sources', (file: string) => ['--file', file, '--row-stdin', '--row-file', '/synthetic/row']],
    ['invalid target', () => ['--file', '/synthetic/missing', '--row-stdin']],
  ])('refuses %s before consuming input', async (_name, args) => {
    const { file, before } = setup();
    const read = vi.fn();
    const input = new Readable({ read });
    expect(await run(args(file), input)).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false } });
    expect(read).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('stops consuming as soon as the byte ceiling is exceeded', async () => {
    const { file, before } = setup();
    const next = vi.fn();
    const input = { [Symbol.asyncIterator]: async function* () {
      yield 'é'.repeat(SPEND_ROW_MAX_BYTES / 2 + 1);
      next();
      yield 'more';
    } } as unknown as NodeJS.ReadableStream;
    expect(await run(['--file', file, '--row-stdin', '--apply'], input)).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false } });
    expect(next).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
