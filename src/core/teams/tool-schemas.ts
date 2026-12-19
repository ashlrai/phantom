/**
 * tools/list input schemas for the team protocol tools — pure data so the MCP
 * catalog can advertise them without importing the team store/state graph
 * (teams/tools.ts carries the handlers). CONSEQUENTIAL_ACTIONS is the only
 * shared token, from the dependency-free protocol module.
 */
import { CONSEQUENTIAL_ACTIONS } from './protocol.js';

const ID = { type: 'string', description: 'Your stable agent id, e.g. "grok-bot/mason" or "codex/acct-2".' };
const TEAM = { type: 'string', description: 'Team id (default "default").' };
const SCOPE = {
  owner: { type: 'string', description: 'personal | company | client:<name> (Locus owner scope). Client context never crosses clients.' },
  project: { type: 'string' }, person: { type: 'string' },
};
export const TEAM_TOOL_SCHEMAS = {
  phm_team_register: { type: 'object', properties: { team: TEAM, agentId: ID, provider: { type: 'string' }, onBehalfOf: { type: 'string' }, capabilities: { type: 'array', items: { type: 'string' } } }, required: ['agentId'], additionalProperties: false },
  phm_team_publish: { type: 'object', properties: { team: TEAM, agentId: ID, channel: { type: 'string' }, text: { type: 'string' }, status: { type: 'string', description: 'Presence/status heartbeat instead of a message.' } }, required: ['agentId'], additionalProperties: false },
  phm_team_view: { type: 'object', properties: { team: TEAM, since: { type: 'string', description: 'Only messages after this event id.' } }, additionalProperties: false },
  phm_team_claim: { type: 'object', properties: { team: TEAM, agentId: ID, op: { type: 'string', enum: ['acquire', 'release'] }, repo: { type: 'string', description: 'owner/name' }, branch: { type: 'string' }, path: { type: 'string' }, reason: { type: 'string' }, ttlMinutes: { type: 'number', description: 'Lease length in minutes, clamped to 1..1440 (default 120).' }, claimId: { type: 'string' } }, required: ['agentId'], additionalProperties: false },
  phm_team_handoff: { type: 'object', properties: { team: TEAM, agentId: ID, op: { type: 'string', enum: ['request', 'accept', 'complete', 'decline'] }, to: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' }, action: { type: 'string', enum: [...CONSEQUENTIAL_ACTIONS], description: 'Set for consequential work; a human owner/admin must approve before anyone can accept.' }, contextRefs: { type: 'array', items: { type: 'string' } }, handoffId: { type: 'string' }, result: { type: 'string' } }, required: ['agentId'], additionalProperties: false },
  phm_team_access_request: { type: 'object', properties: { team: TEAM, agentId: ID, provider: { type: 'string' }, onBehalfOf: { type: 'string' }, op: { type: 'string', enum: ['invite-member', 'link-repo', 'change-role'], description: 'Workspace access change to request.' }, memberId: { type: 'string', description: 'human:<name>. Required for invite-member and change-role.' }, role: { type: 'string', enum: ['admin', 'member'], description: 'Required for change-role.' }, repo: { type: 'string', description: 'owner/name. Required for link-repo.' }, note: { type: 'string', description: 'Short justification for the human approver (task ref, reason); max 500 chars.' } }, required: ['agentId', 'op'], additionalProperties: false },
  phm_team_context_add: { type: 'object', properties: { team: TEAM, agentId: ID, title: { type: 'string' }, text: { type: 'string' }, source: { type: 'string', description: 'Provenance: URL, path@sha, PR, or thread id.' }, tags: { type: 'array', items: { type: 'string' } }, importance: { type: 'number', description: '0..1, default 0.5' }, supersedes: { type: 'array', items: { type: 'string' }, description: 'Context ids this evidence replaces (stale facts are dropped).' }, observedAt: { type: 'string', description: 'When the evidence was observed (ISO); drives recency decay.' }, ...SCOPE }, required: ['agentId', 'title', 'text', 'source', 'owner'], additionalProperties: false },
  phm_team_context_get: { type: 'object', properties: { team: TEAM, query: { type: 'string' }, budgetTokens: { type: 'number' }, limit: { type: 'number' }, ...SCOPE }, required: ['query', 'owner'], additionalProperties: false },
} as const;
