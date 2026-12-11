import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import { appendBusInbox, listBusInboxAfter, scanBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import {
  formatAgentMessagesText, parseAgentMessagesQuery, parseSince, readAgentMessages,
} from '../src/core/fleet/agent-messages.js';
import { createAgentBusApi } from '../src/core/verse/agent-bus-api.js';

const T0 = Date.UTC(2026, 10, 17, 12, 0, 0);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function store() {
  const root = mkdtempSync(join(tmpdir(), 'agent-messages-'));
  roots.push(root);
  return root;
}
function post(root: string, at: number, envelope: Record<string, unknown>) {
  const result = appendBusInbox({ priority: 'P2', ttl: 86_400_000, ...envelope }, { root, now: () => at });
  expect(result.status).toBe('posted');
}
const read = (root: string, query = {}, now = T0 + 60_000) => readAgentMessages(query, { root, now: () => now });

describe('phm messages projection', () => {
  it('reads an empty bus as missing with no messages', () => {
    const root = store();
    expect(read(root)).toEqual({ schema: 'agent-messages.v1', source: 'missing', messages: [], matched: 0, omitted: 0, skipped: 0 });
    expect(formatAgentMessagesText(read(root))).toBe('No agent messages.');
  });

  it('follows a handoff chain across three agents, newest first, in one conversation', () => {
    const root = store();
    post(root, T0, { id: 'm1', from: 'agent:claude-1', to: 'agent:codex-local-2', channel: 'handoff', channel_ref: 'agent:codex-local-2',
      sender: { agent_id: 'agent:claude-1', vendor: 'claude', human: false, team: true }, external: false,
      body: { kind: 'worker-handoff', taskId: 'RQ-CHAINA1', prompt: 'Take over the parser fix', thread: 't-chain' } });
    post(root, T0 + 1_000, { id: 'm2', from: 'agent:codex-local-2', to: 'agent:grok-3',
      body: { kind: 'note', text: 'Can you review ashlrai/phantom#6670 before I hand off?', thread: 't-chain' } });
    post(root, T0 + 2_000, { id: 'm3', from: 'agent:grok-3', to: 'agent:claude-1',
      body: { kind: 'note', text: 'Reviewed, looks good', replyTo: 'm2' } });
    const result = read(root);
    expect(result.messages.map(m => [m.id, m.kind, m.from.name, m.to.name])).toEqual([
      ['m3', 'reply', 'grok-3', 'claude-1'],
      ['m2', 'ask', 'codex-local-2', 'grok-3'],
      ['m1', 'handoff', 'claude-1', 'codex-local-2'],
    ]);
    expect(new Set(result.messages.map(m => m.conversation))).toEqual(new Set(['t-chain']));
    expect(result.messages[2]).toMatchObject({ job: 'RQ-CHAINA1', from: { lane: 'claude' }, to: { lane: 'codex-local' }, ts: new Date(T0).toISOString() });
    expect(result.messages[1]).toMatchObject({ pr: 'ashlrai/phantom#6670', job: null });
    expect(read(root, { agent: 'grok-3' }).messages.map(m => m.id)).toEqual(['m3', 'm2']);
    expect(read(root, { since: T0 + 1_500 }).messages.map(m => m.id)).toEqual(['m3']);
    expect(read(root, { limit: 1 })).toMatchObject({ matched: 3, omitted: 2, messages: [{ id: 'm3' }] });
    expect(formatAgentMessagesText(read(root))).toContain('handoff claude-1 (claude) → codex-local-2 (codex-local): handoff task RQ-CHAINA1: Take over the parser fix  [RQ-CHAINA1]');
  });

  it('matches --agent and --with through the identity registry, never widening without it', () => {
    const root = store();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['devin-cloud'] }, { root }).status).toBe('created');
    post(root, T0, { id: 'i1', from: 'agent:atlas', to: 'agent:claude-1', body: { kind: 'note', text: 'handle label' } });
    post(root, T0 + 1_000, { id: 'i2', from: 'devin-cloud', to: 'agent:claude-1', body: { kind: 'note', text: 'alias label' } });
    post(root, T0 + 2_000, { id: 'i3', from: 'grok-9', to: 'agent:claude-1', body: { kind: 'note', text: 'other agent' } });
    // An alias query finds every label of the one identity, newest first.
    expect(read(root, { agent: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['i2', 'i1']);
    expect(read(root, { agent: 'atlas' }).messages.map(m => m.id)).toEqual(['i2', 'i1']);
    // --with narrows the pair across labels on both sides.
    expect(read(root, { agent: 'atlas', with: 'claude-1' }).messages.map(m => m.id)).toEqual(['i2', 'i1']);
    // An unregistered label still matches only its exact name or lane.
    expect(read(root, { agent: 'grok-9' }).messages.map(m => m.id)).toEqual(['i3']);
    expect(read(root, { agent: 'nobody' }).messages).toEqual([]);
    // A case-variant of a registered handle or alias resolves to no identity:
    // it keeps the literal name match, never the identity's other labels.
    expect(read(root, { agent: 'Atlas' }).messages.map(m => m.id)).toEqual(['i1']);
    expect(read(root, { agent: 'DEVIN-CLOUD' }).messages.map(m => m.id)).toEqual(['i2']);
    expect(read(root, { agent: 'agent:Atlas' }).messages.map(m => m.id)).toEqual(['i1']);
    // A damaged registry reads unavailable: the filter falls back to strict labels.
    writeFileSync(join(root, 'agent-identities', 'registry.json'), '{"broken"', { mode: 0o600 });
    expect(read(root, { agent: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['i2']);
    // No registry at all is the same strict read.
    const bare = store();
    post(bare, T0, { id: 'i1', from: 'agent:atlas', to: 'agent:claude-1', body: { kind: 'note', text: 'handle label' } });
    post(bare, T0 + 1_000, { id: 'i2', from: 'devin-cloud', to: 'agent:claude-1', body: { kind: 'note', text: 'alias label' } });
    expect(read(bare, { agent: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['i2']);
  });

  it('skips and counts a malformed record instead of failing the whole read', () => {
    const root = store();
    post(root, T0, { id: 'good-1', from: 'a', to: 'b', body: { kind: 'note', text: 'first' } });
    post(root, T0 + 1, { id: 'good-2', from: 'b', to: 'a', body: { kind: 'note', text: 'second' } });
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: unknown[] };
    snapshot.rows.splice(1, 0, { cursor: 'x', receivedAt: T0, envelope: { id: 'broken' } });
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    // The strict writer path still refuses damaged storage.
    expect(listBusInboxAfter(0, 50, { root, now: () => T0 + 10 }).status).toBe('unavailable');
    expect(scanBusInbox({ root, now: () => T0 + 10 })).toMatchObject({ source: 'available', skipped: 1 });
    const result = read(root);
    expect(result).toMatchObject({ source: 'available', skipped: 1, matched: 2 });
    expect(result.messages.map(m => m.id)).toEqual(['good-2', 'good-1']);
    expect(formatAgentMessagesText(result)).toContain('Skipped 1 damaged bus record.');
  });

  it('redacts a secret-shaped value from summaries', () => {
    const root = store();
    const secret = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    post(root, T0, { id: 's1', from: 'claude', to: 'codex-cmp', body: { kind: 'note', text: `use token ${secret} for the push` } });
    const out = JSON.stringify(read(root));
    expect(out).not.toContain(secret);
    expect(read(root).messages[0]!.summary).toMatch(/^use token .*REDACTED.* for the push$/i);
  });

  it('emits stable JSON: fixed key order and deterministic output', () => {
    const root = store();
    post(root, T0, { id: 'k1', from: 'claude', to: 'grok', body: { kind: 'cos-blocked', reason: 'CI red on master' } });
    post(root, T0, { id: 'k2', from: 'grok', to: 'claude', body: { kind: 'work.status', status: 'running' } });
    const first = JSON.stringify(read(root)), second = JSON.stringify(read(root));
    expect(first).toBe(second);
    const parsed = JSON.parse(first) as { messages: Record<string, unknown>[] };
    expect(Object.keys(parsed)).toEqual(['schema', 'source', 'messages', 'matched', 'omitted', 'skipped']);
    expect(Object.keys(parsed.messages[0]!)).toEqual(['id', 'ts', 'priority', 'from', 'to', 'kind', 'summary', 'conversation', 'job', 'pr']);
    // Same timestamp: cursor order breaks the tie, newest cursor first.
    expect(parsed.messages.map(m => [m.id, m.kind])).toEqual([['k2', 'status'], ['k1', 'blocker']]);
  });

  it('summarizes v2 work bodies from typed fields, threads them by job, never prints tokens', () => {
    const root = store();
    post(root, T0, { id: 'w1', from: 'peer-a', to: 'peer-b',
      body: { kind: 'work.post', jobId: 'RQ-PEER1', title: 'Fix the parser', repo: 'ashlrai/phantom', provider: 'devin',
        claimKeys: ['repo:ashlrai/phantom', 'queue:peer-work-abc'],
        dispatch: { tier: 'work', scope: 'scope text', acceptance: 'acceptance text' } } });
    post(root, T0 + 1_000, { id: 'w2', from: 'peer-b', to: 'peer-a',
      body: { kind: 'work.result', jobId: 'RQ-PEER1', claimKey: 'queue:peer-work-abc',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        outcome: 'admitted' } });
    post(root, T0 + 2_000, { id: 'w3', from: 'peer-b', to: 'peer-a',
      body: { kind: 'work.result', jobId: 'RQ-PEER1', claimKey: 'queue:peer-work-abc',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        outcome: 'failed', reason: 'repo-not-allowed' } });
    post(root, T0 + 3_000, { id: 'w4', from: 'peer-a', to: 'peer-b',
      body: { kind: 'work.status', jobId: 'RQ-PEER1', status: 'blocked', detail: 'waiting on review' } });
    post(root, T0 + 4_000, { id: 'w5', from: 'peer-b', to: 'peer-a',
      body: { kind: 'work.claim', op: 'acquire', jobId: 'RQ-PEER1', claimKey: 'repo:ashlrai/phantom', owner: 'peer-b', leaseMs: 60_000 } });
    post(root, T0 + 5_000, { id: 'w6', from: 'peer-b', to: 'peer-a',
      body: { kind: 'work.claim', op: 'renew', claimKey: 'repo:ashlrai/phantom', token: 'e'.repeat(64), leaseMs: 60_000 } });
    post(root, T0 + 6_000, { id: 'w7', from: 'peer-a', to: 'peer-b',
      body: { kind: 'work.release', claimKey: 'repo:ashlrai/phantom', token: 'f'.repeat(64), outcome: 'released' } });
    const result = read(root);
    const byId = new Map(result.messages.map(m => [m.id, m]));
    expect(byId.get('w1')).toMatchObject({ kind: 'ask', summary: 'work.post RQ-PEER1: Fix the parser (ashlrai/phantom)', job: 'RQ-PEER1', conversation: 'job:RQ-PEER1' });
    expect(byId.get('w2')).toMatchObject({ kind: 'reply', summary: 'admitted', conversation: 'job:RQ-PEER1', job: 'RQ-PEER1' });
    expect(byId.get('w3')).toMatchObject({ kind: 'blocker', summary: 'failed: repo-not-allowed', conversation: 'job:RQ-PEER1', job: 'RQ-PEER1' });
    expect(byId.get('w4')).toMatchObject({ kind: 'blocker', summary: 'blocked: waiting on review', conversation: 'job:RQ-PEER1' });
    expect(byId.get('w5')).toMatchObject({ summary: 'acquire repo:ashlrai/phantom', conversation: 'job:RQ-PEER1' });
    // work.claim renew and work.release name only a claimKey; the newest post
    // listing it owns the job thread and the job link.
    expect(byId.get('w6')).toMatchObject({ summary: 'renew repo:ashlrai/phantom', conversation: 'job:RQ-PEER1', job: 'RQ-PEER1' });
    expect(byId.get('w7')).toMatchObject({ summary: 'release repo:ashlrai/phantom: released', conversation: 'job:RQ-PEER1', job: 'RQ-PEER1' });
    // Claim tokens and dispatch internals never reach a summary or the read.
    const out = JSON.stringify(result);
    expect(out).not.toContain('e'.repeat(64));
    expect(out).not.toContain('f'.repeat(64));
    expect(out).not.toContain('pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('annotates feed-citing bodies with the live job state agents bus resolves', () => {
    const root = store();
    post(root, T0, { id: 'j1', from: 'agent:planner', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-FEED1', title: 'Fix the feed', repo: 'a/b',
        claimKeys: ['repo:a/b'], provider: 'devin' } });
    post(root, T0 + 1_000, { id: 'j2', from: 'agent:planner', to: 'agent:worker',
      body: { kind: 'work.status', jobId: 'RQ-FEED1', status: 'running', detail: 'halfway' } });
    post(root, T0 + 2_000, { id: 'j3', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'work.result', jobId: 'RQ-FEED1', claimKey: 'repo:a/b',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        outcome: 'admitted' } });
    post(root, T0 + 3_000, { id: 'j4', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'work.claim', op: 'acquire', jobId: 'RQ-FEED1', claimKey: 'repo:a/b', owner: 'agent:worker', leaseMs: 60_000 } });
    post(root, T0 + 4_000, { id: 'j5', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'wake', target: 'agent:planner', jobId: 'RQ-FEED1', reason: 'the feed has work' } });
    post(root, T0 + 5_000, { id: 'j6', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'work.status', jobId: 'RQ-GONE9', status: 'running' } });
    const byId = new Map(read(root).messages.map(m => [m.id, m]));
    // post, status, result and wake cite the feed; the job's live state and its
    // retained post/status receipts ride along, the same read `agents bus show` gives.
    for (const id of ['j1', 'j2', 'j3', 'j5']) {
      expect(byId.get(id)!.jobState).toMatchObject({ jobId: 'RQ-FEED1', feed: 'ok',
        job: { id: 'RQ-FEED1', status: 'running', postId: 'j1', statusId: 'j2' } });
    }
    // An orphaned citation resolves feed-ok with no live job — never a guess.
    expect(byId.get('j6')!.jobState).toEqual({ jobId: 'RQ-GONE9', feed: 'ok', job: null });
    // work.claim executes as an operation: its jobId is a parameter, not a citation.
    expect(byId.get('j4')).not.toHaveProperty('jobState');
    // The human line prints the same job marker the inbox frame uses — the
    // feed job's newest work.result outcome rides along as evidence.
    expect(formatAgentMessagesText(read(root))).toContain('job=RQ-FEED1:running result=admitted');
  });

  it('annotates worker-handoff taskIds with the same live job state', () => {
    const root = store();
    post(root, T0, { id: 'h1', from: 'agent:planner', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-HOFEED', title: 'Hand off', repo: 'a/b',
        claimKeys: ['repo:a/b'], provider: 'devin' } });
    post(root, T0 + 1_000, { id: 'h2', from: 'agent:planner', to: 'agent:worker',
      body: { kind: 'worker-handoff', taskId: 'RQ-HOFEED', prompt: 'take it over' } });
    // A handoff-shaped body handoff-receive would refuse cites no job state.
    post(root, T0 + 2_000, { id: 'h3', from: 'agent:planner', to: 'agent:worker',
      body: { kind: 'worker-handoff', taskId: 'RQ-HOFEED' } });
    const byId = new Map(read(root).messages.map(m => [m.id, m]));
    // The receivable handoff's taskId resolves the same feed job the post announced.
    expect(byId.get('h2')).toMatchObject({ kind: 'handoff', job: 'RQ-HOFEED',
      jobState: { jobId: 'RQ-HOFEED', feed: 'ok', job: { id: 'RQ-HOFEED', status: 'queued' } } });
    expect(byId.get('h3')).not.toHaveProperty('jobState');
    expect(formatAgentMessagesText(read(root))).toContain('job=RQ-HOFEED:queued');
  });

  it('annotates claimable work and worker handoffs with the same live held/holder evidence', () => {
    const root = store();
    // Real-time stamps: mutateBusWorkClaim reads Date.now() internally, so the
    // claimable receipts must be dated at the wall clock for the acquire to
    // see a live receipt.
    const at = Date.now();
    post(root, at, { id: 'm-free', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'work', text: 'pick this up' } });
    post(root, at + 1, { id: 'm-taken', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'work', text: 'already claimed' } });
    post(root, at + 2, { id: 'm-coord', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'work', text: 'coordination held' } });
    post(root, at + 3, { id: 'm-ho', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'worker-handoff', taskId: 'RQ-M1', prompt: 'take over' } });
    // A work.post is feed-cited, not claimable: no held evidence on it.
    post(root, at + 4, { id: 'm-post', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'work.post', jobId: 'RQ-M2', title: 'job', repo: 'a/b',
        claimKeys: ['repo:a/b'], provider: 'devin' } });
    post(root, at + 5, { id: 'm-note', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'note', text: 'just chat' } });
    // Free, message-id-claimed and coordination-held coverage in one page.
    expect(mutateBusWorkClaim({ action: 'acquire', id: 'm-taken', owner: 'nova',
      leaseMs: 120_000, root }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'resource', key: 'queue:m-coord', owner: 'atlas',
      leaseMs: 180_000, leaseUntil: at + 120_000, sourceId: 'm-coord-src',
      now: at, started: new Date(at).toISOString() }).status).toBe('acquired');

    const result = read(root, {}, at + 60_000);
    const byId = new Map(result.messages.map(m => [m.id, m]));
    expect(byId.get('m-free')).toMatchObject({ held: false, holder: null });
    expect(byId.get('m-taken')).toMatchObject({ held: true, holder: 'nova' });
    expect(byId.get('m-coord')).toMatchObject({ held: true, holder: 'atlas' });
    expect(byId.get('m-ho')).toMatchObject({ held: false, holder: null });
    expect(byId.get('m-post')).not.toHaveProperty('held');
    expect(byId.get('m-post')).not.toHaveProperty('holder');
    expect(byId.get('m-note')).not.toHaveProperty('held');
    const text = formatAgentMessagesText(result);
    expect(text).toMatch(/held=yes holder=nova/);
    expect(text).toMatch(/held=yes holder=atlas/);
    expect(text).toMatch(/held=no/);
    // Non-claimable rows carry no held marker at all.
    expect(text.match(/held=/g)?.length).toBe(4);
  });

  it('reports held unknown on claimable rows when a hold store cannot be read', () => {
    const root = store();
    const at = Date.now();
    post(root, at, { id: 'u-work', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'work', text: 'fake work' } });
    post(root, at + 1, { id: 'u-note', from: 'agent:atlas', to: 'agent:nova', priority: 'P2',
      body: { kind: 'note', text: 'chat' } });
    const claimsDir = join(root, 'bus-work-claims');
    mkdirSync(claimsDir, { recursive: true });
    const claimsFile = join(claimsDir, 'claims.json');
    writeFileSync(claimsFile, 'not json');
    chmodSync(claimsFile, 0o600);
    const byId = new Map(read(root, {}, at + 60_000).messages.map(m => [m.id, m]));
    expect(byId.get('u-work')).toMatchObject({ held: null, holder: null });
    expect(byId.get('u-note')).not.toHaveProperty('held');
  });

  it('reports a poisoned feed as refused on every citation, never a guessed state', () => {
    const root = store();
    post(root, T0, { id: 'p1', from: 'agent:planner', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-OK1', title: 'ok', repo: 'a/b',
        claimKeys: ['repo:a/b'], provider: 'devin' } });
    // A post with no resolvable provider refuses the whole feed projection.
    post(root, T0 + 1_000, { id: 'p2', from: 'agent:ghost', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-BAD', title: 'x', repo: 'a/b', claimKeys: [] } });
    const byId = new Map(read(root).messages.map(m => [m.id, m]));
    expect(byId.get('p1')!.jobState).toMatchObject({ jobId: 'RQ-OK1', feed: 'refused', reason: 'missing-provider' });
    expect(byId.get('p2')!.jobState).toMatchObject({ jobId: 'RQ-BAD', feed: 'refused',
      reason: 'missing-provider', receipt: { id: 'p2' } });
  });

  it('reads job and pr links from declared note refs ahead of prose mentions', () => {
    const root = store();
    post(root, T0, { id: 'r1', from: 'a', to: 'b',
      body: { kind: 'note', text: 'unrelated mention of RQ-PROSE-1 and ashlrai/phantom#99',
        refs: ['RQ-REF-1', 'pr:ashlrai/phantom#42'] } });
    post(root, T0 + 1_000, { id: 'r2', from: 'a', to: 'b', body: { kind: 'note', text: 'no refs here' } });
    const result = read(root);
    const byId = new Map(result.messages.map(m => [m.id, m]));
    expect(byId.get('r1')).toMatchObject({ job: 'RQ-REF-1', pr: 'ashlrai/phantom#42' });
    expect(byId.get('r2')).toMatchObject({ job: null, pr: null });
  });

  it('keeps unknown work fields honest: no jobId means no job thread, malformed falls back', () => {
    const root = store();
    post(root, T0, { id: 'u1', from: 'a', to: 'b', body: { kind: 'work.status', status: 'running' } });
    post(root, T0 + 1_000, { id: 'u2', from: 'a', to: 'b', body: { kind: 'work.status' } });
    post(root, T0 + 2_000, { id: 'u3', from: 'a', to: 'b',
      body: { kind: 'work.result', outcome: 'complete', claimKey: 'repo:ashlrai/phantom' } });
    const result = read(root);
    const byId = new Map(result.messages.map(m => [m.id, m]));
    expect(byId.get('u1')).toMatchObject({ summary: 'running', conversation: 'pair:a|b', job: null });
    expect(byId.get('u2')).toMatchObject({ summary: 'work.status', conversation: 'pair:a|b' });
    expect(byId.get('u3')).toMatchObject({ summary: 'complete', kind: 'reply', conversation: 'pair:a|b', job: null });
  });

  it('reads slack-coordination messageType as the declared ask or reply', () => {
    const root = store();
    const slack = (id: string, at: number, messageType: string, text: string, over: Record<string, unknown> = {}) =>
      post(root, at, { id, from: 'agent:peer-a', to: 'agent:peer-b', channel: 'slack', channel_ref: 'T1/C1/1.2',
        sender: { agent_id: 'agent:peer-a', vendor: 'peer', human: false, team: true }, external: false, origin_bridge: 'remote-bridge',
        body: { kind: 'slack-coordination', trust: 'untrusted', messageType, routeMode: 'peer', text,
          messageId: 'm-1', inReplyTo: null, workspaceId: 'T1', channelId: 'C1', threadTs: '1.2', eventTs: '1.2',
          originBridge: 'remote-bridge', visitedBridges: ['remote-bridge', 'local-bridge'], ...over } });
    slack('s1', T0, 'request', 'can you pick up the review?');
    slack('s2', T0 + 1_000, 'request', 'second ask', { inReplyTo: 'remote-9' });
    slack('s3', T0 + 2_000, 'reply', 'done, PR is up');
    slack('s4', T0 + 3_000, 'status', 'still working', { inReplyTo: 'remote-9' });
    slack('s5', T0 + 4_000, 'note', 'fyi only');
    const result = read(root);
    const byId = new Map(result.messages.map(m => [m.id, m]));
    // The declared type wins over text shape and local reply hints: a request
    // asks even when threaded, a reply answers even without inReplyTo.
    expect(byId.get('s1')).toMatchObject({ kind: 'ask', summary: 'slack-coordination request peer: can you pick up the review?' });
    expect(byId.get('s2')).toMatchObject({ kind: 'ask' });
    expect(byId.get('s3')).toMatchObject({ kind: 'reply', summary: 'slack-coordination reply peer: done, PR is up' });
    // Unmapped types keep the existing heuristics: inReplyTo still reads as a reply.
    expect(byId.get('s4')).toMatchObject({ kind: 'reply' });
    expect(byId.get('s5')).toMatchObject({ kind: 'status' });
  });

  it('summarizes channel, notice and wake bodies with the same composer as the inbox frame', () => {
    const root = store();
    post(root, T0, { id: 'c1', from: 'mason', to: 'leaders',
      body: { kind: 'interjection', channel: 'telegram', text: 'how is the fleet?', receivedAt: T0, dedupeKey: 'd1' } });
    post(root, T0 + 1_000, { id: 'c2', from: 'agent:claude-1', to: 'leaders',
      body: { kind: 'owner-thread', threadId: 't-9', channel: 'imessage', redacted: true } });
    post(root, T0 + 2_000, { id: 'c3', from: 'desktop', to: 'agent:claude-1',
      body: { kind: 'desktop.intent', verb: 'click', app: 'Slack', window: 'compose', chars: 42 } });
    post(root, T0 + 3_000, { id: 'c4', from: 'agent:peer-a', to: 'agent:claude-1',
      body: { kind: 'wake', target: 'agent:claude-1', jobId: 'RQ-WAKE9', reason: 'the feed has work for you' } });
    // A kind the composer does not know keeps the legacy text fallback.
    post(root, T0 + 4_000, { id: 'c5', from: 'a', to: 'b', body: { kind: 'unlisted-kind', text: 'plain words' } });
    const byId = new Map(read(root).messages.map(m => [m.id, m]));
    expect(byId.get('c1')).toMatchObject({ summary: 'interjection telegram: how is the fleet?', kind: 'ask' });
    expect(byId.get('c2')).toMatchObject({ summary: 'owner-thread imessage: redacted' });
    expect(byId.get('c3')).toMatchObject({ summary: 'desktop.intent click Slack: compose 42 chars' });
    expect(byId.get('c4')).toMatchObject({ summary: 'wake agent:claude-1 (RQ-WAKE9): the feed has work for you', job: 'RQ-WAKE9', conversation: 'job:RQ-WAKE9' });
    expect(byId.get('c5')).toMatchObject({ summary: 'plain words' });
  });

  it('validates flags and reads relative --since and --before', () => {
    expect(parseSince('15m', T0)).toBe(T0 - 900_000);
    expect(parseSince('2026-11-17T00:00:00Z')).toBe(Date.UTC(2026, 10, 17));
    expect(parseSince('soon')).toBeNull();
    expect(parseAgentMessagesQuery({ limit: '0' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ limit: '5000' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ agent: 'bad name' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ since: '1h', agent: 'claude', limit: '10' }, T0)).toEqual({ ok: true, query: { since: T0 - 3_600_000, agent: 'claude', limit: 10 } });
    expect(parseAgentMessagesQuery({ before: 'soon' })).toEqual({ ok: false, error: '--before takes 15m, 2h, 1d, epoch ms or an ISO time.' });
    expect(parseAgentMessagesQuery({ before: '2h', since: '15m', limit: '10' }, T0)).toEqual({ ok: true, query: { since: T0 - 900_000, before: T0 - 7_200_000, limit: 10 } });
  });

  it('--before keeps only messages received strictly before its cutoff, composing with --since into one [since, before) window', () => {
    const root = store();
    post(root, T0, { id: 'b1', from: 'a', to: 'b', body: { kind: 'note', text: 'first' } });
    post(root, T0 + 1_000, { id: 'b2', from: 'b', to: 'a', body: { kind: 'note', text: 'second' } });
    post(root, T0 + 2_000, { id: 'b3', from: 'a', to: 'b', body: { kind: 'note', text: 'third' } });
    // before at T0+1500 drops the T0+2000 row; the T0 and T0+1000 rows stay, newest first.
    expect(read(root, { before: T0 + 1_500 }).messages.map(m => m.id)).toEqual(['b2', 'b1']);
    expect(read(root, { before: T0 + 1_500 }).matched).toBe(2);
    // A message stamped exactly at the cutoff drops — adjacent windows never double-count it.
    expect(read(root, { before: T0 + 2_000 }).matched).toBe(2);
    // [since, before): since after T0 keeps only the T0+1000 row inside the window.
    expect(read(root, { since: T0 + 500, before: T0 + 1_500 }).messages.map(m => m.id)).toEqual(['b2']);
    // An inverted window is an honest empty page, not an error.
    expect(read(root, { since: T0 + 2_000, before: T0 + 1_000 })).toMatchObject({ matched: 0, messages: [] });
  });

  it('filters to one classified kind and counts only the rows it accepts', () => {
    const root = store();
    post(root, T0, { id: 'q1', from: 'a', to: 'b', body: { kind: 'note', text: 'can you review the parser?' } });
    post(root, T0 + 1_000, { id: 'r1', from: 'b', to: 'a', body: { kind: 'note', text: 'looks good', replyTo: 'q1' } });
    post(root, T0 + 2_000, { id: 's1', from: 'a', to: 'b', body: { kind: 'work.status', jobId: 'RQ-KIND1', status: 'running' } });
    post(root, T0 + 3_000, { id: 'x1', from: 'a', to: 'b', body: { kind: 'cos-blocked', reason: 'CI red on master' } });
    const asks = read(root, { kind: 'ask' });
    expect(asks.messages.map(m => m.id)).toEqual(['q1']);
    expect(asks.matched).toBe(1);
    const blockers = read(root, { kind: 'blocker' });
    expect(blockers.messages.map(m => m.id)).toEqual(['x1']);
    expect(blockers.matched).toBe(1);
    // Kind composes with the other filters; an unmatched kind is an empty page, not an error.
    const scoped = read(root, { kind: 'reply', agent: 'a' });
    expect(scoped.messages.map(m => m.id)).toEqual(['r1']);
    expect(read(root, { kind: 'handoff' }).messages).toEqual([]);
    expect(read(root, { kind: 'handoff' }).matched).toBe(0);
  });

  it('parses --kind case-insensitively and refuses an unknown kind', () => {
    expect(parseAgentMessagesQuery({ kind: 'ASK' })).toEqual({ ok: true, query: { kind: 'ask' } });
    expect(parseAgentMessagesQuery({ kind: 'blocker', limit: '5' })).toEqual({ ok: true, query: { kind: 'blocker', limit: 5 } });
    expect(parseAgentMessagesQuery({ kind: 'chatter' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ kind: '' }).ok).toBe(false);
  });

  it('carries the envelope priority band on every row and filters reads by it', () => {
    const root = store();
    post(root, T0, { id: 'p0', from: 'a', to: 'b', priority: 'P0', body: { kind: 'note', text: 'page the on-call now' } });
    post(root, T0 + 1_000, { id: 'p2', from: 'b', to: 'a', body: { kind: 'note', text: 'status update' } });
    post(root, T0 + 2_000, { id: 'p3', from: 'a', to: 'b', priority: 'P3', body: { kind: 'note', text: 'fyi whenever' } });
    const byId = new Map(read(root).messages.map(m => [m.id, m]));
    expect(byId.get('p0')).toMatchObject({ priority: 'P0' });
    expect(byId.get('p2')).toMatchObject({ priority: 'P2' });
    expect(byId.get('p3')).toMatchObject({ priority: 'P3' });
    // --priority keeps only one band — the same exact match comms bus read
    // --priority applies — composes with the other filters, and matched
    // counts only the rows it accepts.
    expect(read(root, { priority: 'P0' })).toMatchObject({ matched: 1, messages: [{ id: 'p0', priority: 'P0' }] });
    expect(read(root, { priority: 'P2' }).messages.map(m => m.id)).toEqual(['p2']);
    expect(read(root, { priority: 'P3', agent: 'a' }).messages.map(m => m.id)).toEqual(['p3']);
    expect(read(root, { priority: 'P1' })).toMatchObject({ matched: 0, messages: [] });
    // The human line prints the band so urgent traffic stands out in --text.
    expect(formatAgentMessagesText(read(root))).toContain('P0 status');
  });

  it('parses --priority as an exact band and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ priority: 'P0' })).toEqual({ ok: true, query: { priority: 'P0' } });
    expect(parseAgentMessagesQuery({ priority: 'P3', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { kind: 'ask', priority: 'P3', limit: 5 } });
    expect(parseAgentMessagesQuery({ priority: 'p0' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ priority: 'P9' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ priority: '' }).ok).toBe(false);
  });

  it('filters to one job across citations, thread members and claim operations', () => {
    const root = store();
    post(root, T0, { id: 'j1', from: 'agent:planner', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-JOB1', title: 'Fix the parser', repo: 'a/b',
        claimKeys: ['repo:a/b'], provider: 'devin' } });
    post(root, T0 + 1_000, { id: 'j2', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'work.status', jobId: 'RQ-JOB1', status: 'running' } });
    post(root, T0 + 2_000, { id: 'j3', from: 'agent:planner', to: 'agent:worker',
      body: { kind: 'worker-handoff', taskId: 'RQ-JOB1', prompt: 'take it over' } });
    // work.claim is an operation, not a citation: no jobState, but the row's
    // own job link and job:<id> conversation still tie it to the job.
    post(root, T0 + 3_000, { id: 'j4', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'work.claim', op: 'acquire', jobId: 'RQ-JOB1', claimKey: 'repo:a/b', owner: 'agent:worker', leaseMs: 60_000 } });
    // A reply into the job's conversation inherits the job:<id> bucket.
    post(root, T0 + 4_000, { id: 'j5', from: 'agent:worker', to: 'agent:planner',
      body: { kind: 'note', text: 'halfway there', replyTo: 'j2' } });
    // A note carrying the job:<id> thread label joins the same bucket.
    post(root, T0 + 5_000, { id: 't1', from: 'a', to: 'b',
      body: { kind: 'note', text: 'fyi on the job', thread: 'job:RQ-JOB1' } });
    // The row's job link is the projection's own call — a declared ref or a
    // prose mention the summary carries both count.
    post(root, T0 + 6_000, { id: 'p1', from: 'a', to: 'b',
      body: { kind: 'note', text: 'RQ-JOB1 looks close to done' } });
    // Another job's post and plain uncited traffic never pass the filter.
    post(root, T0 + 7_000, { id: 'x1', from: 'agent:planner', to: 'leaders',
      body: { kind: 'work.post', jobId: 'RQ-JOB2', title: 'Other work', repo: 'a/c',
        claimKeys: ['repo:a/c'], provider: 'devin' } });
    post(root, T0 + 8_000, { id: 'n1', from: 'a', to: 'b', body: { kind: 'note', text: 'lunch?' } });
    const job1 = read(root, { job: 'RQ-JOB1' });
    expect(job1.messages.map(m => m.id)).toEqual(['p1', 't1', 'j5', 'j4', 'j3', 'j2', 'j1']);
    expect(job1.matched).toBe(7);
    expect(job1.messages.find(m => m.id === 'j4')).not.toHaveProperty('jobState');
    expect(job1.messages.find(m => m.id === 'j5')).not.toHaveProperty('jobState');
    expect(job1.messages.find(m => m.id === 'j3')!.jobState).toMatchObject({ jobId: 'RQ-JOB1' });
    // The other job and uncited mail stay out; an unknown job is an empty page.
    expect(read(root, { job: 'RQ-JOB2' }).messages.map(m => m.id)).toEqual(['x1']);
    expect(read(root, { job: 'RQ-GONE' })).toMatchObject({ matched: 0, messages: [] });
    // --job composes with the other filters and matched still counts only
    // the rows every filter accepts; limit caps the page, not the count.
    expect(read(root, { job: 'RQ-JOB1', kind: 'handoff' }).messages.map(m => m.id)).toEqual(['j3']);
    expect(read(root, { job: 'RQ-JOB1', agent: 'planner' }).messages.map(m => m.id))
      .toEqual(['j5', 'j4', 'j3', 'j2', 'j1']);
    expect(read(root, { job: 'RQ-JOB1', limit: 2 })).toMatchObject({ matched: 7, messages: [{ id: 'p1' }, { id: 't1' }] });
  });

  it('parses --job as a printable label and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ job: 'RQ-JOB1' })).toEqual({ ok: true, query: { job: 'RQ-JOB1' } });
    expect(parseAgentMessagesQuery({ job: 'RQ-JOB1', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { job: 'RQ-JOB1', kind: 'ask', limit: 5 } });
    expect(parseAgentMessagesQuery({ job: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ job: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ job: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to one v2 thread label — the same busBodyThread match every bus read applies', () => {
    const root = store();
    post(root, T0, { id: 't1', from: 'a', to: 'b',
      body: { kind: 'note', text: 'question on the parser?', thread: 't-parser' } });
    post(root, T0 + 1_000, { id: 't2', from: 'b', to: 'a',
      body: { kind: 'context', text: 'the context the thread needs', thread: 't-parser' } });
    // A different label, a note without the field and a non-note/context body
    // carrying a thread-shaped field never match.
    post(root, T0 + 2_000, { id: 't3', from: 'a', to: 'b',
      body: { kind: 'note', text: 'other thread', thread: 't-other' } });
    post(root, T0 + 3_000, { id: 't4', from: 'a', to: 'b', body: { kind: 'note', text: 'no label' } });
    post(root, T0 + 4_000, { id: 't5', from: 'a', to: 'b',
      body: { kind: 'worker-handoff', taskId: 'RQ-T1', prompt: 'take it', thread: 't-parser' } });
    const thread = read(root, { thread: 't-parser' });
    expect(thread.messages.map(m => m.id)).toEqual(['t2', 't1']);
    expect(thread.matched).toBe(2);
    // --thread composes with the other filters; an unmatched label is an
    // empty page, not an error, and matched counts only accepted rows.
    expect(read(root, { thread: 't-parser', kind: 'ask' }).messages.map(m => m.id)).toEqual(['t1']);
    expect(read(root, { thread: 't-parser', kind: 'reply' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { thread: 't-gone' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { thread: 't-parser', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 't2' }] });
  });

  it('parses --thread as a printable label and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ thread: 't-parser' })).toEqual({ ok: true, query: { thread: 't-parser' } });
    expect(parseAgentMessagesQuery({ thread: 't-parser', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { thread: 't-parser', kind: 'ask', limit: 5 } });
    expect(parseAgentMessagesQuery({ thread: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ thread: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ thread: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to one bus channel — the group:<name>:* prefix every topic of the room shares', () => {
    const root = store();
    // Room traffic under two topics, agent mail, and a different room's posts.
    post(root, T0, { id: 'ch1', from: 'agent:claude-1', to: 'group:eng:general',
      body: { kind: 'note', text: 'deploy window this afternoon?' } });
    post(root, T0 + 1_000, { id: 'ch2', from: 'agent:codex-2', to: 'group:eng:releases',
      body: { kind: 'note', text: 'release notes drafted', replyTo: 'ch1' } });
    post(root, T0 + 2_000, { id: 'ch3', from: 'agent:claude-1', to: 'agent:codex-2',
      body: { kind: 'note', text: 'direct mail stays out of the room read' } });
    post(root, T0 + 3_000, { id: 'ch4', from: 'agent:grok-3', to: 'group:ops:alerts',
      body: { kind: 'note', text: 'other room traffic' } });
    // A channel-prefixed label that is not a group address never matches, and
    // a room name that is a prefix of another never widens the match.
    post(root, T0 + 4_000, { id: 'ch5', from: 'agent:claude-1', to: 'group:eng',
      body: { kind: 'note', text: 'bare group label, no topic' } });
    post(root, T0 + 5_000, { id: 'ch6', from: 'agent:claude-1', to: 'group:eng-extra:general',
      body: { kind: 'note', text: 'similarly named room' } });
    const room = read(root, { channel: 'eng' });
    expect(room.messages.map(m => m.id)).toEqual(['ch2', 'ch1']);
    expect(room.matched).toBe(2);
    // --channel composes with the other filters; an unmatched room is an
    // empty page, not an error, and matched counts only accepted rows.
    expect(read(root, { channel: 'eng', kind: 'ask' }).messages.map(m => m.id)).toEqual(['ch1']);
    expect(read(root, { channel: 'eng', contains: 'release' }).messages.map(m => m.id)).toEqual(['ch2']);
    expect(read(root, { channel: 'eng', agent: 'codex-2' }).messages.map(m => m.id)).toEqual(['ch2']);
    expect(read(root, { channel: 'gone' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { channel: 'eng', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'ch2' }] });
    // The same read through the API query carries the filter untouched.
    const parsed = parseAgentMessagesQuery({ channel: 'eng', kind: 'reply' });
    expect(parsed).toEqual({ ok: true, query: { channel: 'eng', kind: 'reply' } });
  });

  it('parses --channel as the strict channel-name grammar and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ channel: 'eng' })).toEqual({ ok: true, query: { channel: 'eng' } });
    expect(parseAgentMessagesQuery({ channel: 'team_2-x', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { channel: 'team_2-x', kind: 'ask', limit: 5 } });
    expect(parseAgentMessagesQuery({ channel: 'Eng' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ channel: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ channel: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ channel: 'x'.repeat(33) }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ channel: '-lead' }).ok).toBe(false);
  });

  it('filters to one group-address topic — the component every room shares', () => {
    const root = store();
    // Room traffic under two topics, the same topic in another room, agent
    // mail and labels that never parse as a well-formed group address.
    post(root, T0, { id: 'tp1', from: 'agent:claude-1', to: 'group:eng:general',
      body: { kind: 'note', text: 'deploy window this afternoon?' } });
    post(root, T0 + 1_000, { id: 'tp2', from: 'agent:codex-2', to: 'group:eng:releases',
      body: { kind: 'note', text: 'release notes drafted', replyTo: 'tp1' } });
    post(root, T0 + 2_000, { id: 'tp3', from: 'agent:grok-3', to: 'group:ops:general',
      body: { kind: 'note', text: 'same topic, other room' } });
    post(root, T0 + 3_000, { id: 'tp4', from: 'agent:claude-1', to: 'agent:codex-2',
      body: { kind: 'note', text: 'direct mail never carries a topic' } });
    post(root, T0 + 4_000, { id: 'tp5', from: 'agent:claude-1', to: 'group:eng',
      body: { kind: 'note', text: 'bare group label, no topic' } });
    post(root, T0 + 5_000, { id: 'tp6', from: 'agent:claude-1', to: 'group:eng:general:extra',
      body: { kind: 'note', text: 'deeper label never parses' } });
    const topic = read(root, { topic: 'general' });
    expect(topic.messages.map(m => m.id)).toEqual(['tp3', 'tp1']);
    expect(topic.matched).toBe(2);
    // --topic composes with --channel into one room AND one topic; an
    // unmatched topic is an empty page, not an error, and matched counts
    // only accepted rows.
    expect(read(root, { channel: 'eng', topic: 'general' }).messages.map(m => m.id)).toEqual(['tp1']);
    expect(read(root, { topic: 'general', kind: 'ask' }).messages.map(m => m.id)).toEqual(['tp1']);
    expect(read(root, { topic: 'gone' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { topic: 'general', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'tp3' }] });
    // The same read through the API query carries the filter untouched.
    const parsed = parseAgentMessagesQuery({ topic: 'general', channel: 'eng' });
    expect(parsed).toEqual({ ok: true, query: { topic: 'general', channel: 'eng' } });
  });

  it('parses --topic as the strict channel-name grammar and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ topic: 'general' })).toEqual({ ok: true, query: { topic: 'general' } });
    expect(parseAgentMessagesQuery({ topic: 'team_2-x', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { topic: 'team_2-x', kind: 'ask', limit: 5 } });
    expect(parseAgentMessagesQuery({ topic: 'General' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ topic: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ topic: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ topic: 'x'.repeat(33) }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ topic: '-lead' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ topic: 'a:b' }).ok).toBe(false);
  });

  it('filters to messages whose scrubbed summary carries the needle', () => {
    const root = store();
    post(root, T0, { id: 'c1', from: 'a', to: 'b', body: { kind: 'note', text: 'the parser fix is ready for review' } });
    post(root, T0 + 1_000, { id: 'c2', from: 'b', to: 'a', body: { kind: 'note', text: 'ship the renderer tweak instead' } });
    post(root, T0 + 2_000, { id: 'c3', from: 'a', to: 'b', body: { kind: 'note', text: 'PARSER follow-up landed' } });
    // Case-insensitive substring over the scrubbed one-line summary the row shows.
    const hits = read(root, { contains: 'parser' });
    expect(hits.messages.map(m => m.id)).toEqual(['c3', 'c1']);
    expect(hits.matched).toBe(2);
    // Whitespace collapses the same way the summary's does, so stray spacing still finds its line.
    expect(read(root, { contains: '  RENDERER   tweak ' }).messages.map(m => m.id)).toEqual(['c2']);
    // --contains composes with the other filters; matched counts only the rows
    // every filter accepts and limit caps the page, not the count.
    expect(read(root, { contains: 'parser', agent: 'a' }).messages.map(m => m.id)).toEqual(['c3', 'c1']);
    expect(read(root, { contains: 'parser', kind: 'reply' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { contains: 'parser', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'c3' }] });
    // A needle no summary carries is an empty page, not an error.
    expect(read(root, { contains: 'nonexistent-needle' })).toMatchObject({ matched: 0, messages: [] });
  });

  it('never lets --contains reach past the scrubbed summary into the raw body', () => {
    const root = store();
    const secret = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
    post(root, T0, { id: 'sec', from: 'a', to: 'b', body: { kind: 'note', text: `token ${secret} leaked` } });
    // The needle matches the scrubbed summary, so the raw secret text is
    // unfindable even though it sits in the stored body; the redaction marker
    // it left behind is the only searchable trace.
    expect(read(root, { contains: secret })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { contains: 'REDACTED' }).messages.map(m => m.id)).toEqual(['sec']);
  });

  it('parses --contains as bounded free text and refuses empty or oversized needles', () => {
    expect(parseAgentMessagesQuery({ contains: 'parser fix' })).toEqual({ ok: true, query: { contains: 'parser fix' } });
    expect(parseAgentMessagesQuery({ contains: 'a', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { kind: 'ask', contains: 'a', limit: 5 } });
    expect(parseAgentMessagesQuery({ contains: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ contains: '   ' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ contains: 'x'.repeat(513) }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ contains: 'x'.repeat(512) }).ok).toBe(true);
  });

  it('drops the messages one sender wrote, across every registered label of that identity', () => {
    const root = store();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['devin-cloud'] }, { root }).status).toBe('created');
    post(root, T0, { id: 'x1', from: 'agent:atlas', to: 'agent:claude-1', body: { kind: 'note', text: 'handle label' } });
    post(root, T0 + 1_000, { id: 'x2', from: 'devin-cloud', to: 'agent:grok-3', body: { kind: 'note', text: 'alias label' } });
    // Mail merely addressed to the excluded identity is not the sender's own
    // traffic: it stays, the same sender-only rule every other bus read keeps.
    post(root, T0 + 2_000, { id: 'x3', from: 'agent:claude-1', to: 'agent:atlas', body: { kind: 'note', text: 'mail addressed to atlas stays' } });
    post(root, T0 + 3_000, { id: 'x4', from: 'grok-9', to: 'agent:claude-1', body: { kind: 'note', text: 'other sender' } });
    // A handle, an alias or an agent: address of the one identity drops every
    // label it writes under; every other sender's rows still list.
    for (const ref of ['atlas', 'devin-cloud', 'agent:atlas']) {
      expect(read(root, { excludeFrom: ref }).messages.map(m => m.id)).toEqual(['x4', 'x3']);
    }
    expect(read(root, { excludeFrom: 'atlas' })).toMatchObject({ matched: 2 });
    // A sender both included and excluded matches nothing: --agent atlas would
    // otherwise pull x1/x2 in through either end, but the exclude decides on
    // from only, so x3 — addressed to atlas, sent by claude-1 — is what stays.
    expect(read(root, { agent: 'atlas', excludeFrom: 'atlas' }).messages.map(m => m.id)).toEqual(['x3']);
    expect(read(root, { agent: 'claude-1', excludeFrom: 'atlas' }).messages.map(m => m.id)).toEqual(['x4', 'x3']);
    // It composes with the other filters; matched counts only accepted rows
    // and limit caps the page, not the count.
    expect(read(root, { excludeFrom: 'atlas', kind: 'status' })).toMatchObject({ matched: 2, messages: [{ id: 'x4' }, { id: 'x3' }] });
    expect(read(root, { excludeFrom: 'atlas', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'x4' }] });
    // An unresolvable ref keeps exact name/lane matching, and an empty page
    // is a read, not an error.
    expect(read(root, { excludeFrom: 'nobody' })).toMatchObject({ matched: 4 });
    // A case-variant of a registered handle or alias resolves to no identity:
    // it drops only the literal name match — x1 under 'Atlas', x2 under
    // 'DEVIN-CLOUD' — never every label the identity writes under.
    expect(read(root, { excludeFrom: 'Atlas' }).messages.map(m => m.id)).toEqual(['x4', 'x3', 'x2']);
    expect(read(root, { excludeFrom: 'DEVIN-CLOUD' }).messages.map(m => m.id)).toEqual(['x4', 'x3', 'x1']);
    expect(read(root, { excludeFrom: 'atlas', contains: 'alias label' })).toMatchObject({ matched: 0, messages: [] });
    // A damaged registry reads unavailable: the filter falls back to strict
    // name/lane labels — the alias spelling itself drops, the handle's own
    // label drops, but the alias can no longer pull the handle's rows with it.
    writeFileSync(join(root, 'agent-identities', 'registry.json'), '{"broken"', { mode: 0o600 });
    expect(read(root, { excludeFrom: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['x4', 'x3', 'x1']);
    expect(read(root, { excludeFrom: 'atlas' }).messages.map(m => m.id)).toEqual(['x4', 'x3', 'x2']);
    // No registry at all is the same strict read: the projected name decides,
    // so every routing prefix of one label still reads as that sender.
    const bare = store();
    post(bare, T0, { id: 'b1', from: 'agent:atlas', to: 'a', body: { kind: 'note', text: 'prefixed' } });
    post(bare, T0 + 1_000, { id: 'b2', from: 'atlas', to: 'a', body: { kind: 'note', text: 'bare' } });
    post(bare, T0 + 2_000, { id: 'b3', from: 'atlas-2', to: 'a', body: { kind: 'note', text: 'different sender' } });
    expect(read(bare, { excludeFrom: 'atlas' }).messages.map(m => m.id)).toEqual(['b3']);
  });

  it('parses --exclude-from as a printable label and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ excludeFrom: 'atlas' })).toEqual({ ok: true, query: { excludeFrom: 'atlas' } });
    expect(parseAgentMessagesQuery({ excludeFrom: 'agent:atlas', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { kind: 'ask', excludeFrom: 'agent:atlas', limit: 5 } });
    expect(parseAgentMessagesQuery({ excludeFrom: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ excludeFrom: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ excludeFrom: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('keeps only the messages one sender wrote, across every registered label of that identity', () => {
    const root = store();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['devin-cloud'] }, { root }).status).toBe('created');
    post(root, T0, { id: 'x1', from: 'agent:atlas', to: 'agent:claude-1', body: { kind: 'note', text: 'handle label' } });
    post(root, T0 + 1_000, { id: 'x2', from: 'devin-cloud', to: 'agent:grok-3', body: { kind: 'note', text: 'alias label' } });
    // Mail merely addressed to the sender-included identity is not that
    // identity's own traffic: it stays out, the same sender-only rule
    // --exclude-from keeps pointed the other way.
    post(root, T0 + 2_000, { id: 'x3', from: 'agent:claude-1', to: 'agent:atlas', body: { kind: 'note', text: 'mail addressed to atlas stays out' } });
    post(root, T0 + 3_000, { id: 'x4', from: 'grok-9', to: 'agent:claude-1', body: { kind: 'note', text: 'other sender' } });
    // A handle, an alias or an agent: address of the one identity keeps every
    // label it writes under; every other sender's rows stay out.
    for (const ref of ['atlas', 'devin-cloud', 'agent:atlas']) {
      expect(read(root, { from: ref }).messages.map(m => m.id)).toEqual(['x2', 'x1']);
    }
    expect(read(root, { from: 'atlas' })).toMatchObject({ matched: 2 });
    // --from decides on the sender only: x3 is addressed to atlas but sent by
    // claude-1, so agent atlas plus from atlas keeps atlas's own two rows,
    // while agent claude-1's wider net narrows to the one row atlas sent it.
    expect(read(root, { agent: 'atlas', from: 'atlas' }).messages.map(m => m.id)).toEqual(['x2', 'x1']);
    expect(read(root, { agent: 'claude-1', from: 'atlas' }).messages.map(m => m.id)).toEqual(['x1']);
    // An unregistered sender ref keeps exact name/lane matching.
    expect(read(root, { from: 'grok-9' }).messages.map(m => m.id)).toEqual(['x4']);
    // It composes with the other filters; matched counts only accepted rows
    // and limit caps the page, not the count. A sender both included and
    // excluded matches nothing.
    expect(read(root, { from: 'atlas', contains: 'alias label' })).toMatchObject({ matched: 1, messages: [{ id: 'x2' }] });
    expect(read(root, { from: 'atlas', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'x2' }] });
    expect(read(root, { from: 'atlas', excludeFrom: 'atlas' })).toMatchObject({ matched: 0, messages: [] });
    // An unresolvable ref matches only its literal sender label — none here,
    // so the page is empty, not an error.
    expect(read(root, { from: 'nobody' })).toMatchObject({ matched: 0, messages: [] });
    // A case-variant of a registered handle or alias resolves to no identity:
    // it keeps only the literal name match — x1 under 'Atlas', x2 under
    // 'DEVIN-CLOUD' — never every label the identity writes under.
    expect(read(root, { from: 'Atlas' }).messages.map(m => m.id)).toEqual(['x1']);
    expect(read(root, { from: 'DEVIN-CLOUD' }).messages.map(m => m.id)).toEqual(['x2']);
    // A damaged registry reads unavailable: the filter falls back to strict
    // name/lane labels — the alias spelling itself matches, the handle's own
    // label matches, but the alias can no longer pull the handle's rows.
    writeFileSync(join(root, 'agent-identities', 'registry.json'), '{"broken"', { mode: 0o600 });
    expect(read(root, { from: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['x2']);
    expect(read(root, { from: 'atlas' }).messages.map(m => m.id)).toEqual(['x1']);
    // No registry at all is the same strict read: the projected name decides,
    // so every routing prefix of one label still reads as that sender.
    const bare = store();
    post(bare, T0, { id: 'b1', from: 'agent:atlas', to: 'a', body: { kind: 'note', text: 'prefixed' } });
    post(bare, T0 + 1_000, { id: 'b2', from: 'atlas', to: 'a', body: { kind: 'note', text: 'bare' } });
    post(bare, T0 + 2_000, { id: 'b3', from: 'atlas-2', to: 'a', body: { kind: 'note', text: 'different sender' } });
    expect(read(bare, { from: 'atlas' }).messages.map(m => m.id)).toEqual(['b2', 'b1']);
  });

  it('parses --from as a printable label and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ from: 'atlas' })).toEqual({ ok: true, query: { from: 'atlas' } });
    expect(parseAgentMessagesQuery({ from: 'agent:atlas', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { kind: 'ask', from: 'agent:atlas', limit: 5 } });
    expect(parseAgentMessagesQuery({ from: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ from: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ from: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('keeps only the mail addressed to one routing label, across every registered label of that identity', () => {
    const root = store();
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['devin-cloud'] }, { root }).status).toBe('created');
    // Mail addressed to atlas under three of its labels: agent: address,
    // alias and bare handle — one identity, three raw `to` labels.
    post(root, T0, { id: 't1', from: 'agent:claude-1', to: 'agent:atlas', body: { kind: 'note', text: 'agent address' } });
    post(root, T0 + 1_000, { id: 't2', from: 'agent:claude-1', to: 'devin-cloud', body: { kind: 'note', text: 'alias label' } });
    post(root, T0 + 2_000, { id: 't3', from: 'agent:grok-3', to: 'atlas', body: { kind: 'note', text: 'bare handle' } });
    // Mail sent BY atlas is not addressed to it: the filter decides on the
    // recipient only, the same addressed-to rule the flat bus reads apply.
    post(root, T0 + 3_000, { id: 't4', from: 'agent:atlas', to: 'agent:claude-1', body: { kind: 'note', text: 'atlas sending stays out' } });
    // A bare routing label that resolves to no identity matches literally —
    // the work feed's default sink is exactly this kind of address.
    post(root, T0 + 4_000, { id: 't5', from: 'agent:planner', to: 'leaders', body: { kind: 'note', text: 'leaders digest' } });
    post(root, T0 + 5_000, { id: 't6', from: 'agent:claude-1', to: 'agent:grok-3', body: { kind: 'note', text: 'other recipient' } });
    // A handle, an alias or an agent: address of the one identity keeps every
    // label it is addressed under; every other recipient's rows stay out.
    for (const ref of ['atlas', 'devin-cloud', 'agent:atlas']) {
      expect(read(root, { to: ref }).messages.map(m => m.id)).toEqual(['t3', 't2', 't1']);
    }
    expect(read(root, { to: 'atlas' })).toMatchObject({ matched: 3 });
    // --to decides on the recipient only: t4 is sent by atlas but addressed to
    // claude-1, so to atlas keeps atlas's three inbound rows. agent claude-1
    // narrows that to the two rows claude-1 sent atlas — under both the agent:
    // address and the alias label.
    expect(read(root, { agent: 'claude-1', to: 'atlas' }).messages.map(m => m.id)).toEqual(['t2', 't1']);
    // An unregistered agent: ref keeps literal address matching: only t4's own
    // agent:claude-1 label answers, never the identity-less name claude-1.
    expect(read(root, { to: 'agent:claude-1' }).messages.map(m => m.id)).toEqual(['t4']);
    // The literal non-identity label matches only its own address.
    expect(read(root, { to: 'leaders' }).messages.map(m => m.id)).toEqual(['t5']);
    // It composes with the other filters; matched counts only accepted rows
    // and limit caps the page, not the count.
    expect(read(root, { to: 'atlas', contains: 'alias label' })).toMatchObject({ matched: 1, messages: [{ id: 't2' }] });
    expect(read(root, { to: 'atlas', from: 'grok-3' }).messages.map(m => m.id)).toEqual(['t3']);
    expect(read(root, { to: 'atlas', limit: 1 })).toMatchObject({ matched: 3, messages: [{ id: 't3' }] });
    // An unresolvable ref matches only its literal address — none here, so
    // the page is empty, not an error.
    expect(read(root, { to: 'nobody' })).toMatchObject({ matched: 0, messages: [] });
    // A case-variant of a registered handle or alias resolves to no identity:
    // it keeps only the literal address match — 'Atlas' and 'DEVIN-CLOUD'
    // name no registered label, so both pages are empty.
    expect(read(root, { to: 'Atlas' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { to: 'DEVIN-CLOUD' })).toMatchObject({ matched: 0, messages: [] });
    // A damaged registry reads unavailable: the filter falls back to strict
    // label matching — the literal address decides, never the identity's set.
    writeFileSync(join(root, 'agent-identities', 'registry.json'), '{"broken"', { mode: 0o600 });
    expect(read(root, { to: 'atlas' }).messages.map(m => m.id)).toEqual(['t3']);
    expect(read(root, { to: 'agent:atlas' }).messages.map(m => m.id)).toEqual(['t1']);
    expect(read(root, { to: 'devin-cloud' }).messages.map(m => m.id)).toEqual(['t2']);
  });

  it('parses --to as a printable routing label and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ to: 'atlas' })).toEqual({ ok: true, query: { to: 'atlas' } });
    expect(parseAgentMessagesQuery({ to: 'leaders', kind: 'ask', limit: '5' })).toEqual({ ok: true, query: { kind: 'ask', to: 'leaders', limit: 5 } });
    expect(parseAgentMessagesQuery({ to: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ to: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ to: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to envelopes citing one id through their own inReplyTo field', () => {
    const root = store();
    post(root, T0, { id: 'q1', from: 'a', to: 'b', body: { kind: 'note', text: 'can you review the parser?' } });
    post(root, T0 + 1_000, { id: 'r1', from: 'b', to: 'a', body: { kind: 'note', text: 'looks good', inReplyTo: 'q1' } });
    // The replyTo alias roots the conversation but is not the citation the
    // filter reads — the same own-property rule every bus read applies.
    post(root, T0 + 2_000, { id: 'r2', from: 'b', to: 'a', body: { kind: 'note', text: 'replyTo alias only', replyTo: 'q1' } });
    // A reply addressed to a room still answers the cited envelope: the
    // timeline is fleet-wide, so the filter is not limited to one inbox.
    post(root, T0 + 3_000, { id: 'r3', from: 'c', to: 'group:eng:general', body: { kind: 'note', text: 'channel answer', inReplyTo: 'q1' } });
    // Case, other ids, substring ids, non-string values and bodies without
    // the field never match.
    post(root, T0 + 4_000, { id: 'x1', from: 'a', to: 'b', body: { kind: 'note', text: 'wrong case', inReplyTo: 'Q1' } });
    post(root, T0 + 5_000, { id: 'x2', from: 'a', to: 'b', body: { kind: 'note', text: 'other id', inReplyTo: 'q2' } });
    post(root, T0 + 6_000, { id: 'x3', from: 'a', to: 'b', body: { kind: 'note', text: 'substring id', inReplyTo: 'q1-extra' } });
    post(root, T0 + 7_000, { id: 'x4', from: 'a', to: 'b', body: { kind: 'note', text: 'numeric citation', inReplyTo: 42 } });
    post(root, T0 + 8_000, { id: 'x5', from: 'a', to: 'b', body: { kind: 'note', text: 'no citation' } });
    const hits = read(root, { inReplyTo: 'q1' });
    expect(hits.messages.map(m => m.id)).toEqual(['r3', 'r1']);
    expect(hits.matched).toBe(2);
    // --in-reply-to composes with the other filters; matched counts only the
    // rows every filter accepts and limit caps the page, not the count.
    expect(read(root, { inReplyTo: 'q1', agent: 'c' }).messages.map(m => m.id)).toEqual(['r3']);
    expect(read(root, { inReplyTo: 'q1', contains: 'channel' }).messages.map(m => m.id)).toEqual(['r3']);
    expect(read(root, { inReplyTo: 'q1', channel: 'eng' }).messages.map(m => m.id)).toEqual(['r3']);
    expect(read(root, { inReplyTo: 'q1', kind: 'ask' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { inReplyTo: 'q1', limit: 1 })).toMatchObject({ matched: 2, messages: [{ id: 'r3' }] });
    // An uncited id is an empty page, not an error.
    expect(read(root, { inReplyTo: 'q-gone' })).toMatchObject({ matched: 0, messages: [] });
  });

  it('parses --in-reply-to as a printable envelope id and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ inReplyTo: 'm-1' })).toEqual({ ok: true, query: { inReplyTo: 'm-1' } });
    expect(parseAgentMessagesQuery({ inReplyTo: 'm-1', kind: 'reply', limit: '5' })).toEqual({ ok: true, query: { inReplyTo: 'm-1', kind: 'reply', limit: 5 } });
    expect(parseAgentMessagesQuery({ inReplyTo: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ inReplyTo: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ inReplyTo: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to the one envelope carrying that wire id', () => {
    const root = store();
    post(root, T0, { id: 'e1', from: 'a', to: 'b', body: { kind: 'note', text: 'first' } });
    post(root, T0 + 1_000, { id: 'e2', from: 'a', to: 'b', body: { kind: 'note', text: 'cites e1', inReplyTo: 'e1' } });
    // A citation or a substring never satisfies the exact-id match.
    post(root, T0 + 2_000, { id: 'e1-extra', from: 'a', to: 'b', body: { kind: 'note', text: 'substring id' } });
    const hits = read(root, { id: 'e1' });
    expect(hits.messages.map(m => m.id)).toEqual(['e1']);
    expect(hits.matched).toBe(1);
    // --id composes with the other filters; matched counts only the rows
    // every filter accepts and limit caps the page, not the count.
    expect(read(root, { id: 'e2', kind: 'reply' }).messages.map(m => m.id)).toEqual(['e2']);
    expect(read(root, { id: 'e1', contains: 'missing' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { id: 'e-gone' })).toMatchObject({ matched: 0, messages: [] });
  });

  it('parses --id as a printable envelope id and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ id: 'm-1' })).toEqual({ ok: true, query: { id: 'm-1' } });
    expect(parseAgentMessagesQuery({ id: 'm-1', kind: 'reply', limit: '5' })).toEqual({ ok: true, query: { id: 'm-1', kind: 'reply', limit: 5 } });
    expect(parseAgentMessagesQuery({ id: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ id: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ id: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to bodies carrying that exact kind discriminator', () => {
    const root = store();
    post(root, T0, { id: 'n1', from: 'a', to: 'b', body: { kind: 'note', text: 'a note' } });
    post(root, T0 + 1_000, { id: 'w1', from: 'a', to: 'b',
      body: { kind: 'work.post', jobId: 'RQ-BK1', title: 'Fix the parser', repo: 'a/b',
        provider: 'devin', claimKeys: ['repo:a/b'] } });
    // The discriminator falls back through protocol.kind to type/schema the
    // same way busBodyKind reads it — the match is the raw body's own field.
    post(root, T0 + 2_000, { id: 'p1', from: 'a', to: 'b',
      body: { protocol: { version: 1, kind: 'status' }, text: 'v1 wrapped' } });
    post(root, T0 + 3_000, { id: 't1', from: 'a', to: 'b', body: { type: 'guardian-drain.v1', text: 'drain' } });
    post(root, T0 + 4_000, { id: 's1', from: 'a', to: 'b', body: { schema: 'planner-cycle-result.v1', text: 'cycle' } });
    // Case, padding, kindless bodies and non-string discriminators never match.
    post(root, T0 + 5_000, { id: 'x1', from: 'a', to: 'b', body: { kind: 'Note', text: 'wrong case' } });
    post(root, T0 + 6_000, { id: 'x2', from: 'a', to: 'b', body: { kind: ' note ', text: 'padded' } });
    post(root, T0 + 7_000, { id: 'x3', from: 'a', to: 'b', body: { text: 'kindless reply', inReplyTo: 'n1' } });
    post(root, T0 + 8_000, { id: 'x4', from: 'a', to: 'b', body: { kind: 42, text: 'numeric kind' } });
    const hits = read(root, { bodyKind: 'work.post' });
    expect(hits.messages.map(m => m.id)).toEqual(['w1']);
    expect(hits.matched).toBe(1);
    // Every discriminator source the shared read honors lists under its own
    // value; an unrecognized printable value is an honest empty page.
    expect(read(root, { bodyKind: 'note' }).messages.map(m => m.id)).toEqual(['n1']);
    expect(read(root, { bodyKind: 'status' }).messages.map(m => m.id)).toEqual(['p1']);
    expect(read(root, { bodyKind: 'guardian-drain.v1' }).messages.map(m => m.id)).toEqual(['t1']);
    expect(read(root, { bodyKind: 'planner-cycle-result.v1' }).messages.map(m => m.id)).toEqual(['s1']);
    expect(read(root, { bodyKind: 'never-seen' })).toMatchObject({ matched: 0, messages: [] });
    // --body-kind composes with the other filters; matched counts only the
    // rows every filter accepts and limit caps the page, not the count.
    expect(read(root, { bodyKind: 'note', agent: 'a' }).messages.map(m => m.id)).toEqual(['n1']);
    expect(read(root, { bodyKind: 'work.post', contains: 'missing' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { bodyKind: 'note', limit: 1 })).toMatchObject({ matched: 1, messages: [{ id: 'n1' }] });
  });

  it('parses --body-kind as a printable discriminator and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ bodyKind: 'work.post' })).toEqual({ ok: true, query: { bodyKind: 'work.post' } });
    expect(parseAgentMessagesQuery({ bodyKind: 'wake', kind: 'reply', limit: '5' })).toEqual({ ok: true, query: { bodyKind: 'wake', kind: 'reply', limit: 5 } });
    expect(parseAgentMessagesQuery({ bodyKind: 'has space' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ bodyKind: '' }).ok).toBe(false);
    expect(parseAgentMessagesQuery({ bodyKind: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('filters to the work.result receipts reporting that outcome', () => {
    const root = store();
    const result = (id: string, at: number, outcome: string, jobId = 'RQ-RES1') => post(root, at,
      { id, from: 'agent:worker-1', to: 'agent:leader',
        body: { kind: 'work.result', jobId, claimKey: `job:${jobId}`, queueId: 'peer-work-0123456789abcdef0123456789abcdef',
          receiptId: 'pw-0123456789abcdef0123456789abcdef', outcome, reason: 'done' } });
    result('r1', T0, 'failed');
    result('r2', T0 + 1_000, 'complete');
    // A job that failed then recovered keeps both receipts on the timeline:
    // the feed's --result sees only the newest, this read sees every one.
    result('r3', T0 + 2_000, 'failed', 'RQ-RES2');
    result('r4', T0 + 3_000, 'admitted');
    result('r5', T0 + 4_000, 'reserved');
    // Every other outcome-shaped body stays out: a work.release reports its
    // own released/completed vocabulary, a note's outcome field is not a
    // result receipt, and a work.result with no provable outcome never
    // matches — the match is the raw body's own kind-scoped field.
    post(root, T0 + 5_000, { id: 'rel1', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.release', claimKey: 'job:RQ-RES1', token: 'tok-1', outcome: 'released' } });
    post(root, T0 + 6_000, { id: 'rel2', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.release', claimKey: 'job:RQ-RES2', token: 'tok-2', outcome: 'completed' } });
    post(root, T0 + 7_000, { id: 'n1', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'note', text: 'failed again', outcome: 'failed' } });
    post(root, T0 + 8_000, { id: 'r6', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.result', jobId: 'RQ-RES3', claimKey: 'job:RQ-RES3',
        queueId: 'peer-work-0123456789abcdef0123456789abcdef', receiptId: 'pw-0123456789abcdef0123456789abcdef' } });
    post(root, T0 + 9_000, { id: 'r7', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.result', jobId: 'RQ-RES4', claimKey: 'job:RQ-RES4',
        queueId: 'peer-work-0123456789abcdef0123456789abcdef', receiptId: 'pw-0123456789abcdef0123456789abcdef', outcome: 'Failed' } });
    const hits = read(root, { result: 'failed' });
    expect(hits.messages.map(m => m.id)).toEqual(['r3', 'r1']);
    expect(hits.matched).toBe(2);
    expect(read(root, { result: 'complete' }).messages.map(m => m.id)).toEqual(['r2']);
    expect(read(root, { result: 'admitted' }).messages.map(m => m.id)).toEqual(['r4']);
    expect(read(root, { result: 'reserved' }).messages.map(m => m.id)).toEqual(['r5']);
    // --result composes with the other filters; matched counts only the rows
    // every filter accepts and limit caps the page, not the count.
    expect(read(root, { result: 'failed', job: 'RQ-RES2' }).messages.map(m => m.id)).toEqual(['r3']);
    expect(read(root, { result: 'failed', bodyKind: 'work.result', limit: 1 }))
      .toMatchObject({ matched: 2, messages: [{ id: 'r3' }] });
    expect(read(root, { result: 'failed', contains: 'missing' })).toMatchObject({ matched: 0, messages: [] });
  });

  it('parses --result against the work-result outcome enum and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ result: 'failed' })).toEqual({ ok: true, query: { result: 'failed' } });
    expect(parseAgentMessagesQuery({ result: 'complete', kind: 'reply', limit: '5' }))
      .toEqual({ ok: true, query: { result: 'complete', kind: 'reply', limit: 5 } });
    for (const bad of ['released', 'completed', 'Failed', 'has space', '']) {
      expect(parseAgentMessagesQuery({ result: bad }).ok).toBe(false);
    }
  });

  it('filters to the messages whose body declares a claim key overlapping --key', () => {
    const root = store();
    // A work.post announces every key it claims; the operation bodies carry
    // their own claimKey — the same declared-key read every other bus
    // read's key filter applies.
    post(root, T0, { id: 'wp1', from: 'agent:planner', to: 'agent:worker-1',
      body: { kind: 'work.post', jobId: 'RQ-KEY1', title: 'Parser fix', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**', 'queue:peer-work-abc', 'pr:ashlrai/phantom#42'] } });
    post(root, T0 + 1_000, { id: 'wc1', from: 'agent:worker-1', to: 'agent:planner',
      body: { kind: 'work.claim', claimKey: 'repo:ashlrai/phantom', token: 'tok-1' } });
    post(root, T0 + 2_000, { id: 'wr1', from: 'agent:worker-1', to: 'agent:planner',
      body: { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-1', outcome: 'released' } });
    post(root, T0 + 3_000, { id: 'wres1', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.result', jobId: 'RQ-KEY1', claimKey: 'pr:ashlrai/phantom#42', outcome: 'complete' } });
    // A repo-scoped query overlaps declared repo: and path: keys in that
    // repo — never queue:/pr: keys or another repo's claims.
    expect(read(root, { key: 'repo:ashlrai/phantom' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    // Repo names compare case-insensitively, the same verdict claim acquire applies.
    expect(read(root, { key: 'repo:Ashlrai/Phantom' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    // A path query overlaps a declared whole-repo key in that repo (the
    // repo claim covers every path under it) and a declared path glob
    // covering the query — the overlap rule is symmetric, so wc1's
    // repo:ashlrai/phantom claimKey matches too.
    expect(read(root, { key: 'path:ashlrai/phantom:src/core/**' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    expect(read(root, { key: 'path:ashlrai/phantom:docs/**' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    // Same-kind keys only otherwise: queue and pr queries never cross.
    expect(read(root, { key: 'queue:peer-work-abc' }).messages.map(m => m.id)).toEqual(['wr1', 'wp1']);
    expect(read(root, { key: 'pr:ashlrai/phantom#42' }).messages.map(m => m.id)).toEqual(['wres1', 'wp1']);
    // Bodies declaring no key — mail kinds and a work.post with an empty or
    // malformed claimKeys list — never match, and a key-shaped string inside
    // free text is not a declaration.
    post(root, T0 + 4_000, { id: 'n1', from: 'agent:planner', to: 'agent:worker-1',
      body: { kind: 'note', text: 'claim repo:ashlrai/phantom when free' } });
    post(root, T0 + 5_000, { id: 'wp2', from: 'agent:planner', to: 'agent:worker-2',
      body: { kind: 'work.post', jobId: 'RQ-KEY2', title: 'Other repo', repo: 'other/repo',
        claimKeys: ['repo:other/repo', 'not-a-key', 42] } });
    expect(read(root, { key: 'repo:ashlrai/phantom' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    expect(read(root, { key: 'repo:other/repo' }).messages.map(m => m.id)).toEqual(['wp2']);
    expect(read(root, { key: 'queue:never-claimed' })).toMatchObject({ matched: 0, messages: [] });
    // --key composes with the other filters; matched counts only the rows
    // every filter accepts and limit caps the page, not the count. wres1
    // names job RQ-KEY1 but declares a pr: key, so the repo query drops it;
    // wc1 resolves the same job through its claimKey's work.post join.
    expect(read(root, { key: 'repo:ashlrai/phantom', kind: 'handoff' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { key: 'repo:ashlrai/phantom', job: 'RQ-KEY1' }).messages.map(m => m.id)).toEqual(['wc1', 'wp1']);
    expect(read(root, { key: 'repo:ashlrai/phantom', job: 'RQ-KEY2' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { key: 'repo:ashlrai/phantom', limit: 1 }))
      .toMatchObject({ matched: 2, messages: [{ id: 'wc1' }] });
  });

  it('parses --key against the v2 claim-key grammar and refuses anything else', () => {
    expect(parseAgentMessagesQuery({ key: 'repo:ashlrai/phantom' })).toEqual({ ok: true, query: { key: 'repo:ashlrai/phantom' } });
    expect(parseAgentMessagesQuery({ key: 'path:ashlrai/phantom:src/**', kind: 'reply', limit: '5' }))
      .toEqual({ ok: true, query: { key: 'path:ashlrai/phantom:src/**', kind: 'reply', limit: 5 } });
    expect(parseAgentMessagesQuery({ key: 'queue:peer-work-abc' }).ok).toBe(true);
    expect(parseAgentMessagesQuery({ key: 'pr:ashlrai/phantom#42' }).ok).toBe(true);
    // A path glob may carry spaces and run past the printable-label bound —
    // the claim-key grammar, not the label grammar, validates this filter.
    expect(parseAgentMessagesQuery({ key: 'path:ashlrai/phantom:my dir/**' }).ok).toBe(true);
    for (const bad of ['', 'repo:', 'repo:not-a-repo', 'path:ashlrai/phantom:/abs', 'path:ashlrai/phantom:../x',
      'queue:', 'pr:ashlrai/phantom#0', 'has space', 'x'.repeat(300)]) {
      expect(parseAgentMessagesQuery({ key: bad }).ok).toBe(false);
    }
  });

  it('filters to the messages whose body provably scopes to --repo', () => {
    const root = store();
    // A work.post announces its own repo slug plus every key it claims; the
    // operation bodies name their repo through claimKey — the same
    // declared-scope read every other bus read's repo filter applies.
    post(root, T0, { id: 'wp1', from: 'agent:planner', to: 'agent:worker-1',
      body: { kind: 'work.post', jobId: 'RQ-REPO1', title: 'Parser fix', repo: 'Ashlrai/Phantom',
        claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**', 'queue:peer-work-abc', 'pr:ashlrai/phantom#42'] } });
    post(root, T0 + 1_000, { id: 'wc1', from: 'agent:worker-1', to: 'agent:planner',
      body: { kind: 'work.claim', claimKey: 'repo:ashlrai/phantom', token: 'tok-1' } });
    post(root, T0 + 2_000, { id: 'wr1', from: 'agent:worker-1', to: 'agent:planner',
      body: { kind: 'work.release', claimKey: 'queue:peer-work-abc', token: 'tok-1', outcome: 'released' } });
    post(root, T0 + 3_000, { id: 'wres1', from: 'agent:worker-1', to: 'agent:leader',
      body: { kind: 'work.result', jobId: 'RQ-REPO1', claimKey: 'path:ashlrai/phantom:src/core/**', outcome: 'complete' } });
    post(root, T0 + 4_000, { id: 'wp2', from: 'agent:planner', to: 'agent:worker-2',
      body: { kind: 'work.post', jobId: 'RQ-REPO2', title: 'Other repo', repo: 'other/repo',
        claimKeys: ['repo:other/repo', 'not-a-key', 42] } });
    // Bodies naming no repo — mail kinds and free text — never match.
    post(root, T0 + 5_000, { id: 'n1', from: 'agent:planner', to: 'agent:worker-1',
      body: { kind: 'note', text: 'repo ashlrai/phantom when free' } });
    // The work.post body's own repo slug matches case-insensitively and its
    // repo:/path:/pr: claim keys scope to the same repo — wr1's queue: key
    // names no repo and never matches, wp2 and n1 carry no ashlrai/phantom
    // evidence.
    expect(read(root, { repo: 'ashlrai/phantom' }).messages.map(m => m.id)).toEqual(['wres1', 'wc1', 'wp1']);
    expect(read(root, { repo: 'other/repo' }).messages.map(m => m.id)).toEqual(['wp2']);
    expect(read(root, { repo: 'never/existed' })).toMatchObject({ matched: 0, messages: [] });
    // --repo composes with the other filters; matched counts only the rows
    // every filter accepts and limit caps the page, not the count.
    expect(read(root, { repo: 'ashlrai/phantom', job: 'RQ-REPO2' })).toMatchObject({ matched: 0, messages: [] });
    expect(read(root, { repo: 'ashlrai/phantom', job: 'RQ-REPO1' }).messages.map(m => m.id)).toEqual(['wres1', 'wc1', 'wp1']);
    expect(read(root, { repo: 'ashlrai/phantom', limit: 1 }))
      .toMatchObject({ matched: 3, messages: [{ id: 'wres1' }] });
  });

  it('parses --repo against the owner/name slug grammar, normalizing to lowercase', () => {
    expect(parseAgentMessagesQuery({ repo: 'ashlrai/phantom' })).toEqual({ ok: true, query: { repo: 'ashlrai/phantom' } });
    // The parser normalizes to the lowercase key busBodyRepoMatch compares —
    // the same busWorkFeedRepoKey verdict the work feed's --repo applies.
    expect(parseAgentMessagesQuery({ repo: 'Ashlrai/Phantom', kind: 'reply', limit: '5' }))
      .toEqual({ ok: true, query: { repo: 'ashlrai/phantom', kind: 'reply', limit: 5 } });
    for (const bad of ['', 'repo:', 'repo:not-a-repo', 'ashlrai', 'ashlrai/phantom/extra',
      'has space', '/phantom', 'ashlrai/', 'x'.repeat(300)]) {
      expect(parseAgentMessagesQuery({ repo: bad }).ok).toBe(false);
    }
  });

  it('serves the same read at GET /api/verse/agent-bus/messages', async () => {
    const calls: unknown[] = [];
    const api = createAgentBusApi({ messages: query => { calls.push(query); return { schema: 'agent-messages.v1', source: 'missing', messages: [], matched: 0, omitted: 0, skipped: 0 }; } });
    const ctx = { readSession: { expiresAt: Date.now() + 60_000 } } as never;
    const send = async (url: string) => {
      let status = 0, body = '';
      const res = { writeHead: (s: number) => { status = s; return res; }, setHeader: () => res, end: (b?: string) => { body = b ?? ''; }, statusCode: 0 } as never;
      const handled = await api(ctx, { url, headers: {} } as never, res, url.split('?')[0]!, 'GET');
      return { handled, status: status || (res as { statusCode: number }).statusCode, body };
    };
    const ok = await send('/api/verse/agent-bus/messages?since=1704067200000&before=1704153600000&agent=claude&kind=ask&priority=P0&job=RQ-JOB1&thread=t-1&channel=eng&topic=general&contains=parser%20fix&from=atlas&excludeFrom=grok&inReplyTo=m-1&id=m-2&bodyKind=work.post&result=failed&key=repo%3Aashlrai%2Fphantom&repo=Ashlrai%2FPhantom&limit=5');
    expect(ok.handled).toBe(true);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ schema: 'agent-messages.v1' });
    expect(calls).toEqual([{ kind: 'ask', priority: 'P0', job: 'RQ-JOB1', thread: 't-1', channel: 'eng', topic: 'general', contains: 'parser fix', since: 1704067200000, before: 1704153600000, agent: 'claude', limit: 5, from: 'atlas', excludeFrom: 'grok', inReplyTo: 'm-1', id: 'm-2', bodyKind: 'work.post', result: 'failed', key: 'repo:ashlrai/phantom', repo: 'ashlrai/phantom' }]);
    expect((await send('/api/verse/agent-bus/messages?limit=0')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?topic=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?kind=chatter')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?before=never')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?before=1h&before=2h')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?priority=urgent')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?job=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?thread=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?contains=')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?from=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?excludeFrom=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?inReplyTo=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?id=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?bodyKind=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?result=released')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?key=not-a-key')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?key=repo%3Aa%2Fb&key=repo%3Ac%2Fd')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?repo=has%20space')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?repo=a%2Fb&repo=c%2Fd')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?id=a&id=b')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?from=a&from=b')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?excludeFrom=a&excludeFrom=b')).status).toBe(400);
    expect((await send('/api/verse/agent-bus/messages?after=1')).status).toBe(400);
  });
});

describe('phm messages --frame', () => {
  it('prints the timeline as a bounded untrusted block and carries it as framed in JSON', async () => {
    const { cmdMessages } = await import('../src/cli/messages.js');
    const root = store();
    post(root, T0, { id: 'f1', from: 'agent:atlas', to: 'agent:nova', body: { kind: 'note', text: 'ship the parser fix' } });
    const options = { root, now: () => T0 + 60_000 };
    // --text prints the bare framed block; a bad cli is a usage error.
    const text: string[] = [], errs: string[] = [];
    expect(await cmdMessages(['--frame', 'claude', '--text'], t => text.push(t), t => errs.push(t), options)).toBe(0);
    const block = text.join('\n');
    expect(block).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(block).toContain('ship the parser fix');
    expect(block).toContain('END UNTRUSTED AGENT BUS TIMELINE');
    expect(block).not.toContain('"schema"');
    expect(await cmdMessages(['--frame', 'gemini'], () => {}, t => errs.push(t), options)).toBe(2);
    expect(await cmdMessages(['--frame'], () => {}, t => errs.push(t), options)).toBe(2);
    expect(await cmdMessages(['--frame', 'claude', '--frame', 'grok'], () => {}, t => errs.push(t), options)).toBe(2);
    // Default JSON output carries the block as `framed` beside the projection.
    const json: string[] = [];
    expect(await cmdMessages(['--frame', 'codex'], t => json.push(t), () => {}, options)).toBe(0);
    const parsed = JSON.parse(json.join('\n')) as { schema: string; framed: string };
    expect(parsed.schema).toBe('agent-messages.v1');
    expect(parsed.framed).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
    expect(parsed.framed).toContain('ship the parser fix');
    // A verified-missing store frames its own state line, never an invented page.
    const missing = store();
    const missingOut: string[] = [];
    expect(await cmdMessages(['--frame', 'claude', '--text'], t => missingOut.push(t), () => {}, { root: missing, now: () => T0 + 60_000 })).toBe(0);
    expect(missingOut.join('\n')).toContain('No agent messages.');
    expect(missingOut.join('\n')).toContain('BEGIN UNTRUSTED AGENT BUS TIMELINE');
  });
});
