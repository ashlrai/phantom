import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildPeerInboxAdmission, PEER_INBOX_LIVE_MS,
  peerInboxAdmittedCallsigns, peerInboxLiveCallsigns,
  type PeerInboxWorkResultReceipt,
} from '../src/core/agents/peer-inbox-admission.js';

const NOW = 1_800_000_000_000;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const envelope = (id: string, to = 'peer-b') => ({
  id, from: 'peer-a', to, priority: 'P2' as const, ttl: 86_400_000,
  body: { kind: 'peer.message', text: 'hello' },
});

const receiptId = `pw-${'a'.repeat(32)}`;
const resultBody = { kind: 'work.result', jobId: 'job-1', claimKey: 'claim-1',
  queueId: 'queue-1', receiptId, outcome: 'complete' };
const workResult = {
  id: `${receiptId}-complete`, from: 'peer-a', to: 'peer-b', priority: 'P2' as const,
  ttl: 86_400_000, body: resultBody,
};
interface TestReceipt extends PeerInboxWorkResultReceipt {
  receiptId: string; jobId: string; claimKey: string; queueId: string; kind: string;
}
const dispatchReceipt: TestReceipt = { receiptId, peer: 'peer-b', consumer: 'peer-a',
  outcome: 'complete', sent: 'complete', jobId: 'job-1', claimKey: 'claim-1',
  queueId: 'queue-1', kind: 'work.result' };
const resultBodyJson = (receipt: TestReceipt) => JSON.stringify({
  kind: receipt.kind, jobId: receipt.jobId, claimKey: receipt.claimKey,
  queueId: receipt.queueId, receiptId: receipt.receiptId, outcome: receipt.outcome,
});

describe('peerInboxLiveCallsigns', () => {
  it('keeps only bindings whose expiry is still ahead of the read clock', () => {
    expect(peerInboxLiveCallsigns([
      { callsign: 'peer-a', expiresAt: NOW + 1 },
      { callsign: 'peer-b', expiresAt: NOW },
      { callsign: 'peer-c', expiresAt: NOW - 1 },
    ], NOW)).toEqual(new Set(['peer-a']));
  });
});

describe('buildPeerInboxAdmission', () => {
  it('groups only live-target rows inside the 24h window by envelope id', () => {
    const row = { id: 'env-1', target: 'peer-b', at: NOW - 1_000, digest: 'd' };
    const admission = buildPeerInboxAdmission({
      callsigns: ['peer-b'], nowMs: NOW,
      ledgerRows: [
        row,
        { ...row, id: 'env-dead', target: 'peer-x' },
        { ...row, id: 'env-old', at: NOW - PEER_INBOX_LIVE_MS },
        { ...row, id: 'env-future', at: NOW + 1 },
      ],
      dispatched: new Map(),
    });
    expect([...admission.ledgerByEnvelopeId.keys()]).toEqual(['env-1']);
    expect(admission.callsigns).toEqual(new Set(['peer-b']));
  });
});

describe('peerInboxAdmittedCallsigns', () => {
  const admitted = (original: Parameters<typeof peerInboxAdmittedCallsigns>[0],
    receivedAt: number, ledgerRows: Parameters<typeof buildPeerInboxAdmission>[0]['ledgerRows'],
    dispatched = new Map<string, TestReceipt>()) => {
    const admission = buildPeerInboxAdmission({ callsigns: ['peer-a', 'peer-b'],
      ledgerRows, dispatched, nowMs: NOW });
    return peerInboxAdmittedCallsigns(original, receivedAt, admission, resultBodyJson);
  };

  it('admits on a ledger row only when id, target window, instant and digest all match', () => {
    const original = envelope('env-1');
    const row = { id: 'env-1', target: 'peer-b', at: NOW - 500, digest: sha(original) };
    expect(admitted(original, row.at, [row])).toEqual(['peer-b']);
    expect(admitted(original, row.at + 1, [row])).toEqual([]);
    expect(admitted(original, row.at, [{ ...row, digest: 'f'.repeat(64) }])).toEqual([]);
    expect(admitted(original, row.at, [{ ...row, target: 'peer-c' }])).toEqual([]);
  });

  it('admits every live callsign a shared envelope proves, sorted', () => {
    const original = envelope('env-1');
    const rows = ['peer-b', 'peer-a'].map(target =>
      ({ id: 'env-1', target, at: NOW - 500, digest: sha(original) }));
    expect(admitted(original, NOW - 500, rows)).toEqual(['peer-a', 'peer-b']);
  });

  it('admits a work.result reply only on the journal proof for the addressed callsign', () => {
    const dispatched = new Map([[receiptId, dispatchReceipt]]);
    expect(admitted(workResult, NOW, [], dispatched)).toEqual(['peer-b']);
    // A sent outcome that is not the wire outcome, a foreign consumer or a
    // mismatched body never proves publication.
    expect(admitted(workResult, NOW, [],
      new Map([[receiptId, { ...dispatchReceipt, sent: 'reserved' }]]))).toEqual([]);
    expect(admitted(workResult, NOW, [],
      new Map([[receiptId, { ...dispatchReceipt, consumer: 'peer-c' }]]))).toEqual([]);
    expect(admitted(workResult, NOW, [],
      new Map([[receiptId, { ...dispatchReceipt, peer: 'peer-c' }]]))).toEqual([]);
    expect(admitted({ ...workResult, body: { ...resultBody, outcome: 'failed' } }, NOW, [],
      dispatched)).toEqual([]);
    // The addressed callsign must be enrolled for the journal proof to apply.
    const admission = buildPeerInboxAdmission({ callsigns: ['peer-a'], ledgerRows: [],
      dispatched, nowMs: NOW });
    expect(peerInboxAdmittedCallsigns(workResult, NOW, admission, resultBodyJson)).toEqual([]);
  });

  it('does not treat a non-work.result id as a dispatch reply', () => {
    const original = { ...workResult, id: 'peer-not-a-result' };
    const admission = buildPeerInboxAdmission({ callsigns: ['peer-a', 'peer-b'],
      ledgerRows: [], dispatched: new Map([[receiptId, dispatchReceipt]]), nowMs: NOW });
    expect(peerInboxAdmittedCallsigns(original, NOW, admission, resultBodyJson)).toEqual([]);
  });
});
