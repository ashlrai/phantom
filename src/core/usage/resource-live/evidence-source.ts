/** Read-only adapter for validated, bounded operator evidence. */
import { z } from 'zod';
import { antigravityAccountBinding, ANTIGRAVITY_ACCOUNT_ENV, ANTIGRAVITY_RECEIPT_MAX_AGE_MS, ANTIGRAVITY_RECEIPT_WINDOW_MS } from './antigravity-account.js';
import type { ResourceLiveSource } from './source-types.js';
import { readResourceEvidenceFile } from './store.js';
import { RESOURCE_LIVE_STALE_MS } from './types.js';

const evidenceSchema = z.object({
  used: z.number().finite().nonnegative(),
  limit: z.number().finite().positive(),
  observed_at: z.string().datetime(),
  reset_at: z.string().datetime().nullable(),
  window_start: z.string().datetime().optional(),
  expires_at: z.string().datetime().optional(),
  account_binding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

export type EvidenceId = 'antigravity' | 'google-workspace' | 'dot' | 'cursor' | 'grok-bot' | 'claude-api' | 'openai-api';
export function agentCheck(load: () => Promise<unknown>, id: EvidenceId,
  env?: NodeJS.ProcessEnv): ResourceLiveSource {
  const credit = id === 'claude-api' || id === 'openai-api';
  return { tier: 'operator-entry', read: async nowMs => {
    const file = await load() as Record<string, unknown> | null;
    if (file?.schema !== 'resource-evidence.v1' || typeof file.readings !== 'object' || file.readings === null) return null;
    const parsed = evidenceSchema.safeParse((file.readings as Record<string, unknown>)[id]);
    if (!parsed.success) return null;
    const row = parsed.data;
    const observed = Date.parse(row.observed_at);
    const start = row.window_start ? Date.parse(row.window_start) : null;
    if (observed > nowMs || nowMs - observed >= RESOURCE_LIVE_STALE_MS || row.used > row.limit
      || (start !== null && (start > observed || row.reset_at === null || start >= Date.parse(row.reset_at)))
      || (!credit && row.limit !== 100) || (credit && (!row.expires_at || Date.parse(row.expires_at) <= nowMs))) return null;
    const { account_binding, ...observation } = row;
    if (id === 'antigravity') {
      const expected = antigravityAccountBinding((env ?? process.env)[ANTIGRAVITY_ACCOUNT_ENV]);
      const reset = Date.parse(row.reset_at ?? '');
      if (!expected || account_binding !== expected || start === null || !(reset > nowMs) ||
        reset - start !== ANTIGRAVITY_RECEIPT_WINDOW_MS || nowMs - observed >= ANTIGRAVITY_RECEIPT_MAX_AGE_MS) return null;
    } else if (account_binding !== undefined) return null;
    return { ...observation, unit: credit ? 'usd' : 'percent', source: `${id}-agent-check` };
  } };
}

export function antigravityAgentCheck(runsDir: string, env?: NodeJS.ProcessEnv): ResourceLiveSource {
  return agentCheck(() => readResourceEvidenceFile(runsDir), 'antigravity', env);
}
