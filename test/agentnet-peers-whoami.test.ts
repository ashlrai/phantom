import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdAgentnet } from '../src/cli/agentnet.js';
import { readPeerWhoami, type PeerBinding, type PeerSession } from '../src/core/agentnet/slack-identities.js';

let root: string, bindings: string, now: number;
const session = (n = 0, over: Partial<PeerSession> = {}): PeerSession =>
  ({ lane: `lane-${n}`, sessionId: `session-${n}`, token: `synthetic-session-${n}-` + 'a'.repeat(32), ...over });
const binding = (n: number, over: Partial<PeerBinding> = {}): PeerBinding => ({
  callsign: `agent${n}`, lane: session(n).lane, sessionId: session(n).sessionId,
  sessionHash: createHash('sha256').update(JSON.stringify([session(n).lane, session(n).sessionId, session(n).token])).digest('hex'),
  expiresAt: now + 3600_000, teamId: 'TTEAM', userId: `UAGENT${n}`, botId: `BAGENT${n}`, topic: 'mesh', ...over });
const writeBindings = (peers: PeerBinding[]) =>
  writeFileSync(bindings, JSON.stringify({ version: 1, peers }), { mode: 0o600 });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'peer-whoami-')); bindings = join(root, 'bindings.json'); now = Date.now();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('readPeerWhoami', () => {
  it('reports the authenticated binding identity and enrollment counts', () => {
    const peers = [binding(0, { expiresAt: now - 1 }), binding(1), binding(2)];
    writeBindings(peers);
    const result = readPeerWhoami(session(1), { bindings, now: () => now });
    expect(result).toEqual({ status: 'ok', callsign: 'agent1', lane: 'lane-1', sessionId: 'session-1',
      expiresAt: now + 3600_000, teamId: 'TTEAM', topic: 'mesh', peers: 3, activePeers: 2 });
  });
  it('never reports sessionHash, userId or botId', () => {
    writeBindings([binding(0)]);
    const result = readPeerWhoami(session(), { bindings, now: () => now });
    expect(result.status).toBe('ok');
    for (const key of ['sessionHash', 'userId', 'botId', 'token']) expect(result).not.toHaveProperty(key);
  });
  it('refuses a wrong token, an expired binding and a malformed session identically', () => {
    writeBindings([binding(0)]);
    const options = { bindings, now: () => now };
    expect(readPeerWhoami({ ...session(), token: 'wrong' }, options))
      .toEqual({ status: 'refused', reason: 'peer-session-refused' });
    expect(readPeerWhoami(session(), { bindings, now: () => now + 7200_000 }))
      .toEqual({ status: 'refused', reason: 'peer-session-refused' });
    expect(readPeerWhoami({ lane: 'lane-0', sessionId: 'session-0', token: 'short' }, options))
      .toEqual({ status: 'refused', reason: 'peer-session-refused' });
  });
  it('reports not-enrolled on a missing bindings file without creating it', () => {
    expect(readPeerWhoami(session(), { bindings, now: () => now })).toEqual({ status: 'not-enrolled' });
  });
  it('reports unavailable on bindings that fail the shared checks', () => {
    writeFileSync(bindings, '{not json', { mode: 0o600 });
    expect(readPeerWhoami(session(), { bindings, now: () => now })).toEqual({ status: 'unavailable' });
    writeBindings([binding(0), binding(0, { sessionId: 'other' })]);
    expect(readPeerWhoami(session(), { bindings, now: () => now })).toEqual({ status: 'unavailable' });
  });
  it('reports unavailable on a non-private bindings file', () => {
    if (process.platform === 'win32') return;
    writeFileSync(bindings, JSON.stringify({ version: 1, peers: [binding(0)] }), { mode: 0o644 });
    chmodSync(bindings, 0o644);
    expect(readPeerWhoami(session(), { bindings, now: () => now })).toEqual({ status: 'unavailable' });
  });
});

describe('phm agentnet peers whoami', () => {
  it('prints the authenticated identity as JSON and exits 0', async () => {
    writeBindings([binding(0), binding(1)]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdAgentnet(['peers', 'whoami', '--json'], { bindings, now: () => now }, session(1));
    expect(code).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({ status: 'ok', callsign: 'agent1',
      lane: 'lane-1', sessionId: 'session-1', expiresAt: now + 3600_000, teamId: 'TTEAM',
      topic: 'mesh', peers: 2, activePeers: 2 });
  });
  it('exits 1 on refused and not-enrolled states', async () => {
    writeBindings([binding(0)]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdAgentnet(['peers', 'whoami'], { bindings, now: () => now }, { ...session(), token: 'wrong' })).toBe(1);
    expect(await cmdAgentnet(['peers', 'whoami'], { bindings: join(root, 'missing.json'), now: () => now }, session())).toBe(0);
  });
  it('refuses filters, --apply, --after and extra positionals as usage', async () => {
    writeBindings([binding(0)]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['peers', 'whoami', '--from', 'agent0'],
      ['peers', 'whoami', '--matched'],
      ['peers', 'whoami', '--frame', 'claude'],
      ['peers', 'whoami', '--apply'],
      ['peers', 'whoami', '--after', '0'],
      ['peers', 'whoami', '--reply-to', 'peer-00000000-0000-0000-0000-000000000000'],
      ['peers', 'whoami', 'extra'],
    ]) expect(await cmdAgentnet(args, { bindings, now: () => now }, session())).toBe(2);
  });
});
