import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readAgentBusPeerInbox } from '../src/core/agents/bus-peer-inbox-mcp.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { cmdFleetPeerInbox } from '../src/cli/fleet-peer-inbox.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const LIVE_MS = 86_400_000;
const PEER_AT = NOW - 60_000;

let home: string;
let root: string;
let agentnetDir: string;
let now = NOW;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-peer-inbox-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  // --root retargets the registry and the whole peer plane; the bindings
  // file stays host-enrolled under the stubbed HOME's .ashlr/agentnet.
  root = join(home, 'fleet');
  agentnetDir = join(home, '.ashlr', 'agentnet');
  now = NOW;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
const lastText = (log: ReturnType<typeof output>) =>
  log.mock.calls.map(call => String(call[0])).join('\n');

const peerId = (n: number) => `peer-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

function register(...handles: string[]): void {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
  }
}

function writeBindings(peers: Array<Record<string, unknown>>): void {
  mkdirSync(agentnetDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(agentnetDir, 'bindings.json'), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
}

const liveBinding = (over: Record<string, unknown> = {}) => ({
  callsign: 'agent1', lane: 'atlas', sessionId: 'session-1',
  sessionHash: 'a'.repeat(64), expiresAt: PEER_AT + LIVE_MS,
  teamId: 'TTEAM', userId: 'UAGENT1', botId: 'BAGENT1', topic: 'mesh', ...over });

/** The same two writes `sendPeerMessage` commits — the coordination
 * ledger admission row, then the bus-inbox envelope — both stamped at
 * `at`. `admit: false` posts the envelope with no ledger proof. */
function postPeerMail(input: {
  id: string; from?: string; to?: string; text?: string; at?: number;
  admit?: boolean; body?: BusEnvelope['body']; priority?: BusEnvelope['priority'];
}): void {
  const at = input.at ?? PEER_AT;
  const from = input.from ?? 'agent0', to = input.to ?? 'agent1';
  const envelope: BusEnvelope = { id: input.id, from, to,
    priority: input.priority ?? 'P2', ttl: LIVE_MS,
    body: input.body ?? { kind: 'peer.message', peer: { fromAgent: from, toAgent: to,
      kind: 'task', text: input.text ?? 'peer mail', refs: [], threadId: input.id,
      origin: input.id, hopCount: 1 } } };
  if (input.admit !== false) {
    const digest = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
    const directory = join(root, 'agentnet');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'coordination.json');
    const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown[] : [];
    rows.push({ id: input.id, fromAgent: from, target: to, origin: input.id, hopCount: 1,
      threadId: input.id, at, digest });
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
  }
  expect(appendBusInbox(envelope, { root, now: () => at }).status).toBe('posted');
}

function seedPeerMail(): void {
  register('atlas');
  writeBindings([liveBinding()]);
  postPeerMail({ id: peerId(1), text: 'please review the parser', at: PEER_AT - 1_000 });
  // On the bus and addressed to agent1 but carrying no admission proof.
  postPeerMail({ id: peerId(2), text: 'unproven mail', admit: false });
  // Admitted for a callsign this agent does not denote: never listed.
  postPeerMail({ id: peerId(3), to: 'agent2', text: 'for another peer' });
}

describe('fleet peer-inbox', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('peer-inbox')).toEqual({ module: './fleet-peer-inbox.js', exportName: 'cmdFleetPeerInbox' });
  });

  it('prints usage on --help and -h without touching a store', async () => {
    const log = output();
    expect(await cmdFleetPeerInbox(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet peer-inbox');
    log.mockClear();
    expect(await cmdFleetPeerInbox(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet peer-inbox');
  });

  it('serves the admitted peer-mail page with callsigns, admittedFor and store coverage', async () => {
    seedPeerMail();
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ status: 'ok', agent: 'atlas',
      callsigns: ['agent1'], coordination: 'available',
      workResults: 'missing', bus: 'available', skipped: 0 });
    const messages = page['messages'] as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    const row = messages[0]!;
    expect(row['admittedFor']).toEqual(['agent1']);
    expect((row['envelope'] as Record<string, unknown>)['id']).toBe(peerId(1));
    expect(typeof page['nextCursor']).toBe('number');
    expect('matched' in page).toBe(false);
    // The human page leads with the same header and row fields.
    log.mockClear();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas'])).toBe(0);
    const text = lastText(log);
    expect(text).toContain('peer-inbox agent=atlas callsigns=agent1');
    expect(text).toContain('coordination=available workResults=missing bus=available skipped=0');
    expect(text).toContain(`from agent0 to agent1 admitted=agent1`);
    expect(text).toContain(peerId(1));
    expect(text).toContain('nextCursor ');
  });

  it('falls back to PHM_AGENT_ID when the agent operand is omitted', async () => {
    seedPeerMail();
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'ok', agent: 'atlas', callsigns: ['agent1'] });
  });

  it('applies the peers read filter grammar and reports matched/omitted honestly', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    for (const n of [30, 31, 32]) {
      postPeerMail({ id: peerId(n), text: `page post ${n}`, at: PEER_AT - (40 - n) });
    }
    postPeerMail({ id: peerId(40), from: 'agent7', text: 'second pair', at: PEER_AT - 500,
      body: { kind: 'peer.message', peer: { fromAgent: 'agent7', toAgent: 'agent1',
        kind: 'review', text: 'second pair', refs: [], threadId: 'conv-b',
        origin: 'conv-b', hopCount: 1, replyTo: peerId(30) } } });
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--matched', '--limit', '2', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ status: 'ok', matched: 4, omitted: 2 });
    const messages = page['messages'] as Array<{ cursor: number }>;
    expect(messages).toHaveLength(2);
    expect(page['nextCursor']).toBe(Math.max(...messages.map(row => row.cursor)));
    // Resuming at nextCursor reaches the unshown matches.
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--after', String(page['nextCursor']), '--json'])).toBe(0);
    const rest = lastJson(log);
    expect((rest['messages'] as Array<{ envelope: { id: string } }>)
      .map(row => row.envelope.id)).toEqual([peerId(32), peerId(40)]);
    // Filter flags narrow the admitted page through the shared grammar.
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--from', 'agent7', '--json'])).toBe(0);
    expect((lastJson(log)['messages'] as unknown[])).toHaveLength(1);
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--peer-kind', 'review', '--json'])).toBe(0);
    expect((lastJson(log)['messages'] as Array<{ envelope: { id: string } }>)
      .map(row => row.envelope.id)).toEqual([peerId(40)]);
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--reply-to', peerId(30), '--json'])).toBe(0);
    expect((lastJson(log)['messages'] as Array<{ envelope: { id: string } }>)
      .map(row => row.envelope.id)).toEqual([peerId(40)]);
    // The human matched line reports the proven total, never an invented 0.
    log.mockClear();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--matched', '--limit', '2'])).toBe(0);
    expect(lastText(log)).toContain('matched 4 shown 2 omitted 2');
  });

  it('frames the admitted envelopes as one bounded untrusted block', async () => {
    seedPeerMail();
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--frame', 'claude'])).toBe(0);
    const framed = lastText(log);
    expect(framed).toContain('BEGIN UNTRUSTED AGENTNET PEER MAIL');
    expect(framed).toContain(peerId(1));
    expect(framed).toContain('END UNTRUSTED AGENTNET PEER MAIL');
    log.mockClear();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire['status']).toBe('ok');
    expect(String(wire['framed'])).toContain('BEGIN UNTRUSTED AGENTNET PEER MAIL');
  });

  it('keeps each store failure honest — never an invented empty page', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A missing agent ref and a missing PHM_AGENT_ID are usage errors.
    expect(await cmdFleetPeerInbox(['--root', root])).toBe(2);
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', 'nova'])).toBe(2);
    // An unreadable bindings file proves nothing about enrollment.
    mkdirSync(agentnetDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir, 'bindings.json'), '{not json', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas'])).toBe(1);
    expect(lastText(log)).toBe('unavailable: peer-bindings-unavailable');
    log.mockClear();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable', reason: 'peer-bindings-unavailable' });
    // A cursor past the store's high-water mark is invalid — exit 2.
    rmSync(join(agentnetDir, 'bindings.json'), { force: true });
    seedPeerMail();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--after', '999999999'])).toBe(2);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('answers the same page the MCP read serves over one fixture', async () => {
    seedPeerMail();
    postPeerMail({ id: peerId(50), text: 'paged', at: PEER_AT - 2_000 });
    const log = output();
    expect(await cmdFleetPeerInbox(['--root', root, 'atlas', '--matched', '--limit', '1', '--json'])).toBe(0);
    const wire = lastJson(log);
    const direct = await readAgentBusPeerInbox(
      { agent: 'atlas', after: 0, limit: 1, matched: true, filters: {} },
      { root, now: () => now });
    expect(direct.status).toBe('ok');
    if (direct.status !== 'ok') throw new Error('unreachable');
    expect(wire['status']).toBe('ok');
    expect(wire['agent']).toBe(direct.agent);
    expect(wire['callsigns']).toEqual(direct.callsigns);
    expect(wire['messages']).toEqual(direct.messages);
    expect(wire['nextCursor']).toBe(direct.nextCursor);
    expect(wire['matched']).toBe(direct.matched);
    expect(wire['omitted']).toBe(direct.omitted);
    expect(wire['coordination']).toBe(direct.coordination);
    expect(wire['workResults']).toBe(direct.workResults);
    expect(wire['bus']).toBe(direct.bus);
    expect(wire['skipped']).toBe(direct.skipped);
  });

  it('refuses malformed flags as usage errors before any store read', async () => {
    seedPeerMail();
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--with', 'agent0'], // `with` requires `--to` — the shared pairwise refusal
      ['--to', 'agent1', '--with', 'has space'],
      ['--priority', 'P9'], ['--priority', 'p0'], ['--peer-kind', 'bogus'],
      ['--result', 'bogus'], ['--kind', 'has space'], ['--body-kind', ''],
      ['--kind', 'note', '--body-kind', 'peer.message'],
      ['--limit', '0'], ['--limit', '101'], ['--limit', 'abc'], ['--after', '-1'],
      ['--since', 'not-a-time'], ['--contains', '   '], ['--key', 'not-a-key'],
      ['--repo', 'not-a-repo'], ['--frame', 'gemini'], ['--root', 'relative/path'],
      ['--unknown-flag'], ['--from'], ['--json', '--json'], ['--matched', '--matched'],
    ]) {
      const before = log.mock.calls.length;
      expect(await cmdFleetPeerInbox(['--root', root, 'atlas', ...args])).toBe(2);
      // A --json usage refusal answers the typed command envelope on
      // stdout; every other refusal stays stderr-only.
      if (args.includes('--json')) {
        expect(log.mock.calls.length).toBe(before + 1);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          schemaVersion: 1, command: 'peer-inbox', readOnly: true,
          error: { code: 'usage', fix: 'Run: phm fleet peer-inbox --help' } });
      } else {
        expect(log.mock.calls.length).toBe(before);
      }
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });
});
