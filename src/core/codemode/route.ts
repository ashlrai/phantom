/**
 * Where the model work a script leaves behind should run: the cheapest lane
 * with free capacity, local models first, then subscriptions, then org credits.
 * Capacity comes from the roster block dispatchd writes into every prompt.
 */
export type PoolTier = 'local' | 'subscription' | 'org-credit';

export const POOL_COST_ORDER: ReadonlyArray<{ tier: PoolTier; lanes: readonly string[] }> = [
  { tier: 'local', lanes: ['codex-local'] },
  { tier: 'subscription', lanes: ['codex-personal', 'claude', 'zai', 'agy', 'gemini', 'devin', 'devin-flash', 'grok', 'cursor'] },
  { tier: 'org-credit', lanes: ['claude-api', 'openai-api'] },
];

export interface LaneCapacity {
  live: number;
  target: number;
  held: boolean;
}

/** Parses "- lane: live 3 / target 4 (held)" roster lines. */
export function parseRoster(prompt: string): Record<string, LaneCapacity> {
  const out: Record<string, LaneCapacity> = {};
  for (const m of prompt.matchAll(/^- ([a-z0-9-]+): live ([0-9]+) \/ target ([0-9]+)( \(held\))?/gm)) {
    out[m[1] as string] = { live: Number(m[2]), target: Number(m[3]), held: Boolean(m[4]) };
  }
  return out;
}

export interface RouteChoice {
  lane: string;
  tier: PoolTier;
  why: string;
}

/** Cheapest lane with a free slot; null when the roster shows none (dispatchd keeps its own pick). */
export function cheapestLane(capacity: Record<string, LaneCapacity>): RouteChoice | null {
  for (const { tier, lanes } of POOL_COST_ORDER) {
    for (const lane of lanes) {
      const c = capacity[lane];
      if (c && !c.held && c.target > 0 && c.live < c.target) {
        return { lane, tier, why: lane + ' has ' + (c.target - c.live) + ' free of ' + c.target + ' (' + tier + ')' };
      }
    }
  }
  return null;
}
