import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readWorkDispatchJournal, workDispatchJournalPath, workDispatchResultBody, workDispatchReceiptSchema,
  type WorkDispatchReceipt,
} from '../src/core/agentnet/work-dispatch-journal.js';

const hex = (c: string, n: number) => c.repeat(n);
const receipt = (over: Record<string, unknown> = {}): WorkDispatchReceipt => workDispatchReceiptSchema.parse({
  kind: 'work.result', jobId: 'job-1', claimKey: 'repo:ashlrai/phantom', queueId: `peer-work-${hex('a', 32)}`,
  receiptId: `pw-${hex('b', 32)}`, outcome: 'complete', peer: 'agent0', consumer: 'agent1',
  digest: hex('c', 64), at: 1_700_000_000_000, ...over,
});

let busRoot: string;
const file = () => workDispatchJournalPath(busRoot);
const put = (value: unknown, mode = 0o600) => {
  mkdirSync(dirname(file()), { recursive: true, mode: 0o700 });
  writeFileSync(file(), typeof value === 'string' ? value : JSON.stringify(value), { mode });
  chmodSync(file(), mode);
};

beforeEach(() => { busRoot = mkdtempSync(join(tmpdir(), 'work-dispatch-journal-')); });
afterEach(() => { rmSync(busRoot, { recursive: true, force: true }); });

describe('readWorkDispatchJournal', () => {
  it('reports missing when dispatch never ran', () => {
    expect(readWorkDispatchJournal(busRoot)).toEqual({ status: 'missing', receipts: [] });
  });

  it('returns the receipts of a private, valid journal', () => {
    const rows = [receipt(), receipt({ outcome: 'failed', reason: 'peer-refused', jobId: 'job-2' })];
    put({ version: 1, receipts: rows });
    expect(readWorkDispatchJournal(busRoot)).toEqual({ status: 'available', receipts: rows });
  });

  it('is available with no receipts for an empty journal', () => {
    put({ version: 1, receipts: [] });
    expect(readWorkDispatchJournal(busRoot)).toEqual({ status: 'available', receipts: [] });
  });

  it('refuses a journal other users could read (POSIX mode check)', () => {
    put({ version: 1, receipts: [receipt()] }, 0o644);
    // Windows has no POSIX mode bits, so the reader cannot tell and accepts the file there.
    expect(readWorkDispatchJournal(busRoot).status)
      .toBe(process.platform === 'win32' ? 'available' : 'unavailable');
  });

  it.each([
    ['unparseable text', 'not json {'],
    ['an unknown version', { version: 2, receipts: [] }],
    ['an unknown top-level field', { version: 1, receipts: [], extra: true }],
    ['a receipt with a bad digest', { version: 1, receipts: [{ ...receipt(), digest: 'xyz' }] }],
    ['a receipt with an unknown field', { version: 1, receipts: [{ ...receipt(), token: 'x' }] }],
    ['more than 512 receipts', { version: 1, receipts: Array.from({ length: 513 }, () => receipt()) }],
  ])('proves no published result when the journal holds %s', (_name, value) => {
    put(value);
    expect(readWorkDispatchJournal(busRoot)).toEqual({ status: 'unavailable', receipts: [] });
  });
});

describe('workDispatchResultBody', () => {
  it('keeps only the work.result fields, dropping host-private bookkeeping', () => {
    const body = workDispatchResultBody(receipt({ sent: 'admitted', queueDigest: hex('d', 64) }));
    expect(body).toEqual({
      kind: 'work.result', jobId: 'job-1', claimKey: 'repo:ashlrai/phantom',
      queueId: `peer-work-${hex('a', 32)}`, receiptId: `pw-${hex('b', 32)}`, outcome: 'complete',
    });
  });

  it('carries the reason only when there is one', () => {
    expect(workDispatchResultBody(receipt({ outcome: 'failed', reason: 'peer-refused' })))
      .toMatchObject({ outcome: 'failed', reason: 'peer-refused' });
    expect(workDispatchResultBody(receipt())).not.toHaveProperty('reason');
  });
});

describe('workDispatchJournalPath', () => {
  it('lives under the bus root agentnet directory', () => {
    expect(workDispatchJournalPath('/bus')).toBe(join('/bus', 'agentnet', 'work-dispatch.json'));
  });
});
