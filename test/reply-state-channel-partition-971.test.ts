import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readReplyState } from '../src/core/comms/reply-state.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';

let root: string;
let now: number;
const ref = 'fake-shared-thread';
const post = (id: string, channel?: 'slack' | 'imessage' | 'bus', overrides: Partial<BusEnvelope> = {}) => {
  const envelope: BusEnvelope = {
    id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 10_000_000, body: { kind: 'work' },
    ...(channel ? { channel, channel_ref: ref,
      sender: { agent_id: 'fake-peer', vendor: 'fake-vendor', human: false, team: true }, external: false } : {}),
    ...overrides,
  };
  expect(appendBusInbox(envelope, { root, now: () => now }).status).toBe('posted');
  now += 1_000;
};
const read = (id: string) => readReplyState(id, { root, now });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'reply-channel-'));
  chmodSync(root, 0o700);
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('reply-state channel partition', { timeout: 60_000 }, () => {
  it.each([['imessage', 'slack'], ['slack', 'imessage']] as const)(
    'keeps a later %s / %s request independent', (first, second) => {
      post('fake-first', first);
      expect(mutateBusWorkClaim({ action: 'acquire', id: 'fake-first', owner: 'fake-owner', leaseMs: 600_000, root }).status).toBe('acquired');
      post('fake-second', second);
      expect(read('fake-first')).toMatchObject({ id: 'fake-first', state: 'RUNNING', owner: 'fake-owner' });
      expect(read('fake-second')).toMatchObject({ id: 'fake-second', duplicateOf: null, state: 'RECEIVED', owner: null, claim: null,
        evidence: { running: null, blocked: null, verified: null } });
    },
  );

  it('still resolves a same-channel repeat to its first request', () => {
    post('fake-first', 'slack');
    post('fake-other', 'imessage');
    post('fake-repeat', 'slack');
    expect(read('fake-repeat')).toMatchObject({ id: 'fake-first', duplicateOf: 'fake-first' });
  });

  it('keeps legacy bus messages without a reference independent of explicit bus threads', () => {
    post('fake-legacy');
    post('fake-bus', 'bus');
    post('fake-bus-repeat', 'bus');
    expect(read('fake-legacy')).toMatchObject({ id: 'fake-legacy', duplicateOf: null });
    expect(read('fake-bus-repeat')).toMatchObject({ id: 'fake-bus', duplicateOf: 'fake-bus' });
  });

  it('resolves a repeat posted under sibling labels of the same identities', () => {
    expect(registerAgentIdentity({ handle: 'fake-peer' }, { root }).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'fake-lane' }, { root }).status).toBe('created');
    post('fake-first', 'slack');
    // Same channel thread and the same two identities, named through the
    // `agent:` address form — one work item, so the repeat resolves to the
    // first request's id exactly as a literal-label repeat does.
    post('fake-repeat', 'slack', { from: 'agent:fake-peer', to: 'agent:fake-lane' });
    expect(read('fake-repeat')).toMatchObject({ id: 'fake-first', duplicateOf: 'fake-first' });
    // A repeat from a different registered identity stays its own item.
    expect(registerAgentIdentity({ handle: 'fake-other' }, { root }).status).toBe('created');
    post('fake-stranger', 'slack', { from: 'fake-other', to: 'agent:fake-lane' });
    expect(read('fake-stranger')).toMatchObject({ id: 'fake-stranger', duplicateOf: null });
  });
});
