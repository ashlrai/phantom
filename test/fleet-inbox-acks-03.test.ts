import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetInboxAcks } from '../src/cli/fleet-inbox-acks.js';
import type { InboxAck } from '../src/core/fleet/inbox-ack.js';

const LEGACY = '## 2026-11-01 18:06 ET (Mason, relayed) PRIORITY P0\nplain legacy order text';
const A = '2026-11-02T00:27:30-0500 [src:desktop id:fake-a] hello';
const B = '2026-11-02T00:28:30-0500 [src:telegram id:fake-b] please report status on the fake fleet';

let runs: string;
let out: string[];
let err: string[];

const ledgerPath = (): string => join(runs, 'queue', 'inbox-acks.jsonl');
const writeInbox = (...entries: string[]): void => {
  mkdirSync(join(runs, 'leader'), { recursive: true });
  writeFileSync(join(runs, 'leader', 'MASON-INBOX.md'), `${entries.join('\n')}\n`);
};
const writeLedger = (...lines: string[]): void => {
  mkdirSync(join(runs, 'queue'), { recursive: true });
  writeFileSync(ledgerPath(), `${lines.join('\n')}\n`);
};
const run = async (args: string[], senders?: Record<string, (ack: InboxAck) => Promise<void>>): Promise<number> =>
  cmdFleetInboxAcks(['--runs-dir', runs, ...args], { senders });

beforeEach(() => {
  runs = mkdtempSync(join(tmpdir(), 'inbox-acks-'));
  out = []; err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(runs, { recursive: true, force: true }); });

describe('fleet inbox-acks', () => {
  it('reports acked, pending and no-channel with totals', async () => {
    writeInbox(LEGACY, A, B);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    expect(await run([])).toBe(0);
    expect(out[0]).toMatch(/^no-channel {2}- {2}\S{12} {2}## 2026-11-01/);
    expect(out[1]).toMatch(/^acked {2}desktop {2}fake-a {2}hello$/);
    expect(out[2]).toMatch(/^pending {2}telegram {2}fake-b {2}please report status/);
    expect(out[3]).toBe('Totals: 1 acked, 0 skipped, 1 pending, 1 no-channel');
  });

  it('prints json without bodies and truncates plain previews to 60 chars', async () => {
    const long = `2026-11-02T00:29:30-0500 [src:phone id:fake-c] ${'word '.repeat(30)}TAILMARKER`;
    writeInbox(LEGACY, A, long);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'skipped', reason: 'channel has no sender' }));
    await run(['--json']);
    const json = JSON.parse(out[0]!);
    expect(Object.keys(json).sort()).toEqual(['entries', 'generatedAt', 'malformedLedgerRows', 'matched', 'omitted', 'replies', 'repliesWindowed', 'tailTruncated', 'totals', 'v']);
    expect(json.v).toBe(1);
    expect(json.totals).toEqual({ acked: 0, skipped: 1, pending: 1, noChannel: 1 });
    expect(json.matched).toBe(3);
    expect(json.omitted).toBe(0);
    expect(json.tailTruncated).toBe(false);
    expect(json.entries[1]).toEqual({ entryId: 'fake-a', channel: 'desktop', state: 'skipped', reason: 'channel has no sender' });
    expect(out[0]).not.toContain('TAILMARKER');
    expect(out[0]).not.toContain('plain legacy');
    out.length = 0;
    await run([]);
    expect(out.join('\n')).not.toContain('TAILMARKER');
    expect(out[2]!.split('  ')[3]!.length).toBeLessThanOrEqual(60);
  });

  it('flush sends the pending entry once and a second flush sends nothing', async () => {
    writeInbox(LEGACY, A, B);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    const telegram = vi.fn(async (_ack: InboxAck) => {});
    const desktop = vi.fn(async (_ack: InboxAck) => {});
    await run(['--flush'], { telegram, desktop });
    expect(telegram).toHaveBeenCalledTimes(1);
    expect(telegram.mock.calls[0]![0].entryId).toBe('fake-b');
    expect(desktop).not.toHaveBeenCalled();
    expect(out.at(-1)).toMatch(/^Totals: 2 acked, 0 skipped, 0 pending, 1 no-channel/);
    await run(['--flush'], { telegram, desktop });
    expect(telegram).toHaveBeenCalledTimes(1);
  });

  it('keeps the entry pending when a sender throws', async () => {
    writeInbox(B);
    const telegram = vi.fn(async (_ack: InboxAck): Promise<void> => { throw new Error('down'); });
    expect(await run(['--flush'], { telegram })).toBe(0);
    expect(out.at(-1)).toMatch(/1 pending/);
    telegram.mockImplementation(async () => {});
    await run(['--flush'], { telegram });
    expect(telegram).toHaveBeenCalledTimes(2);
    expect(out.at(-1)).toMatch(/1 acked, 0 skipped, 0 pending/);
  });

  it('counts malformed ledger rows and tolerates a missing inbox', async () => {
    writeInbox(A);
    writeLedger('{not json', JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    expect(await run(['--json'])).toBe(0);
    expect(JSON.parse(out[0]!).malformedLedgerRows).toBe(1);
    expect(JSON.parse(out[0]!).totals.acked).toBe(1);

    rmSync(join(runs, 'leader'), { recursive: true });
    rmSync(ledgerPath());
    out.length = 0;
    expect(await run([])).toBe(0);
    expect(out).toEqual(['Totals: 0 acked, 0 skipped, 0 pending, 0 no-channel']);
  });

  it('honors --limit, reports matched/omitted and exits 2 on bad arguments', async () => {
    writeInbox(LEGACY, A, B);
    await run(['--limit', '1', '--json']);
    const json = JSON.parse(out[0]!);
    expect(json.entries.map((e: { entryId: string }) => e.entryId)).toEqual(['fake-b']);
    expect(json.matched).toBe(3);
    expect(json.omitted).toBe(2);
    expect(json.tailTruncated).toBe(false);
    out.length = 0;
    await run(['--limit', '1']);
    expect(out.at(-1)).toBe('Totals: 0 acked, 0 skipped, 1 pending, 0 no-channel; 2 older entries beyond --limit');
    for (const bad of [['--limit', '0'], ['--limit', '201'], ['--limit'], ['--bogus'], ['--json', '--json']]) {
      err.length = 0;
      expect(await run(bad)).toBe(2);
      expect(err).toHaveLength(1);
    }
    expect(readFileSync(join(runs, 'leader', 'MASON-INBOX.md'), 'utf8')).toContain('fake-a');
  });

  it('filters rows to one --state with honest matched/omitted coverage', async () => {
    writeInbox(LEGACY, A, B);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    // LEGACY is no-channel, A is acked, B is pending.
    await run(['--state', 'pending', '--json']);
    const pending = JSON.parse(out[0]!);
    expect(pending.entries.map((e: { entryId: string }) => e.entryId)).toEqual(['fake-b']);
    expect(pending.entries[0].state).toBe('pending');
    expect(pending.matched).toBe(1);
    expect(pending.omitted).toBe(0);
    expect(pending.totals).toEqual({ acked: 0, skipped: 0, pending: 1, noChannel: 0 });
    out.length = 0;
    await run(['--state', 'no-channel', '--json']);
    const noChannel = JSON.parse(out[0]!);
    expect(noChannel.entries).toHaveLength(1);
    expect(noChannel.entries[0].state).toBe('no-channel');
    expect(noChannel.matched).toBe(1);
    out.length = 0;
    await run(['--state', 'skipped', '--json']);
    const skipped = JSON.parse(out[0]!);
    expect(skipped.entries).toEqual([]);
    expect(skipped.matched).toBe(0);
    expect(skipped.omitted).toBe(0);
    expect(skipped.totals).toEqual({ acked: 0, skipped: 0, pending: 0, noChannel: 0 });
  });

  it('keeps the newest --limit rows of the --state and counts the filtered total', async () => {
    const C = '2026-11-02T00:29:30-0500 [src:telegram id:fake-c] third pending';
    const D = '2026-11-02T00:30:30-0500 [src:telegram id:fake-d] fourth pending';
    writeInbox(A, B, C, D);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    // A is acked; B, C and D are pending — the state filter resolves every
    // tail row before the limit slice, so the page is the newest two pending.
    await run(['--state', 'pending', '--limit', '2', '--json']);
    const json = JSON.parse(out[0]!);
    expect(json.entries.map((e: { entryId: string }) => e.entryId)).toEqual(['fake-c', 'fake-d']);
    expect(json.matched).toBe(3);
    expect(json.omitted).toBe(1);
    expect(json.totals).toEqual({ acked: 0, skipped: 0, pending: 2, noChannel: 0 });
    out.length = 0;
    await run(['--state', 'pending', '--limit', '2']);
    expect(out.at(-1)).toBe('Totals: 0 acked, 0 skipped, 2 pending, 0 no-channel; 1 older entry beyond --limit');
  });

  it('flush still acks the unfiltered pending window under --state', async () => {
    writeInbox(LEGACY, A, B);
    writeLedger(JSON.stringify({ entryId: 'fake-a', status: 'acked' }));
    const telegram = vi.fn(async (_ack: InboxAck) => {});
    const desktop = vi.fn(async (_ack: InboxAck) => {});
    // --state acked would show only already-acked rows; the ack pass must
    // still send B's pending ack through the unfiltered window.
    await run(['--flush', '--state', 'acked', '--json'], { telegram, desktop });
    expect(telegram).toHaveBeenCalledTimes(1);
    expect(telegram.mock.calls[0]![0].entryId).toBe('fake-b');
    expect(desktop).not.toHaveBeenCalled();
    const json = JSON.parse(out[0]!);
    expect(json.entries.map((e: { entryId: string }) => e.entryId).sort()).toEqual(['fake-a', 'fake-b']);
    expect(json.matched).toBe(2);
    expect(json.totals).toEqual({ acked: 2, skipped: 0, pending: 0, noChannel: 0 });
  });

  it('exits 2 on an unknown or missing --state', async () => {
    writeInbox(A);
    for (const bad of [['--state'], ['--state', 'bogus'], ['--state', 'Pending'], ['--state', '--json'],
      ['--state', 'pending', '--state', 'acked']]) {
      err.length = 0; out.length = 0;
      expect(await run(bad)).toBe(2);
      expect(err).toHaveLength(1);
    }
  });

  it('reports tailTruncated and matched only for entries inside the 256 KiB tail window', async () => {
    // One entry line longer than the whole tail window: its heading sits
    // beyond the bound, so the read can only ever see the two entries after it.
    const huge = `2026-11-01T00:00:00.000Z [src:telegram id:old-huge] ${'x'.repeat(300 * 1024)}`;
    writeInbox(huge, A, B);
    await run(['--json']);
    const json = JSON.parse(out[0]!);
    expect(json.tailTruncated).toBe(true);
    expect(json.matched).toBe(2);
    expect(json.omitted).toBe(0);
    expect(json.entries.map((e: { entryId: string }) => e.entryId)).toEqual(['fake-a', 'fake-b']);
    out.length = 0;
    await run([]);
    expect(out.at(-1)).toBe('Totals: 0 acked, 0 skipped, 2 pending, 0 no-channel; inbox tail truncated — older entries may be unscanned');
  });

  it('degrades replies and flags repliesWindowed when a reply journal exceeds its tail bound', async () => {
    // The answering reply sits above the 256 KiB window: the entry stays
    // pending as an honest upper bound and the read says the journal was
    // cut instead of passing the slice off as complete coverage.
    writeInbox(A);
    mkdirSync(join(runs, 'leader'), { recursive: true });
    writeFileSync(join(runs, 'leader', 'PLAN-LOG.md'),
      '## 2026-11-03 ~09:00 ET\n**Reply for Mason** (for OUTBOXFALLBACK to copy): "Already answered."\n' +
      '- plan note\n'.repeat(25000), 'utf8');
    await run(['--json']);
    const json = JSON.parse(out[0]!);
    expect(json.replies).toBe('degraded');
    expect(json.repliesWindowed).toBe(true);
    expect(json.entries[0]!.state).toBe('pending');
    out.length = 0;
    await run([]);
    expect(out.at(-1)).toContain('1 pending');
    expect(out.at(-1)).toContain('reply journals tail-truncated — older replies may be unscanned');
    out.length = 0;
    await run(['--frame', 'claude']);
    expect(out[0]).toContain('replies=degraded');
  });
});
