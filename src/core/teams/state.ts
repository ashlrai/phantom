/**
 * Pure fold over the team log + the guarded operations (claims, handoffs,
 * approvals) that need a consistent read-then-append under the team lock.
 */
import {
  CONSEQUENTIAL_ACTIONS, REPO_NAME_RE, isAdminRole, isHumanRole,
  parseAccessRequestAction, stringList, validId,
  type AccessRequestAction, type ClaimTarget, type ConsequentialAction, type TeamActor, type TeamEvent, type TeamRole,
} from './protocol.js';
import { appendUnlocked, findTeamClaimEvent, readEvents, withTeamLock } from './store.js';
import { acquireCoordination, releaseCoordinationBySource, teamClaimKey, teamTargetsOverlap } from '../agents/claim-store.js';

export const PRESENCE_WINDOW_MS = 5 * 60_000;
const DEFAULT_CLAIM_TTL_MS = 2 * 60 * 60_000;

export interface Member { id: string; kind: TeamActor['kind']; role: TeamRole; provider?: string; onBehalfOf?: string; capabilities: string[]; lastSeen: string; online: boolean; status?: string }
export interface Claim { id: string; target: ClaimTarget; holder: string; reason: string; acquiredAt: string; expiresAt: string }
export type HandoffState = 'awaiting-approval' | 'open' | 'accepted' | 'completed' | 'declined';
export interface Handoff { id: string; from: string; to: string | null; title: string; detail: string; action: ConsequentialAction | null; contextRefs: string[]; state: HandoffState; approvalId: string | null; assignee: string | null; result: string | null; updatedAt: string }
export interface Approval { id: string; handoffId: string | null; action: ConsequentialAction | null; access: AccessRequestAction | null; note: string | null; requestedBy: string; state: 'pending' | 'approved' | 'denied'; decidedBy: string | null }
export interface TeamState { team: string; repos: string[]; members: Member[]; claims: Claim[]; handoffs: Handoff[]; approvals: Approval[]; messages: { id: string; from: string; channel: string; text: string; ts: string }[]; eventCount: number }

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);

export function isHumanAdmin(member: Pick<Member, 'kind' | 'role'> | undefined): boolean {
  return member?.kind === 'human' && isAdminRole(member.role);
}

export function isTeamAdmin(members: readonly Member[], actorId: string): boolean {
  return isHumanAdmin(members.find((m) => m.id === actorId));
}

export function isOpenHandoff<T extends Pick<Handoff, 'state'>>(
  handoff: T,
): handoff is T & { state: 'awaiting-approval' | 'open' | 'accepted' } {
  return handoff.state !== 'completed' && handoff.state !== 'declined';
}

/** Access requests and consequential handoffs are human-required. Neither field means the decision may be recorded as an agent. */
export function approvalRequiresHuman(approval: Pick<Approval, 'action' | 'access'>): boolean {
  return approval.action !== null || approval.access !== null;
}

export function foldTeam(team: string, events: TeamEvent[], now = Date.now()): TeamState {
  const members = new Map<string, Member>();
  const repos = new Set<string>();
  const claims = new Map<string, Claim>();
  const handoffs = new Map<string, Handoff>();
  const approvals = new Map<string, Approval>();
  const messages: TeamState['messages'] = [];
  let foundingHumanJoined = false;
  /** Removed members stay removed (their later events are ignored) until an owner/admin re-invites them. */
  const removed = new Set<string>();
  const touch = (a: TeamActor, ts: string) => {
    const m = members.get(a.id);
    if (m) { m.lastSeen = ts; return m; }
    const created: Member = { id: a.id, kind: a.kind, role: a.kind === 'agent' ? 'agent' : 'member', provider: a.provider, onBehalfOf: a.onBehalfOf, capabilities: [], lastSeen: ts, online: false };
    members.set(a.id, created);
    return created;
  };
  for (const ev of events) {
    // Directory drafts cannot create membership or presence for their writer.
    if (ev.type === 'person.added' || ev.type === 'person.removed') continue;
    const p = ev.payload;
    if (removed.has(ev.actor.id)) continue;
    const m = touch(ev.actor, ev.ts);
    switch (ev.type) {
      case 'member.invited':
      case 'member.role-changed':
      case 'member.joined': {
        const target = str(p.memberId, ev.actor.id);
        const role = p.role as TeamRole | undefined;
        // Presence, claims and declared caller aliases cannot found ownership.
        // The CLI derives the joining human locally; raw logs retain their
        // documented same-OS-user trust boundary.
        if (ev.actor.kind === 'human' && m.kind === 'human' && target === ev.actor.id && ev.type === 'member.joined' && !foundingHumanJoined) {
          if (![...members.values()].some(isHumanAdmin)) m.role = 'owner';
          foundingHumanJoined = true;
        }
        const existing = members.get(target);
        const humanRole = isHumanRole(role);
        const humanRoleGrant = ev.actor.kind === 'human' && isHumanAdmin(m);
        if (existing?.kind === 'human' && humanRole && (ev.actor.id === target ? existing.role === role : humanRoleGrant)) existing.role = role;
        else if (!existing && target.startsWith('human:') && humanRole && humanRoleGrant) { removed.delete(target); members.set(target, { id: target, kind: 'human', role, capabilities: [], lastSeen: ev.ts, online: false }); }
        break;
      }
      case 'member.removed': {
        // Removal drains the node: its claims vanish and accepted handoffs reopen for someone else.
        const target = str(p.memberId);
        const victim = members.get(target);
        if (ev.actor.kind === 'human' && isAdminRole(m.role) && victim?.kind === 'human' && victim.role !== 'owner' && target !== ev.actor.id) {
          members.delete(target); removed.add(target);
          for (const c of [...claims.values()]) if (c.holder === target) claims.delete(c.id);
          for (const h of handoffs.values()) if (h.state === 'accepted' && h.assignee === target) { h.state = 'open'; h.assignee = null; h.updatedAt = ev.ts; }
        }
        break;
      }
      case 'repo.linked':
        if (ev.actor.kind === 'human' && isAdminRole(m.role) && REPO_NAME_RE.test(str(p.repo))) repos.add(str(p.repo));
        break;
      case 'agent.registered':
        m.capabilities = stringList(p.capabilities, 32);
        break;
      case 'presence.heartbeat': m.status = str(p.status) || undefined; break;
      case 'message.posted': messages.push({ id: ev.id, from: ev.actor.id, channel: str(p.channel, 'general'), text: str(p.text), ts: ev.ts }); break;
      case 'claim.acquired': claims.set(ev.id, { id: ev.id, target: p.target as ClaimTarget, holder: ev.actor.id, reason: str(p.reason), acquiredAt: ev.ts, expiresAt: str(p.expiresAt) }); break;
      case 'claim.released': { const c = claims.get(str(p.claimId)); if (c && (c.holder === ev.actor.id || isAdminRole(m.role))) claims.delete(c.id); break; }
      case 'handoff.requested': {
        const action = (CONSEQUENTIAL_ACTIONS as readonly string[]).includes(str(p.action)) ? p.action as ConsequentialAction : null;
        handoffs.set(ev.id, { id: ev.id, from: ev.actor.id, to: str(p.to) || null, title: str(p.title), detail: str(p.detail), action, contextRefs: stringList(p.contextRefs, 20), state: action ? 'awaiting-approval' : 'open', approvalId: null, assignee: null, result: null, updatedAt: ev.ts });
        break;
      }
      case 'approval.requested': {
        const h = handoffs.get(str(p.handoffId));
        if (h?.action) {
          // A consequential handoff stays human-required. An audience flag cannot downgrade it.
          approvals.set(ev.id, { id: ev.id, handoffId: h.id, action: h.action, access: null, note: null, requestedBy: ev.actor.id, state: 'pending', decidedBy: null });
          h.approvalId = ev.id;
        } else if (h && p['audience'] === 'agent') {
          // No workspace effect and no handoff transition. An agent principal may record the decision.
          approvals.set(ev.id, { id: ev.id, handoffId: h.id, action: null, access: null, note: null, requestedBy: ev.actor.id, state: 'pending', decidedBy: null });
        }
        break;
      }
      case 'access.requested': {
        // An agent-filed workspace mutation parked as a pending approval; the
        // human decision and the mutation it unlocks are separate later events.
        const access = parseAccessRequestAction(p.request);
        if (access) approvals.set(ev.id, { id: ev.id, handoffId: null, action: null, access, note: str(p.note) || null, requestedBy: ev.actor.id, state: 'pending', decidedBy: null });
        break;
      }
      case 'approval.decided': {
        const a = approvals.get(str(p.approvalId));
        const humanDecider = !!a && ev.actor.kind === 'human' && isHumanAdmin(m);
        // Agents record only approvals that are not human-required. They do not move the handoff.
        const agentDecider = !!a && ev.actor.kind === 'agent' && !approvalRequiresHuman(a);
        if (a && a.state === 'pending' && (humanDecider || agentDecider)) {
          a.state = p.decision === 'approve' ? 'approved' : 'denied';
          a.decidedBy = ev.actor.id;
          if (humanDecider) {
            const h = a.handoffId ? handoffs.get(a.handoffId) : undefined;
            if (h) { h.state = a.state === 'approved' ? 'open' : 'declined'; h.updatedAt = ev.ts; }
          }
        }
        break;
      }
      case 'handoff.accepted': { const h = handoffs.get(str(p.handoffId)); if (h?.state === 'open' && (!h.to || h.to === ev.actor.id)) { h.state = 'accepted'; h.assignee = ev.actor.id; h.updatedAt = ev.ts; } break; }
      case 'handoff.completed': { const h = handoffs.get(str(p.handoffId)); if (h?.state === 'accepted' && h.assignee === ev.actor.id) { h.state = 'completed'; h.result = str(p.result); h.updatedAt = ev.ts; } break; }
      case 'handoff.declined': { const h = handoffs.get(str(p.handoffId)); if (h && h.state !== 'completed' && (h.to === ev.actor.id || h.from === ev.actor.id)) { h.state = 'declined'; h.updatedAt = ev.ts; } break; }
      case 'context.added': break;
    }
  }
  for (const mem of members.values()) mem.online = now - Date.parse(mem.lastSeen) < PRESENCE_WINDOW_MS;
  for (const c of claims.values()) if (Date.parse(c.expiresAt) <= now) claims.delete(c.id);
  return { team, repos: [...repos], members: [...members.values()], claims: [...claims.values()], handoffs: [...handoffs.values()], approvals: [...approvals.values()], messages: messages.slice(-50), eventCount: events.length };
}

export function teamState(team: string): TeamState { return foldTeam(team, readEvents(team)); }

export function acquireClaim(team: string, actor: TeamActor, target: ClaimTarget, reason: string, ttlMs = DEFAULT_CLAIM_TTL_MS) {
  if (!target || typeof target.repo !== 'string' || !REPO_NAME_RE.test(target.repo)) throw new Error('target.repo must be owner/name.');
  const ttl = Math.min(Math.max(ttlMs, 60_000), 24 * 60 * 60_000);
  return withTeamLock(team, () => {
    const state = teamState(team);
    const conflicts = state.claims.filter((c) => c.holder !== actor.id && teamTargetsOverlap(c.target, target));
    if (conflicts.length) return { ok: false as const, conflicts };
    const now = Date.now();
    const expiresAt = new Date(now + ttl).toISOString();
    const narrowed = { repo: target.repo, ...(target.branch ? { branch: target.branch } : {}), ...(target.path ? { path: target.path } : {}) };
    const ev = appendUnlocked(team, actor, 'claim.acquired', { target: narrowed, reason, expiresAt });
    const gate = acquireCoordination({
      origin: 'team', key: teamClaimKey(narrowed), owner: actor.id, leaseMs: ttl, leaseUntil: Date.parse(expiresAt),
      sourceId: ev.id, teamTarget: narrowed, now,
    });
    if (gate.status === 'conflict') {
      appendUnlocked(team, actor, 'claim.released', { claimId: ev.id });
      return { ok: false as const, conflicts: [{ id: 'coordination', target: narrowed, holder: gate.holder.owner, reason: 'coordination', acquiredAt: new Date(now).toISOString(), expiresAt: new Date(gate.holder.leaseUntil).toISOString() }] };
    }
    if (gate.status !== 'acquired') {
      appendUnlocked(team, actor, 'claim.released', { claimId: ev.id });
      throw new Error('Claim store unavailable.');
    }
    return { ok: true as const, claimId: ev.id, expiresAt: ev.payload.expiresAt };
  });
}

export function releaseClaim(team: string, actor: TeamActor, claimId: string) {
  return withTeamLock(team, () => {
    const c = teamState(team).claims.find((x) => x.id === claimId);
    if (!c) throw new Error('No active claim with that id.');
    if (c.holder !== actor.id) throw new Error('Only the holder can release this claim.');
    const released = releaseCoordinationBySource({
      origin: 'team', sourceId: claimId, owner: c.holder,
    });
    if (released.status === 'unavailable') throw new Error('Claim store unavailable.');
    if (released.status === 'stale') throw new Error('Claim lease is no longer held.');
    appendUnlocked(team, actor, 'claim.released', { claimId });
    return { released: claimId };
  });
}

export type TeamClaimRelease =
  | { status: 'released'; team: string }
  | { status: 'settled'; team: string }
  | { status: 'missing' }
  | { status: 'stale' }
  | { status: 'unavailable' | 'invalid' };

/** Release a team claim addressed by its `claim.acquired` event id — the
 * value a coordination `origin:'team'` row carries as `sourceId` — for
 * callers (seat handoff apply) that hold the coordination view but not the
 * team name. Mirrors `releaseClaim` under the discovered team's lock — fold
 * holder check, coordination settle, then `claim.released` appended with
 * the original actor — while tolerating the already-gone cases `releaseClaim`
 * refuses: a claim the fold already dropped or a coordination row already
 * settled still answers 'settled' once the surviving half is cleaned, and
 * 'missing' means no team log holds the event, so the caller's
 * coordination-only release is the whole story. `owner` is the expected
 * holder on both stores; a disagreement answers 'stale', never a release. */
export function releaseClaimByEventId(input: {
  eventId: string; owner: string; root?: string; now?: number;
}): TeamClaimRelease {
  const found = findTeamClaimEvent(input.eventId);
  if (!found) return { status: 'missing' };
  return withTeamLock(found.team, () => {
    const held = teamState(found.team).claims.find((c) => c.id === input.eventId);
    if (held && held.holder !== input.owner) return { status: 'stale' };
    const released = releaseCoordinationBySource({
      root: input.root, origin: 'team', sourceId: input.eventId, owner: input.owner, now: input.now,
    });
    if (released.status === 'stale') return { status: 'stale' };
    if (released.status === 'unavailable' || released.status === 'invalid') return { status: released.status };
    if (held) appendUnlocked(found.team, found.event.actor, 'claim.released', { claimId: input.eventId });
    return { status: released.status === 'released' ? 'released' : 'settled', team: found.team };
  });
}

export function requestHandoff(team: string, actor: TeamActor, input: { to?: string; title: string; detail?: string; action?: string; contextRefs?: string[] }) {
  if (!input.title?.trim()) throw new Error('title is required.');
  if (input.to && !validId(input.to)) throw new Error('Invalid recipient id.');
  return withTeamLock(team, () => {
    const ev = appendUnlocked(team, actor, 'handoff.requested', { to: input.to ?? '', title: input.title.slice(0, 200), detail: (input.detail ?? '').slice(0, 4000), action: input.action ?? '', contextRefs: (input.contextRefs ?? []).slice(0, 20) });
    const h = teamState(team).handoffs.find((x) => x.id === ev.id)!;
    if (h.action) {
      const ap = appendUnlocked(team, actor, 'approval.requested', { handoffId: h.id });
      return { handoffId: h.id, state: 'awaiting-approval', approvalId: ap.id, note: `"${h.action}" needs a human owner/admin: phm team approve ${ap.id}` };
    }
    return { handoffId: h.id, state: h.state };
  });
}

export function transitionHandoff(team: string, actor: TeamActor, handoffId: string, op: 'accept' | 'complete' | 'decline', result?: string) {
  return withTeamLock(team, () => {
    const type = op === 'accept' ? 'handoff.accepted' : op === 'complete' ? 'handoff.completed' : 'handoff.declined';
    const before = teamState(team).handoffs.find((h) => h.id === handoffId);
    if (!before) throw new Error('Unknown handoff.');
    appendUnlocked(team, actor, type, { handoffId, ...(result ? { result: result.slice(0, 4000) } : {}) });
    const after = teamState(team).handoffs.find((h) => h.id === handoffId)!;
    if (after.state === before.state) throw new Error(`Cannot ${op} a handoff in state "${before.state}"${before.state === 'awaiting-approval' ? ' (needs human approval)' : ''}.`);
    return { handoffId, state: after.state };
  });
}
