import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetSpendRecord } from '../src/cli/fleet-spend-record.js';
import { parseSpendDecision } from '../src/core/providers/coding-cli/ledger.js';
import { SPEND_ROW_MAX_BYTES } from '../src/core/providers/coding-cli/ledger-append.js';

const row = {
  ts: '2026-11-02T00:00:00.000Z', poolId: 'fake-pool', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'low', backend: 'fake-backend', accountId: 'fake-account', model: 'fake-model',
  escalations: 0, verification: 'passed', ci: 'passed', merged: true, timeMs: 1200, quota: null, cost: null,
};
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'spend-stdin-deadline-'));
  dirs.push(dir);
  const file = join(dir, 'ledger.jsonl');
  const rowFile = join(dir, 'row.json');
  const before = Buffer.from('existing synthetic ledger bytes\n');
  writeFileSync(file, before);
  writeFileSync(rowFile, JSON.stringify(row));
  return { file, rowFile, before };
}

async function run(args: string[], input: NodeJS.ReadableStream) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmdFleetSpendRecord([...args, '--json'], input);
  expect(out).toHaveBeenCalledOnce();
  expect(err).not.toHaveBeenCalled();
  const output = String(out.mock.calls[0]![0]);
  expect(output).not.toContain('fake-account');
  expect(output).not.toContain('fake-pool');
  const receipt = JSON.parse(output);
  out.mockRestore();
  err.mockRestore();
  return { code, receipt, output };
}

function endedInput() {
  const read = vi.fn();
  const input = new Readable({ read });
  input.push(JSON.stringify(row));
  input.push(null);
  return { input, read };
}

function expectNoListeners(input: PassThrough) {
  expect(input.listenerCount('data')).toBe(0);
  expect(input.listenerCount('end')).toBe(0);
  expect(input.listenerCount('error')).toBe(0);
  expect(input.listenerCount('close')).toBe(0);
}

describe('fleet spend-record stdin deadline', () => {
  it('documents the bounded no-write input deadline in help', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetSpendRecord(['--help'], new PassThrough())).toBe(0);
    const help = String(out.mock.calls[0]![0]);
    expect(help).toContain('--stdin-timeout-ms <positive safe integer>');
    expect(help).toContain('expiry refuses the row and writes nothing');
  });

  it('previews and applies complete input before the deadline exactly once', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const args = ['--file', file, '--row-stdin', '--stdin-timeout-ms', '9007199254740991'];

    const previewInput = new PassThrough();
    previewInput.end(JSON.stringify(row));
    const previewPending = run(args, previewInput);
    await vi.advanceTimersByTimeAsync(0);
    expect(await previewPending).toMatchObject({ code: 0, receipt: { status: 'preview', appended: false } });
    expect(readFileSync(file)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
    expectNoListeners(previewInput);

    const applyInput = new PassThrough();
    applyInput.end(JSON.stringify(row));
    const applyPending = run([...args, '--apply'], applyInput);
    await vi.advanceTimersByTimeAsync(0);
    expect(await applyPending).toMatchObject({ code: 0, receipt: { status: 'applied', appended: true } });
    expect(readFileSync(file, 'utf8')).toBe(before.toString() + JSON.stringify(parseSpendDecision(JSON.stringify(row))) + '\n');
    expect(vi.getTimerCount()).toBe(0);
    expectNoListeners(applyInput);
  });

  it('refuses a stream that never ends and leaves the original ledger bytes after late delivery', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const input = new PassThrough();
    const pending = run(['--file', file, '--row-stdin', '--stdin-timeout-ms', '30', '--apply'], input);
    await vi.advanceTimersByTimeAsync(30);
    const result = await pending;
    expect(result).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false, error: 'standard input exceeded the input deadline' } });
    expect(Object.keys(result.receipt).sort()).toEqual(['appended', 'error', 'schema', 'status']);
    expect(readFileSync(file)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
    expectNoListeners(input);

    input.write(JSON.stringify(row));
    input.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(readFileSync(file)).toEqual(before);
  });

  it('times out a partial row that stalls and ignores its late completion', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const encoded = JSON.stringify(row);
    const input = new PassThrough();
    input.write(encoded.slice(0, 40));
    const pending = run(['--file', file, '--row-stdin', '--stdin-timeout-ms', '25', '--apply'], input);
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false, error: 'standard input exceeded the input deadline' } });
    expect(readFileSync(file)).toEqual(before);

    input.write(encoded.slice(40));
    input.end();
    await vi.advanceTimersByTimeAsync(10);
    expect(readFileSync(file)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses one whole-input deadline rather than resetting it for each chunk', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const input = new PassThrough();
    const pending = run(['--file', file, '--row-stdin', '--stdin-timeout-ms', '40', '--apply'], input);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(20);
    input.write(JSON.stringify(row).slice(0, 20));
    await vi.advanceTimersByTimeAsync(19);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false, error: 'standard input exceeded the input deadline' } });
    expect(settled).toBe(true);
    expect(readFileSync(file)).toEqual(before);
  });

  it.each([
    ['missing value', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms']],
    ['zero', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms', '0']],
    ['negative', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms', '-1']],
    ['fractional', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms', '1.5']],
    ['unsafe', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms', '9007199254740992']],
    ['duplicate', (file: string) => ['--file', file, '--row-stdin', '--stdin-timeout-ms', '10', '--stdin-timeout-ms', '20']],
    ['row file source', (file: string, rowFile: string) => ['--file', file, '--row-file', rowFile, '--stdin-timeout-ms', '10']],
    ['no stdin source', (file: string) => ['--file', file, '--stdin-timeout-ms', '10']],
  ])('refuses %s before consuming input', async (_name, args) => {
    const { file, rowFile } = setup();
    const unterminated = Buffer.from('unterminated synthetic ledger');
    writeFileSync(file, unterminated);
    const { input, read } = endedInput();
    expect(await run(args(file, rowFile), input)).toMatchObject({
      code: 2,
      receipt: { status: 'refused', appended: false, error: 'Invalid arguments. See fleet spend-record --help.' },
    });
    expect(read).not.toHaveBeenCalled();
    expect(readFileSync(file)).toEqual(unterminated);
  });

  it('clears the deadline and stream listeners after a byte-ceiling refusal', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const input = new PassThrough();
    input.end('é'.repeat(SPEND_ROW_MAX_BYTES / 2 + 1));
    const pending = run(['--file', file, '--row-stdin', '--stdin-timeout-ms', '1000', '--apply'], input);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false } });
    expect(readFileSync(file)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
    expectNoListeners(input);
  });

  it('clears the deadline and stream listeners after a stream failure without exposing it', async () => {
    vi.useFakeTimers();
    const { file, before } = setup();
    const input = new PassThrough();
    const pending = run(['--file', file, '--row-stdin', '--stdin-timeout-ms', '1000', '--apply'], input);
    input.destroy(new Error('synthetic-private-marker'));
    expect(await pending).toMatchObject({ code: 2, receipt: { status: 'refused', appended: false, error: 'standard input could not be read' } });
    expect(readFileSync(file)).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
    expectNoListeners(input);
  });
});
