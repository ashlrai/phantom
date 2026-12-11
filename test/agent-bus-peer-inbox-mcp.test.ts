/**
 * ashlr_agent_bus_peer_inbox: the admitted peer-mail page over the native
 * MCP surface — the session-free counterpart of `phm agentnet peers read`,
 * where `ashlr_agent_bus_inbox` answers only the local bus plane's
 * addressed mail, `ashlr_agent_bus_work`'s peers section itemizes a
 * capped digest slice and `ashlr_agent_bus_status`'s peerInbox section a
 * pending count, so an MCP-connected agent had to hold a `PHM_AGENTNET_*`
 * peer session or settle for the slice to answer "which retained peer
 * envelopes are my enrolled callsigns admitted for".
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while `readAgentBusPeerInbox` runs against the
 * hermetic ASHLR_HOME/HOME exactly as the handler resolves it: the
 * bindings file under `realHome()/.ashlr/agentnet`, and the registry,
 * coordination ledger, dispatch journal and bus store under
 * `<home>/.ashlr/fleet`, all written through the same shapes
 * `sendPeerMessage`/`consumePeerWork` commit.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed per test into a mkdtemp root;
 * identities register through `registerAgentIdentity`, peer bindings
 * through the `bindings.json` shape `readPeerBindings` validates, the
 * coordination ledger and dispatch journal through the row shapes the
 * peer verbs read, and mail posts through `appendBusInbox`. No real
 * ~/.ashlr is touched.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  readAgentBusPeerInbox, type AgentBusPeerInboxArgs,
} from '../src/core/agents/bus-peer-inbox-mcp.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_peer_inbox';
const PEER_AT = 1_800_000_000_000;
const LIVE_MS = 86_400_000;

let home: string;
let fleetRoot: string;
let agentnetDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-peer-inbox-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
  agentnetDir = join(home, '.ashlr', 'agentnet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const peerId = (n: number) => `peer-00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const queueId = (c: string) => `peer-work-${c.repeat(32)}`;
const receiptId = (c: string) => `pw-${c.repeat(32)}`;

function register(...handles: string[]): void {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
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
 * `at` so the receipt time and the ledger `at` agree exactly. `admit:
 * false` posts the envelope with no ledger proof. */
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
    const directory = join(fleetRoot, 'agentnet');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'coordination.json');
    const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown[] : [];
    rows.push({ id: input.id, fromAgent: from, target: to, origin: input.id, hopCount: 1,
      threadId: input.id, at, digest });
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
  }
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

/** One `work-dispatch.json` receipt — the shape `consumePeerWork` journals;
 * `peer` is the proposing callsign the result was published to, `consumer`
 * the callsign that posted it. */
const workResultReceipt = (over: Record<string, unknown> = {}) => ({
  kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: `queue:${queueId('a')}`,
  queueId: queueId('a'), receiptId: receiptId('b'), outcome: 'complete',
  peer: 'agent1', consumer: 'agent0', digest: 'c'.repeat(64),
  at: PEER_AT, sent: 'complete', ...over });

function writeJournal(receipts: unknown[]): void {
  const directory = join(fleetRoot, 'agentnet');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, 'work-dispatch.json'),
    JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
}

/** The `work.result` envelope the journal proof admits — `id` is
 * `<receiptId>-<outcome>`, `from` the consumer callsign, `to` the peer
 * callsign, and `body` exactly the `workDispatchResultBody` projection
 * (same key order) so the JSON.stringify proof matches. */
function postWorkResult(input: { receipt: ReturnType<typeof workResultReceipt>; at?: number }): void {
  const receipt = input.receipt;
  const at = input.at ?? PEER_AT;
  const body = { kind: 'work.result', jobId: receipt.jobId, claimKey: receipt.claimKey,
    queueId: receipt.queueId, receiptId: receipt.receiptId, outcome: receipt.outcome };
  const envelope: BusEnvelope = { id: `${receipt.receiptId}-${receipt.outcome}`,
    from: receipt.consumer as string, to: receipt.peer as string,
    priority: 'P2', ttl: LIVE_MS, body };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

const args = (over: Partial<AgentBusPeerInboxArgs> = {}): AgentBusPeerInboxArgs =>
  ({ agent: 'atlas', after: 0, limit: 50, matched: false, filters: {}, ...over });
const read = (input: AgentBusPeerInboxArgs) =>
  readAgentBusPeerInbox(input, { now: () => PEER_AT });

describe('ashlr_agent_bus_peer_inbox registration', () => {
  it('is a read-class native tool requiring agent with the shared grammar', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['agent'], additionalProperties: false,
      properties: {
        agent: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        to: { type: 'string' }, with: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        contains: { type: 'string', minLength: 1, maxLength: 512 },
        id: { type: 'string' }, kind: { type: 'string' }, bodyKind: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        peerKind: { enum: ['task', 'review', 'handoff', 'query', 'social'] },
        thread: { type: 'string' }, replyTo: { type: 'string' }, job: { type: 'string' },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_peer_inbox argument gates', () => {
  it('refuses a missing or malformed agent ref before any store read', async () => {
    for (const value of [undefined, null, 5, true, '', 'has space', 'x'.repeat(129)]) {
      const result = await callNativeTool(NAME, value === undefined ? {} : { agent: value });
      expect(result.isError, JSON.stringify(value)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks, sessions and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'busRoot',
      'session', 'sessionId', 'sessionToken', 'extra']) {
      const result = await callNativeTool(NAME, { agent: 'atlas', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed page bounds and filter values before any store read', async () => {
    for (const extra of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { from: 5 }, { from: '' }, { from: 'has space' }, { excludeFrom: null },
      { to: 'has space' }, { to: '' }, { with: 'has space' }, { with: '' },
      { with: 'agent0' }, // `with` requires `to` — the shared pairwise refusal
      { kind: 'has space' }, { kind: '' }, { bodyKind: 'has space' }, { bodyKind: 5 },
      { kind: 'note', bodyKind: 'peer.message' }, // the two spellings must agree
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 },
      { peerKind: 'bogus' }, { peerKind: 'TASK' }, { peerKind: '' },
      { result: 'bogus' }, { result: 'released' }, { result: '' }, { result: 5 },
      { thread: 'has space' }, { thread: '' }, { replyTo: 'has space' }, { replyTo: 5 },
      { job: 'has space' }, { job: '' }, { id: 'has space' }, { id: '' },
      { key: 'not-a-key' }, { key: 'repo:' }, { key: 'queue:' }, { key: '' }, { key: 5 }, { key: null },
      { repo: 'not-a-repo' }, { repo: 'a/b/c' }, { repo: '' }, { repo: 5 }, { repo: null },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      const result = await callNativeTool(NAME, { agent: 'atlas', ...extra });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    postPeerMail({ id: peerId(90), text: 'kill-window mail', at: Date.now() - 1_000 });
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { agent: 'atlas' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
    rmSync(join(home, '.ashlr', 'KILL'), { force: true });
  });
});

describe('ashlr_agent_bus_peer_inbox read', () => {
  it('serves the admitted peer-mail page with callsigns, admittedFor and store coverage', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    postPeerMail({ id: peerId(1), text: 'please review the parser', at: PEER_AT - 1_000 });
    // On the bus and addressed to agent1 but carrying no admission proof.
    postPeerMail({ id: peerId(2), text: 'unproven mail', admit: false });
    // Admitted for a callsign this agent does not denote: never listed.
    postPeerMail({ id: peerId(3), to: 'agent2', text: 'for another peer' });

    const page = await read(args());
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('unreachable');
    expect(page.agent).toBe('atlas');
    expect(page.callsigns).toEqual(['agent1']);
    expect(page.coordination).toBe('available');
    expect(page.workResults).toBe('missing');
    expect(page.bus).toBe('available');
    expect(page.skipped).toBe(0);
    expect(page.messages).toHaveLength(1);
    const row = page.messages[0]!;
    expect(row.cursor).toBeGreaterThan(0);
    expect(row.receivedAt).toBe(PEER_AT - 1_000);
    expect(row.admittedFor).toEqual(['agent1']);
    expect(row.envelope.id).toBe(peerId(1));
    // The emitted envelope carries the remaining TTL — never a renewed one.
    expect(row.envelope.ttl).toBe(LIVE_MS - 1_000);
    expect(typeof page.nextCursor).toBe('number');
    expect('matched' in page).toBe(false);
  });

  it('answers a verified-empty page for an agent denoting no live callsign', async () => {
    register('atlas', 'nova');
    // No bindings file at all is a verified-empty peer plane — the stores
    // are never even read, so an unreadable one cannot fail the read.
    const absent = await read(args());
    expect(absent).toMatchObject({ status: 'ok', agent: 'atlas', callsigns: [],
      messages: [], nextCursor: 0 });

    // A registered agent no live binding denotes is equally verified-empty,
    // and `matched` reports a proven 0, never an unknown.
    writeBindings([liveBinding({ expiresAt: PEER_AT })]);
    postPeerMail({ id: peerId(4), text: 'expired binding mail' });
    const empty = await read(args({ agent: 'nova', matched: true }));
    expect(empty).toMatchObject({ status: 'ok', callsigns: [], messages: [],
      nextCursor: 0, matched: 0, omitted: 0 });
    // An unregistered ref keeps exact-label matching — 'ghost' names no
    // binding lane or callsign, so the scope is still verified-empty.
    const ghost = await read(args({ agent: 'ghost' }));
    expect(ghost).toMatchObject({ status: 'ok', callsigns: [], messages: [] });
  });

  it('applies the full peers read filter set through the shared grammar', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    const peerMessage = (kind: string, text: string, threadId: string, replyTo?: string): BusEnvelope['body'] =>
      ({ kind: 'peer.message', peer: { fromAgent: 'agent0', toAgent: 'agent1', kind,
        text, refs: [], threadId, origin: threadId, hopCount: 1,
        ...(replyTo === undefined ? {} : { replyTo }) } });
    postPeerMail({ id: peerId(10), text: 'review the parser', at: PEER_AT,
      body: peerMessage('task', 'review the parser', 'conv-alpha') });
    postPeerMail({ id: peerId(11), from: 'agent7', text: 'second pair of eyes', at: PEER_AT - 100,
      body: peerMessage('review', 'second pair of eyes', 'conv-beta', peerId(10)) });
    postPeerMail({ id: peerId(12), at: PEER_AT - 200,
      body: { kind: 'note', thread: 'conv-alpha', text: 'note on alpha' } });
    postPeerMail({ id: peerId(13), at: PEER_AT - 300,
      body: { kind: 'work.post', jobId: 'RQ-PEER-9', title: 'Peer job', repo: 'a/b',
        claimKeys: ['repo:a/b', 'path:a/b:src/**'], provider: 'codex-cmp' } });
    postPeerMail({ id: peerId(14), at: PEER_AT - 400, priority: 'P0', text: 'urgent note' });
    // Admitted-looking mail with no proof never lists under any filter.
    postPeerMail({ id: peerId(15), text: 'unproven', admit: false });

    const ids = async (filters: AgentBusPeerInboxArgs['filters']) => {
      const page = await read(args({ filters }));
      expect(page.status).toBe('ok');
      if (page.status !== 'ok') throw new Error('unreachable');
      return page.messages.map(row => row.envelope.id);
    };
    expect(await ids({})).toEqual([peerId(10), peerId(11), peerId(12), peerId(13), peerId(14)]);
    expect(await ids({ from: 'agent0' })).toEqual([peerId(10), peerId(12), peerId(13), peerId(14)]);
    expect(await ids({ excludeFrom: 'agent0' })).toEqual([peerId(11)]);
    expect(await ids({ to: 'agent1' })).toHaveLength(5);
    // The pairwise exchange: agent1's mail to/from agent7 only.
    expect(await ids({ to: 'agent1', with: 'agent7' })).toEqual([peerId(11)]);
    expect(await ids({ since: String(PEER_AT - 50) })).toEqual([peerId(10)]);
    expect(await ids({ before: String(PEER_AT - 50) }))
      .toEqual([peerId(11), peerId(12), peerId(13), peerId(14)]);
    expect(await ids({ contains: 'parser' })).toEqual([peerId(10)]);
    expect(await ids({ id: peerId(12) })).toEqual([peerId(12)]);
    expect(await ids({ kind: 'note' })).toEqual([peerId(12)]);
    // peerId(14)'s default body is also a peer.message — body-kind reads
    // the discriminator, not the peer.kind inside it.
    expect(await ids({ bodyKind: 'peer.message' })).toEqual([peerId(10), peerId(11), peerId(14)]);
    expect(await ids({ priority: 'P0' })).toEqual([peerId(14)]);
    expect(await ids({ peerKind: 'review' })).toEqual([peerId(11)]);
    expect(await ids({ thread: 'conv-alpha' })).toEqual([peerId(10), peerId(12)]);
    // "Who answered envelope X" — the payload's own replyTo citation.
    expect(await ids({ replyTo: peerId(10) })).toEqual([peerId(11)]);
    expect(await ids({ job: 'RQ-PEER-9' })).toEqual([peerId(13)]);
    // --key keeps bodies whose declared claim keys overlap the query under
    // the shared claimKeysOverlap verdict: the work.post's repo:/path:
    // claimKeys answer repo:/path: queries in a/b, while queue: and foreign
    // repos match nothing and every peer.message body declares no key.
    expect(await ids({ key: 'repo:a/b' })).toEqual([peerId(13)]);
    expect(await ids({ key: 'repo:A/B' })).toEqual([peerId(13)]);
    expect(await ids({ key: 'path:a/b:src/x.ts' })).toEqual([peerId(13)]);
    expect(await ids({ key: 'path:a/b:docs/**' })).toEqual([peerId(13)]);
    expect(await ids({ key: 'queue:RQ-PEER-9' })).toEqual([]);
    expect(await ids({ key: 'repo:c/d' })).toEqual([]);
    expect(await ids({ key: 'repo:a/b', kind: 'work.post' })).toEqual([peerId(13)]);
    expect(await ids({ key: 'repo:a/b', kind: 'peer.message' })).toEqual([]);
    // --repo keeps bodies that provably scope to the repo under the shared
    // busBodyRepoMatch verdict: the work.post's own a/b slug matches
    // case-insensitively while every peer.message/note body names no repo
    // and never matches; a foreign repo is an honest empty page.
    expect(await ids({ repo: 'a/b' })).toEqual([peerId(13)]);
    expect(await ids({ repo: 'A/B' })).toEqual([peerId(13)]);
    expect(await ids({ repo: 'c/d' })).toEqual([]);
    expect(await ids({ repo: 'a/b', kind: 'work.post' })).toEqual([peerId(13)]);
    expect(await ids({ repo: 'a/b', kind: 'peer.message' })).toEqual([]);
    // A filter nothing carries is an honest empty page, never an error.
    expect(await ids({ thread: 'conv-none' })).toEqual([]);
    expect(await ids({ result: 'failed' })).toEqual([]);
  });

  it('admits work.result mail through the dispatch journal and degrades honestly when it is unreadable', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    const receipt = workResultReceipt();
    writeJournal([receipt]);
    postWorkResult({ receipt });
    // Ledger-admitted peer mail rides the same page beside it.
    postPeerMail({ id: peerId(20), text: 'alongside the result' });

    const page = await read(args({ matched: true }));
    expect(page.status).toBe('ok');
    if (page.status !== 'ok') throw new Error('unreachable');
    expect(page.workResults).toBe('available');
    const resultId = `${receipt.receiptId}-complete`;
    // Cursor order is store order — the result posted first, the peer
    // mail second.
    expect(page.messages.map(row => row.envelope.id)).toEqual([resultId, peerId(20)]);
    const result = page.messages[0]!;
    expect(result.admittedFor).toEqual(['agent1']);
    expect(result.envelope.body).toMatchObject({ kind: 'work.result', outcome: 'complete' });
    expect(page.matched).toBe(2);
    expect(page.omitted).toBe(0);

    // --key reads the work.result body's own claimKey the same way — the
    // journal-admitted row matches its queue: key while the peer.message
    // mail beside it declares none and drops out.
    const keyed = await read(args({ filters: { key: `queue:${queueId('a')}` } }));
    expect(keyed.status).toBe('ok');
    if (keyed.status !== 'ok') throw new Error('unreachable');
    expect(keyed.messages.map(row => row.envelope.id)).toEqual([resultId]);
    const unkeyed = await read(args({ filters: { key: 'repo:a/b' } }));
    expect(unkeyed.status).toBe('ok');
    if (unkeyed.status !== 'ok') throw new Error('unreachable');
    expect(unkeyed.messages).toEqual([]);

    // An unreadable journal proves only the work.result half: the
    // ledger-admitted page still serves, coverage names the gap and the
    // matched count reports null — never an undercount passed off as total.
    writeFileSync(join(fleetRoot, 'agentnet', 'work-dispatch.json'), '{not json', { mode: 0o600 });
    const degraded = await read(args({ matched: true }));
    expect(degraded.status).toBe('ok');
    if (degraded.status !== 'ok') throw new Error('unreachable');
    expect(degraded.workResults).toBe('unavailable');
    expect(degraded.messages.map(row => row.envelope.id)).toEqual([peerId(20)]);
    expect(degraded.matched).toBeNull();
    expect(degraded.omitted).toBeNull();
  });

  it('pages with after/limit and reports matched/omitted only when asked', async () => {
    register('atlas');
    writeBindings([liveBinding()]);
    for (const n of [30, 31, 32]) {
      postPeerMail({ id: peerId(n), text: `page post ${n}`, at: PEER_AT - (40 - n) });
    }

    const plain = await read(args({ limit: 2 }));
    expect(plain.status).toBe('ok');
    if (plain.status !== 'ok') throw new Error('unreachable');
    expect(plain.messages).toHaveLength(2);
    expect('matched' in plain).toBe(false);

    const counted = await read(args({ limit: 2, matched: true }));
    expect(counted.status).toBe('ok');
    if (counted.status !== 'ok') throw new Error('unreachable');
    expect(counted.matched).toBe(3);
    expect(counted.omitted).toBe(1);
    // Under matched nextCursor is the newest shown row's cursor, never the
    // store's end — resuming there reaches the unshown match.
    const shown = counted.messages.map(row => row.cursor);
    expect(counted.nextCursor).toBe(Math.max(...shown));

    const rest = await read(args({ after: counted.nextCursor, limit: 50 }));
    expect(rest.status).toBe('ok');
    if (rest.status !== 'ok') throw new Error('unreachable');
    expect(rest.messages.map(row => row.envelope.id)).toEqual([peerId(32)]);
  });

  it('reports each store\'s own failure — never an invented empty page', async () => {
    register('atlas');
    // An unreadable bindings file proves nothing about enrollment.
    mkdirSync(agentnetDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(agentnetDir, 'bindings.json'), '{not json', { mode: 0o600 });
    expect(await read(args())).toMatchObject({ status: 'unavailable',
      reason: 'peer-bindings-unavailable' });
    rmSync(join(agentnetDir, 'bindings.json'), { force: true });

    // An unreadable coordination ledger leaves every non-work.result
    // admission unprovable — the whole read fails unavailable.
    writeBindings([liveBinding()]);
    postPeerMail({ id: peerId(40), text: 'ledger mail' });
    writeFileSync(join(fleetRoot, 'agentnet', 'coordination.json'), '{not json', { mode: 0o600 });
    expect(await read(args())).toMatchObject({ status: 'unavailable',
      reason: 'peer-ledger-unavailable', coordination: 'unavailable' });

    // With the ledger gone the posted envelope is unprovable mail: an
    // honest empty page over a live store, never an error.
    rmSync(join(fleetRoot, 'agentnet', 'coordination.json'), { force: true });
    expect(await read(args())).toMatchObject({ status: 'ok', messages: [], bus: 'available' });

    // A verified-missing bus store reports bus:missing.
    rmSync(join(fleetRoot, 'bus-inbox'), { recursive: true, force: true });
    expect(await read(args())).toMatchObject({ status: 'ok', messages: [], bus: 'missing' });

    // A damaged retained row makes the store unreadable.
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n', { mode: 0o600 });
    expect(await read(args())).toMatchObject({ status: 'unavailable',
      reason: 'bus-store-unavailable' });
    rmSync(directory, { recursive: true, force: true });

    // A cursor past the store's high-water mark is invalid, not empty.
    postPeerMail({ id: peerId(41), text: 'one more' });
    const beyond = await read(args({ after: 9_999_999 }));
    expect(beyond).toMatchObject({ status: 'invalid', reason: 'after-beyond-store-end' });
  });
});
