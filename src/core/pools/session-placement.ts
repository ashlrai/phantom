import { z } from 'zod';
import { LOGIN_MAX_AGE_MS, type PoolNode, hasPoolLogin, sessionNodes } from './nodes.js';
import type { PoolReading, UsageReader } from './types.js';

const SESSION_REASONS = [
  'Usage page could not be read.',
  'Sign in to the dedicated usage browser.', 'No unambiguous usage summary in the visible text.',
  'Node is over its load gate.', 'No eligible node has a verified session.', 'Session browser unavailable.',
] as const;

const sessionReading = z.object({
  poolId: z.string(), windowId: z.string().regex(/^[\w.:-]{1,100}$/),
  used: z.number().nonnegative(), limit: z.number().positive().nullable(),
  unit: z.enum(['percent', 'usd', 'acu']), resetAt: z.string().datetime().nullable(),
  observedAt: z.string().datetime(), reader: z.literal('session'),
  node: z.string(), confidence: z.enum(['verified', 'estimated']),
}).strict();
export const sessionResult = z.union([
  z.array(sessionReading).max(64),
  z.object({ state: z.enum(['unknown', 'needs_signin']), needs: z.enum(SESSION_REASONS) }).strict(),
]);

export type ReaderResult = Awaited<ReturnType<UsageReader['read']>>;
export interface SessionAttempt { node: string; reason: string }

export async function placeSessionRead(options: {
  site: string;
  nodes: readonly PoolNode[];
  now: number;
  clock?: () => number;
  run: (node: PoolNode) => Promise<ReaderResult>;
}): Promise<{ readings: PoolReading[]; attempts: SessionAttempt[]; reason: string }> {
  const attempts: SessionAttempt[] = [];
  const candidates = sessionNodes(options.nodes, options.site, options.now);
  for (const node of candidates) {
    try {
      const result = await options.run(node);
      const now = options.clock?.() ?? options.now;
      const readings = Array.isArray(result) ? result.filter(row => {
        const age = now - Date.parse(row.observedAt);
        return row.used !== null && age >= -60_000 && age <= LOGIN_MAX_AGE_MS &&
          (row.resetAt === null || Date.parse(row.resetAt) > now);
      }) : [];
      if (readings.length > 0) {
        attempts.push({ node: node.node, reason: 'Usage read succeeded.' });
        return { readings, attempts, reason: 'Lowest-load eligible node with a successful reading.' };
      }
      attempts.push({ node: node.node, reason: Array.isArray(result) ? 'No current usage readings.' : result.needs });
    } catch { attempts.push({ node: node.node, reason: 'Node or reader unavailable.' }); }
  }
  const holdsLogin = options.nodes.some(node => hasPoolLogin(node, options.site, options.now));
  return { readings: [], attempts, reason: candidates.length ? 'Every eligible node failed.'
    : holdsLogin ? 'All nodes with a verified session are over the load gate or have unknown load.'
      : 'No eligible node has a verified session. Run phm pools discover on the node holding the login.' };
}
