import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireClaim, addContext, appendEvent, claimsOverlap, decideApproval, foldTeam, importEvents,
  readEvents, releaseClaim, requestHandoff, retrieveContext, teamState, transitionHandoff, type TeamActor,
} from '../src/core/teams/index.js';
import { localHumanActor, ownerConfigPath } from '../src/core/teams/index.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { callNativeTool } from '../src/core/mcp-native.js';
import * as privateStorage from '../src/core/util/private-storage.js';
import { ensurePrivateDirectory } from '../src/core/verse/preferences.js';

const mason: TeamActor = { kind: 'human', id: 'human:mason' };
const evan: TeamActor = { kind: 'human', id: 'human:evan' };
const grok: TeamActor = { kind: 'agent', id: 'agent:grok-bot/mason', provider: 'grok-bot', onBehalfOf: 'human:mason' };
const codex: TeamActor = { kind: 'agent', id: 'agent:codex/acct-2', provider: 'codex' };
const T = 'ashlr';
function pinOwner(human: string) { const p = ownerConfigPath(); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify({ human })); }
const AGENT_MARKERS = ['PHM_AGENT_ID','ASHLR_AGENT_ID','ASHLR_AGENT','CLAUDECODE','CLAUDE_CODE_ENTRYPOINT','CODEX_SANDBOX','CODEX_THREAD_ID','CODEX_SESSION_ID','GROK_BOT_AGENT','CURSOR_AGENT','ASHLR_IN_DAEMON','ASHLR_IN_SWARM','AI_AGENT','CODEX_SANDBOX_NETWORK_DISABLED'];
const saved: Record<string, string | undefined> = {};
let home: string; let prev: string | undefined;

beforeEach(() => { prev = process.env['ASHLR_HOME']; home = mkdtempSync(join(tmpdir(), 'phm-teams-')); process.env['ASHLR_HOME'] = home; for (const k of AGENT_MARKERS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { if (prev === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = prev; rmSync(home, { recursive: true, force: true }); for (const k of AGENT_MARKERS) if (saved[k] !== undefined) process.env[k] = saved[k]; });

describe('team protocol', () => {
  it('claim overlap semantics', () => {
    expect(claimsOverlap({ repo: 'a/b' }, { repo: 'a/b', branch: 'x' })).toBe(true);
    expect(claimsOverlap({ repo: 'a/b', branch: 'x' }, { repo: 'a/b', branch: 'y' })).toBe(false);
    expect(claimsOverlap({ repo: 'a/b', path: 'src' }, { repo: 'a/b', path: 'src/x.ts' })).toBe(true);
    expect(claimsOverlap({ repo: 'a/b', path: 'src' }, { repo: 'a/b', path: 'docs' })).toBe(false);
    expect(claimsOverlap({ repo: 'a/b' }, { repo: 'a/c' })).toBe(false);
    // `.` segments and empty segments name the same files on disk.
    expect(claimsOverlap({ repo: 'a/b', path: 'src/./x' }, { repo: 'a/b', path: 'src/x' })).toBe(true);
    expect(claimsOverlap({ repo: 'a/b', path: 'src//x' }, { repo: 'a/b', path: 'src/x' })).toBe(true);
    expect(claimsOverlap({ repo: 'a/b', path: 'src/./x' }, { repo: 'a/b', path: 'src/y' })).toBe(false);
  });

  it('first human is owner; presence and messages fold', () => {
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, evan, 'member.joined', {});
    appendEvent(T, grok, 'agent.registered', { capabilities: ['email', 'research'] });
    appendEvent(T, grok, 'message.posted', { text: 'Wave 11 sent' });
    const st = teamState(T);
    expect(st.members.find((m) => m.id === mason.id)?.role).toBe('owner');
    expect(st.members.find((m) => m.id === evan.id)?.role).toBe('member');
    expect(st.members.find((m) => m.id === grok.id)).toMatchObject({ role: 'agent', online: true, capabilities: ['email', 'research'] });
    expect(st.messages.at(-1)?.text).toBe('Wave 11 sent');
  });

  it('members cannot self-promote', () => {
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, evan, 'member.joined', { role: 'owner' });
    expect(teamState(T).members.find((m) => m.id === evan.id)?.role).toBe('member');
  });

  it('reserves ownership for the first human after agents have registered and requested approval', () => {
    pinOwner('mason');
    appendEvent(T, codex, 'agent.registered', {});
    appendEvent(T, grok, 'member.joined', { role: 'owner' });
    const h = requestHandoff(T, codex, { title: 'Synthetic release', action: 'release' }) as { approvalId: string };
    expect(teamState(T).members.every(member => member.role === 'agent')).toBe(true);
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, evan, 'member.joined', { role: 'owner' });
    expect(teamState(T).members.find(member => member.id === mason.id)?.role).toBe('owner');
    expect(teamState(T).members.find(member => member.id === evan.id)?.role).toBe('member');
    expect(decideApproval(T, mason, h.approvalId, 'approve').state).toBe('approved');
  });

  it.each(AGENT_MARKERS)('refuses human approval from %s without changing the pending log', marker => {
    pinOwner('mason');
    appendEvent(T, mason, 'member.joined', {});
    const h = requestHandoff(T, codex, { title: 'Synthetic deployment', action: 'deploy' }) as { approvalId: string };
    const before = readEvents(T);
    const previous = process.env[marker];
    process.env[marker] = '1';
    try {
      expect(() => localHumanActor({ [marker]: '1' })).toThrow(/agent process/);
      expect(() => decideApproval(T, mason, h.approvalId, 'approve')).toThrow(/agent process/);
      expect(readEvents(T)).toEqual(before);
      expect(teamState(T).approvals[0]?.state).toBe('pending');
    } finally {
      if (previous === undefined) delete process.env[marker]; else process.env[marker] = previous;
    }
  });

  it('does not promote agents even when a human owner supplies a role event', () => {
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, grok, 'agent.registered', {});
    appendEvent(T, mason, 'member.joined', { memberId: grok.id, role: 'admin' });
    appendEvent(T, mason, 'member.joined', { memberId: codex.id, role: 'owner' });
    appendEvent(T, grok, 'member.joined', { role: 'owner' });
    expect(teamState(T).members.find(member => member.id === grok.id)?.role).toBe('agent');
    expect(teamState(T).members.find(member => member.id === codex.id)).toBeUndefined();
  });

  it('does not found ownership by changing the actor kind of an existing agent identity', () => {
    appendEvent(T, codex, 'agent.registered', {});
    appendEvent(T, { kind: 'human', id: codex.id }, 'member.joined', {});
    appendEvent(T, codex, 'member.joined', { memberId: evan.id, role: 'admin' });
    expect(teamState(T).members.find(member => member.id === codex.id)?.role).toBe('agent');
    expect(teamState(T).members.find(member => member.id === evan.id)).toBeUndefined();
    appendEvent(T, mason, 'member.joined', {});
    expect(teamState(T).members.find(member => member.id === mason.id)?.role).toBe('owner');
  });

  it('does not grant human roles through an agent event reusing an existing human owner identity', () => {
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, { kind: 'agent', id: mason.id }, 'member.joined', { memberId: evan.id, role: 'admin' });
    expect(teamState(T).members.find(member => member.id === evan.id)).toBeUndefined();
    appendEvent(T, mason, 'member.joined', { memberId: evan.id, role: 'admin' });
    expect(teamState(T).members.find(member => member.id === evan.id)?.role).toBe('admin');
  });

  it('claims prevent collisions and release', () => {
    const a = acquireClaim(T, codex, { repo: 'ashlrai/phantom', branch: 'feat/x' }, 'feature');
    expect(a.ok).toBe(true);
    expect(privateStorage.assurePrivateStoragePath(join(home, 'fleet', 'coordination'), 'directory',
      'inspect-existing', { anchorPath: join(home, 'fleet') }).ok).toBe(true);
    const b = acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'feat/x', path: 'src' }, 'docs');
    expect(b.ok).toBe(false);
    expect(acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'feat/y' }, 'other').ok).toBe(true);
    expect(() => releaseClaim(T, grok, (a as { claimId: string }).claimId)).toThrow(/holder/);
    expect(releaseClaim(T, codex, (a as { claimId: string }).claimId)).toEqual({
      released: (a as { claimId: string }).claimId,
    });
    expect(acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'feat/x' }, 'docs').ok).toBe(true);
  });

  it.each(['secure-created', 'inspect-existing'] as const)('fails closed on coordination %s refusal', mode => {
    const root = join(home, 'fleet');
    const directory = join(root, 'coordination');
    ensurePrivateDirectory(root);
    if (mode === 'inspect-existing') mkdirSync(directory, { mode: 0o700 });
    const assure = privateStorage.assurePrivateStoragePath;
    const check = vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((...args) =>
      args[0] === directory && args[2] === mode ? { ok: false, reason: 'dacl-not-protected' } : assure(...args));
    try {
      expect(() => acquireClaim(T, codex, { repo: 'ashlrai/phantom' }, 'refused')).toThrow('Claim store unavailable.');
      expect(check.mock.calls.filter(([path]) => path === directory).map(([, , operation]) => operation)).toEqual([mode]);
      expect(teamState(T).claims).toEqual([]);
      expect(readEvents(T).map(event => event.type)).toEqual(['claim.acquired', 'claim.released']);
      expect(existsSync(join(directory, 'claims.json'))).toBe(false);
    } finally { check.mockRestore(); }
  });

  it('wildcard team claim paths conflict through glob scope, not just literal prefix', () => {
    // The coordination table reads a team path as a glob on top of its prefix
    // coverage — `src/*` covers `src/foo` and everything beneath it — so the
    // event-log check must reach the same verdict a bus `path:` glob would.
    const a = acquireClaim(T, codex, { repo: 'ashlrai/phantom', branch: 'main', path: 'src/*' }, 'wildcard scope');
    expect(a.ok).toBe(true);
    const b = acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'main', path: 'src/foo/bar' }, 'nested path');
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.conflicts.map((c) => c.holder)).toContain(codex.id);
    // A different branch narrows the claim away before paths are compared.
    expect(acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'feat/x', path: 'src/foo/bar' }, 'other branch').ok).toBe(true);
    // Disjoint wildcard scopes still coordinate independently.
    expect(acquireClaim(T, grok, { repo: 'ashlrai/phantom', branch: 'main', path: 'docs/**' }, 'docs').ok).toBe(true);
  });

  it('releases an acquired team claim by its owner', () => {
    const claim = acquireClaim(T, codex, { repo: 'ashlrai/phantom', branch: 'feat/release' }, 'round-trip');
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error('Claim acquisition failed');
    expect(releaseClaim(T, codex, claim.claimId)).toEqual({ released: claim.claimId });
    expect(teamState(T).claims.some(row => row.id === claim.claimId)).toBe(false);
  });

  it('claims expire', () => {
    acquireClaim(T, codex, { repo: 'ashlrai/phantom' }, 'x', 60_000);
    expect(foldTeam(T, readEvents(T), Date.now() + 61_000).claims).toHaveLength(0);
  });

  it('plain handoff lifecycle', () => {
    const h = requestHandoff(T, grok, { to: codex.id, title: 'Fix SEO job' });
    expect(h.state).toBe('open');
    expect(() => transitionHandoff(T, grok, h.handoffId, 'accept')).toThrow();
    transitionHandoff(T, codex, h.handoffId, 'accept');
    expect(transitionHandoff(T, codex, h.handoffId, 'complete', 'PR #700').state).toBe('completed');
  });

  it('consequential handoffs need human owner approval; agents and members cannot approve', () => {
    pinOwner('mason');
    appendEvent(T, mason, 'member.joined', {});
    appendEvent(T, evan, 'member.joined', {});
    const h = requestHandoff(T, codex, { title: 'Release 3.30', action: 'release' }) as { handoffId: string; approvalId: string; state: string };
    expect(h.state).toBe('awaiting-approval');
    expect(() => transitionHandoff(T, grok, h.handoffId, 'accept')).toThrow(/approval/);
    expect(() => decideApproval(T, grok, h.approvalId, 'approve')).toThrow(/human-presence-required/);
    expect(() => decideApproval(T, evan, h.approvalId, 'approve')).toThrow();
    expect(decideApproval(T, mason, h.approvalId, 'approve').state).toBe('approved');
    expect(transitionHandoff(T, grok, h.handoffId, 'accept').state).toBe('accepted');
  });

  it('approval identity is derived locally, never caller-supplied', () => {
    pinOwner('mason');
    appendEvent(T, mason, 'member.joined', {});
    const h = requestHandoff(T, codex, { title: 'Deploy', action: 'deploy' }) as { approvalId: string };
    // A caller claiming to be the owner from another identity is rejected.
    pinOwner('evan');
    expect(() => decideApproval(T, mason, h.approvalId, 'approve')).toThrow(/derived locally/);
    pinOwner('mason');
    // Agent processes cannot approve even when they present the owner's human id.
    expect(() => localHumanActor({ CODEX_THREAD_ID: 'x' })).toThrow(/agent process/);
    expect(() => localHumanActor({ CLAUDECODE: '1' })).toThrow(/agent process/);
    expect(() => decideApproval(T, { kind: 'human', id: 'agent:codex/acct-2' }, h.approvalId, 'approve')).toThrow(/humans/);
    expect(localHumanActor({}).id).toBe('human:mason');
    expect(decideApproval(T, mason, h.approvalId, 'approve').state).toBe('approved');
  });

  it('refuses secrets anywhere in the log', () => {
    expect(() => appendEvent(T, grok, 'message.posted', { text: 'key sk-ant-api03-' + 'a'.repeat(90) })).toThrow(/Phantom Secrets/);
    expect(() => appendEvent(T, grok, 'message.posted', { text: 'token ghp_' + 'A1b2C3d4E5'.repeat(4) })).toThrow();
    expect(appendEvent(T, grok, 'message.posted', { text: 'use phm_OPENAI_API_KEY' }).id).toBeTruthy();
    expect(readEvents(T)).toHaveLength(1);
  });

  it('sync import is idempotent and team-scoped', () => {
    appendEvent(T, mason, 'member.joined', {});
    const evs = readEvents(T);
    expect(importEvents('peer', evs)).toBe(0);
    expect(importEvents(T, evs)).toBe(0);
    const foreign = { ...evs[0]!, id: 'zzzz-1', team: 'peer' };
    expect(importEvents('peer', [foreign, foreign])).toBe(1);
  });
});

describe('shared context', () => {
  const add = (owner: string, title: string, text: string, project?: string) =>
    addContext(T, grok, { title, text, source: 'test://' + title, scope: { owner: owner as 'company', project } });

  it('scopes never leak across clients or out of personal', () => {
    add('client:warren', 'Warren bid', 'The Warren County bid needs a Virginia certificate of good standing.');
    add('client:acme', 'Acme deploy', 'Acme deploys with Vercel and a certificate pinning step.');
    add('personal', 'Mason notes', 'Personal certificate renewal reminder.');
    add('company', 'Phantom release', 'Phantom releases go through the signed release pipeline.');
    const w = retrieveContext(T, { query: 'certificate', scope: { owner: 'client:warren' } });
    expect(w.items.map((i) => i.title)).toEqual(['Warren bid']);
    const c = retrieveContext(T, { query: 'certificate release', scope: { owner: 'company' } });
    expect(c.items.map((i) => i.title)).toEqual(['Phantom release']);
    expect(retrieveContext(T, { query: 'certificate', scope: { owner: 'personal' } }).items.map((i) => i.title)).toContain('Mason notes');
  });

  it('compresses under budget with provenance and dedupe', () => {
    const filler = Array.from({ length: 200 }, (_, i) => `Unrelated sentence number ${i} about weather.`).join(' ');
    add('company', 'Claims design', `Claims are leases on repos. ${filler} Claims expire after a TTL. Claims are leases on repos.`);
    const pack = retrieveContext(T, { query: 'claims leases ttl', scope: { owner: 'company' }, budgetTokens: 120 });
    expect(pack.usedTokens).toBeLessThanOrEqual(120);
    expect(pack.items[0]!.source).toBe('test://Claims design');
    expect(pack.items[0]!.excerpt).toContain('Claims expire after a TTL.');
    expect(pack.items[0]!.excerpt.match(/leases on repos/g)).toHaveLength(1);
    expect(pack.compressionRatio).toBeLessThan(0.2);
  });

  it('rejects context without provenance or with secrets', () => {
    expect(() => addContext(T, grok, { title: 'x', text: 'y', source: '', scope: { owner: 'company' } })).toThrow(/provenance/);
    expect(() => add('company', 'leak', 'AWS AKIAIOSFODNN7EXAMPLE secret')).toThrow();
  });
});

describe('MCP team tools', () => {
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callNativeTool(name, args);
    return { err: r.isError === true, body: r.content[0]!.text };
  };
  it('end to end: register, claim, handoff, context, view', async () => {
    expect((await call('phm_team_register', { agentId: 'grok-bot/mason', provider: 'grok-bot', capabilities: ['email'] })).err).toBe(false);
    expect((await call('phm_team_register', { agentId: 'codex/acct-2', provider: 'codex' })).err).toBe(false);
    expect(JSON.parse((await call('phm_team_claim', { agentId: 'codex/acct-2', repo: 'ashlrai/phantom', branch: 'teams' })).body).ok).toBe(true);
    expect(JSON.parse((await call('phm_team_claim', { agentId: 'grok-bot/mason', repo: 'ashlrai/phantom' })).body).ok).toBe(false);
    const h = JSON.parse((await call('phm_team_handoff', { agentId: 'grok-bot/mason', to: 'agent:codex/acct-2', title: 'Write tests' })).body);
    expect((await call('phm_team_handoff', { agentId: 'codex/acct-2', op: 'accept', handoffId: h.handoffId })).err).toBe(false);
    const rel = JSON.parse((await call('phm_team_handoff', { agentId: 'codex/acct-2', title: 'Ship', action: 'release' })).body);
    expect(rel.state).toBe('awaiting-approval');
    expect((await call('phm_team_context_add', { agentId: 'grok-bot/mason', title: 'Bus', text: 'The team bus is an append-only log.', source: 'docs/architecture/teams.md', owner: 'company' })).err).toBe(false);
    expect(JSON.parse((await call('phm_team_context_get', { query: 'bus log', owner: 'company' })).body).items).toHaveLength(1);
    const view = JSON.parse((await call('phm_team_view', {})).body);
    expect(view.members).toHaveLength(2);
    expect(view.claims).toHaveLength(1);
    expect(view.approvals[0].state).toBe('pending');
    expect((await call('phm_team_publish', { agentId: 'bad id with spaces', text: 'x' })).err).toBe(true);
  });
});

describe('phm team CLI', () => {
  it.each(AGENT_MARKERS)('refuses joining from %s before appending a member event', async marker => {
    pinOwner('mason');
    const { cmdTeam } = await import('../src/cli/team.js');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.env[marker];
    process.env[marker] = '1';
    try {
      expect(await cmdTeam(['join', '--as', 'mason'])).toBe(1);
      expect(readEvents('default')).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env[marker]; else process.env[marker] = previous;
      error.mockRestore();
    }
  });

  it('joins as the actual local human after MCP registration, ignoring claimed identities', async () => {
    pinOwner('mason');
    const { cmdTeam } = await import('../src/cli/team.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.env.PHM_TEAM_USER;
    process.env.PHM_TEAM_USER = 'claimed-owner';
    try {
      await callNativeTool('phm_team_register', { agentId: 'synthetic-codex' });
      expect(await cmdTeam(['join', '--as', 'another-claimed-owner'])).toBe(0);
      expect(teamState('default').members.map(member => [member.id, member.role])).toEqual([
        ['agent:synthetic-codex', 'agent'], ['human:mason', 'owner'],
      ]);
    } finally {
      if (previous === undefined) delete process.env.PHM_TEAM_USER; else process.env.PHM_TEAM_USER = previous;
      log.mockRestore(); err.mockRestore();
    }
  });

  it('keeps earlier claimed identities as members until the actual local human joins', async () => {
    pinOwner('mason');
    const { cmdTeam } = await import('../src/cli/team.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdTeam(['say', 'Synthetic note', '--as', 'claimed-owner'])).toBe(0);
      expect(await cmdTeam(['claim', 'synthetic/repo', '--as', 'claimed-owner'])).toBe(0);
      expect(teamState('default').members[0]?.role).toBe('member');
      expect(await cmdTeam(['join', '--as', 'claimed-owner'])).toBe(0);
      expect(teamState('default').members.map(member => [member.id, member.role])).toEqual([
        ['human:claimed-owner', 'member'], ['human:mason', 'owner'],
      ]);
    } finally { log.mockRestore(); }
  });

  it('join, claim conflict, approve', async () => {
    pinOwner('mason');
    const { cmdTeam } = await import('../src/cli/team.js');
    const log = console.log; const err = console.error; console.log = () => {}; console.error = () => {};
    try {
      expect(await cmdTeam(['join', '--as', 'mason'])).toBe(0);
      expect(await cmdTeam(['claim', 'ashlrai/phantom', '--branch', 'x', '--as', 'mason'])).toBe(0);
      expect(await cmdTeam(['claim', 'ashlrai/phantom', '--as', 'evan'])).toBe(1);
      const h = requestHandoff('default', codex, { title: 'deploy site', action: 'deploy' }) as { approvalId: string };
      // --as cannot impersonate the owner: the approver is the locally pinned owner.
      pinOwner('evan');
      expect(await cmdTeam(['approve', h.approvalId, '--as', 'mason'])).toBe(1);
      expect(teamState('default').approvals[0]!.state).toBe('pending');
      pinOwner('mason');
      expect(await cmdTeam(['approve', h.approvalId, '--as', 'evan'])).toBe(0);
      expect(teamState('default').approvals[0]!.decidedBy).toBe('human:mason');
      expect(teamState('default').approvals[0]!.state).toBe('approved');
      expect(await cmdTeam(['bogus'])).toBe(2);
    } finally { console.log = log; console.error = err; }
  });
});
