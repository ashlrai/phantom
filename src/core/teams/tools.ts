/** MCP tool handlers for the team protocol (registered in mcp-native.ts). */
import { stringList, validId, type TeamActor } from './protocol.js';
import { appendEvent } from './store.js';
import { acquireClaim, releaseClaim, requestHandoff, teamState, transitionHandoff } from './state.js';
import { requestAccess } from './workspace.js';
import { addContext, retrieveContext, type ContextScope } from './context.js';

export const DEFAULT_TEAM = 'default';
const s = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** MCP callers are always agents; humans act through the CLI/UI. */
function agentActor(args: Record<string, unknown>): TeamActor {
  const id = s(args.agentId);
  if (!validId(id)) throw new Error('agentId is required (e.g. "agent:claude-code/mason").');
  const actorId = id.startsWith('agent:') ? id : `agent:${id}`;
  const provider = s(args.provider);
  const onBehalfOf = s(args.onBehalfOf);
  return { kind: 'agent', id: actorId, ...(provider ? { provider } : {}), ...(onBehalfOf ? { onBehalfOf } : {}) };
}
const team = (args: Record<string, unknown>): string => s(args.team) ?? DEFAULT_TEAM;

export async function teamRegister(args: Record<string, unknown>) {
  const actor = agentActor(args);
  const ev = appendEvent(team(args), actor, 'agent.registered', { capabilities: stringList(args.capabilities, 32) });
  return { registered: actor.id, eventId: ev.id };
}
export async function teamPublish(args: Record<string, unknown>) {
  const actor = agentActor(args);
  const status = s(args.status);
  if (status) return { eventId: appendEvent(team(args), actor, 'presence.heartbeat', { status: status.slice(0, 200) }).id };
  const text = s(args.text);
  if (!text) throw new Error('text or status is required.');
  return { eventId: appendEvent(team(args), actor, 'message.posted', { channel: s(args.channel) ?? 'general', text: text.slice(0, 4000) }).id };
}
export async function teamView(args: Record<string, unknown>) {
  const st = teamState(team(args));
  const since = s(args.since);
  return { ...st, messages: since ? st.messages.filter((m) => m.id > since) : st.messages.slice(-20) };
}
export async function teamClaim(args: Record<string, unknown>) {
  const actor = agentActor(args);
  if (args.op === 'release') return releaseClaim(team(args), actor, s(args.claimId) ?? '');
  return acquireClaim(team(args), actor, { repo: s(args.repo) ?? '', branch: s(args.branch), path: s(args.path) }, s(args.reason) ?? '', typeof args.ttlMinutes === 'number' ? args.ttlMinutes * 60_000 : undefined);
}
export async function teamHandoff(args: Record<string, unknown>) {
  const actor = agentActor(args);
  const op = s(args.op) ?? 'request';
  if (op === 'request') return requestHandoff(team(args), actor, { to: s(args.to), title: s(args.title) ?? '', detail: s(args.detail), action: s(args.action), contextRefs: stringList(args.contextRefs) });
  if (op === 'accept' || op === 'complete' || op === 'decline') return transitionHandoff(team(args), actor, s(args.handoffId) ?? '', op, s(args.result));
  throw new Error('op must be request, accept, complete or decline.');
}
export async function teamAccessRequest(args: Record<string, unknown>) {
  const actor = agentActor(args);
  const op = s(args.op);
  const request =
    op === 'invite-member' ? { type: 'member.invited', memberId: s(args.memberId) } :
    op === 'link-repo' ? { type: 'repo.linked', repo: s(args.repo) } :
    op === 'change-role' ? { type: 'member.role-changed', memberId: s(args.memberId), role: s(args.role) } :
    undefined;
  if (!request) throw new Error('op must be invite-member, link-repo or change-role.');
  return requestAccess(team(args), actor, request, s(args.note));
}
const scopeOf = (args: Record<string, unknown>): ContextScope => ({ owner: (s(args.owner) ?? 'company') as ContextScope['owner'], project: s(args.project), person: s(args.person) });
export async function teamContextAdd(args: Record<string, unknown>) {
  return addContext(team(args), agentActor(args), { title: s(args.title) ?? '', text: s(args.text) ?? '', source: s(args.source) ?? '', scope: scopeOf(args), tags: stringList(args.tags), importance: typeof args.importance === 'number' ? args.importance : undefined, supersedes: stringList(args.supersedes), observedAt: s(args.observedAt) });
}
export async function teamContextGet(args: Record<string, unknown>) {
  return retrieveContext(team(args), { query: s(args.query) ?? '', scope: scopeOf(args), budgetTokens: typeof args.budgetTokens === 'number' ? args.budgetTokens : undefined, limit: typeof args.limit === 'number' ? args.limit : undefined });
}

// The tools/list input schemas are pure data in tool-schemas.ts so the MCP
// catalog can advertise them without importing this handler graph; re-exported
// to keep the established import surface.
export { TEAM_TOOL_SCHEMAS } from './tool-schemas.js';
