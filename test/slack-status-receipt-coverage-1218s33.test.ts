import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSlackStatusReceipt } from '../src/core/comms/slack-status-receipt.js';
import { type BusEnvelope, appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';

const NOW = Date.parse('2026-12-18T11:48:00Z');
const SENTINEL = 'HARMLESS-DAMAGED-ROW-SENTINEL-1218S33';

let root: string;
const inboxFile = () => join(root, 'bus-inbox', 'messages.json');
const post = (id: string, body: BusEnvelope['body'] = { kind: 'work' }) =>
  appendBusInbox({ id, from: 'fake-requester', to: 'leader', priority: 'P2', ttl: 600_000, body }, { root, now: () => NOW });
const claim = (id: string) => mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-owner', leaseMs: 60_000, root });
const read = (id: string) => readSlackStatusReceipt(id, { root, now: NOW });
const damageRow = (index: number) => {
  const snapshot = JSON.parse(readFileSync(inboxFile(), 'utf8')) as { rows: Array<{ envelope: unknown }> };
  snapshot.rows[index]!.envelope = { id: 'damaged-row', body: { text: SENTINEL } };
  writeFileSync(inboxFile(), JSON.stringify(snapshot), { mode: 0o600 });
};
const breakInbox = () => writeFileSync(inboxFile(), 'invalid', { mode: 0o600 });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'slack-status-receipt-coverage-'));
  chmodSync(root, 0o700);
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('Slack status receipt coverage text', () => {
  it('surfaces partial inbox coverage for an exact retained receipt without changing its state', () => {
    expect(post('exact-request').status).toBe('posted');
    expect(post('unrelated-row', { kind: 'note', text: 'opaque traffic' }).status).toBe('posted');
    expect(claim('exact-request').status).toBe('acquired');
    damageRow(1);

    const receipt = read('exact-request');
    expect(receipt).toMatchObject({
      state: 'RUNNING',
      receiptId: 'exact-request',
      owner: 'fake-owner',
      inboxSkipped: 1,
    });
    expect(receipt.claimReceipt).toBe(`bus-claim:exact-request:1:${NOW}`);
    expect(receipt.text).toContain('owner fake-owner; claim bus-claim:exact-request:1:');
    expect(receipt.text).toContain('inbox coverage partial: skipped 1 damaged retained row; retained inbox coverage is partial');
    expect(receipt.text).not.toContain(SENTINEL);
  });

  it('does not warn when the settled inbox scan skipped zero rows', () => {
    expect(post('clean-request').status).toBe('posted');
    expect(claim('clean-request').status).toBe('acquired');

    const receipt = read('clean-request');
    expect(receipt).toMatchObject({ state: 'RUNNING', receiptId: 'clean-request', inboxSkipped: 0 });
    expect(receipt.text).not.toContain('inbox coverage partial');
    expect(receipt.text).not.toContain('coverage unknown');
    expect(receipt.text).not.toContain('skipped 0');
    expect(receipt.text).not.toContain(SENTINEL);
  });

  it('reports inbox coverage as unknown when the durable inbox store is unreadable', () => {
    expect(post('unreadable-request').status).toBe('posted');
    breakInbox();

    const receipt = read('unreadable-request');
    expect(receipt).toMatchObject({ state: 'BLOCKED', receiptId: null, evidenceAsOf: 'unknown' });
    expect(receipt.inboxSkipped).toBeUndefined();
    expect(receipt.text).toContain('receipt unavailable');
    expect(receipt.text).toContain('missing dependency: bus-inbox/messages.json (unavailable)');
    expect(receipt.text).toContain('inbox coverage unknown: durable inbox scan unavailable at read time');
    expect(receipt.text).not.toContain('skipped 0');
    expect(receipt.text).not.toContain(SENTINEL);
  });

  it('keeps a missing exact id unavailable under partial coverage and never borrows a sibling receipt', () => {
    expect(post('sibling-request').status).toBe('posted');
    expect(post('damaged-unrelated', { kind: 'note', text: 'opaque traffic' }).status).toBe('posted');
    damageRow(1);

    const receipt = read('missing-request');
    expect(receipt).toMatchObject({ state: 'BLOCKED', receiptId: null, inboxSkipped: 1 });
    expect(receipt.text).toContain('receipt unavailable');
    expect(receipt.text).toContain('missing dependency: bus-inbox/messages.json (missing)');
    expect(receipt.text).toContain('inbox coverage partial: skipped 1 damaged retained row; retained inbox coverage is partial');
    expect(receipt.text).not.toContain('sibling-request');
    expect(receipt.text).not.toContain(SENTINEL);
  });
});
