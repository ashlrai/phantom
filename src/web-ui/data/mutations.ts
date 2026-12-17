/**
 * data/mutations.ts — every mutating call the foundation ships with, each
 * wrapped so it (a) pulls the held mutation token from auth-store instead
 * of asking every call site to thread it through, (b) touches the hold on
 * success so a burst of approvals doesn't idle-expire mid-session, and
 * (c) invalidates whatever cache keys the mutation obviously affects so
 * views update without waiting for the next SSE tick.
 *
 * Routes mirror the mutating surface documented at the top of
 * src/core/web/api.ts. Every one of these 404s (not 401/403) when the
 * server was started without --allow-dispatch — apiPost maps that code-less
 * 404 to DispatchDisabledError (a 404 carrying a `code` stays an ApiError).
 */
import type { CreateBotRequest, CreateBotResult } from '../../core/agents/bot-templates.js';
import type { OnboardLocalModelsResult } from '../../core/onboard.js';
import { emitAgentDecision } from './agent-decisions.js';
import { apiPost } from './client.js';
import { getMutationToken, touchMutationHold } from './auth-store.js';
import { invalidate, invalidatePrefix } from './cache.js';

class MissingMutationTokenError extends Error {
  constructor() {
    super('No mutation token held for this session yet.');
    this.name = 'MissingMutationTokenError';
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const token = getMutationToken();
  if (!token) throw new MissingMutationTokenError();
  const result = await apiPost<T>(path, body, token);
  touchMutationHold();
  return result;
}

export async function pauseFleet(): Promise<void> {
  await post('/api/fleet/pause', {});
  invalidate('dashboard-snapshot');
  invalidate('control-snapshot');
  invalidate('fleet');
  invalidate('fleet-activity');
}

export async function resumeFleet(): Promise<void> {
  await post('/api/fleet/resume', {});
  invalidate('dashboard-snapshot');
  invalidate('control-snapshot');
  invalidate('fleet');
  invalidate('fleet-activity');
}

function invalidateProposalViews(id: string): void {
  invalidate('inbox');
  invalidate('dashboard-snapshot');
  invalidate(`proposal-detail-${id}`);
  invalidatePrefix('inbox-list:');
}

export async function approveProposal(id: string): Promise<void> {
  await post(`/api/inbox/${encodeURIComponent(id)}/approve`, {});
  emitAgentDecision(id, 'approve');
  invalidateProposalViews(id);
}

export async function rejectProposal(id: string): Promise<void> {
  await post(`/api/inbox/${encodeURIComponent(id)}/reject`, {});
  emitAgentDecision(id, 'deny');
  invalidateProposalViews(id);
}

export async function decideApprovalRequest(id: string, revision: string, decision: 'approve' | 'deny'): Promise<void> {
  await post(`/api/inbox/${encodeURIComponent(id)}/decision`, { revision, decision });
  invalidateProposalViews(id);
  // The decided proposal leaves the pending-approvals section too.
  invalidate('approvals');
}

/** Posts the decision only. The server derives the actor from the authenticated principal and never reads one from this body. */
export async function decideTeamApproval(id: string, decision: 'approve' | 'deny', team?: string): Promise<void> {
  await post(`/api/approvals/team/${encodeURIComponent(id)}/decision`, team ? { decision, team } : { decision });
  invalidate('approvals');
}

export interface OpenTargetRequest {
  path: string;
  target: 'editor' | 'finder';
}

export async function openTarget(req: OpenTargetRequest): Promise<void> {
  await post('/api/open', req);
}

/** RQ-ONB-2: persist a Connect plan-tier pick; null clears it. */
export async function setResourcePlanTier(resourceId: string, planTier: string | null): Promise<void> {
  await post('/api/onboard/plan-tier', { resourceId, planTier });
}

export async function setOnboardLocalModels(enabled: boolean): Promise<void> {
  await post<Extract<OnboardLocalModelsResult, { ok: true }>>('/api/onboard/local-models', { enabled });
}

/** RQ-ONB-7: toggle a scheduled agent on this computer via the automations route. */
export async function setScheduledAgentEnabled(id: string, enabled: boolean): Promise<void> {
  await post(`/api/verse/automations/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, {});
  invalidate('verse-automations');
}

/** Create a bot from a template. Crons arrive disabled; nothing is sent or dispatched. */
export async function createBotFromTemplate(request: CreateBotRequest): Promise<CreateBotResult> {
  const result = await post<CreateBotResult>('/api/bots', request);
  invalidate('bots');
  return result;
}
