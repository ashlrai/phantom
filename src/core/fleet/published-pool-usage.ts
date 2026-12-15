/** Usage publications only: never opens credential homes or starts provider readers. */
import { showPoolReadings } from '../usage/pool-reading.js';
import { parseResourceLiveSidecar, readResourceLiveFile } from '../usage/resource-live/store.js';
import { RESOURCE_LIVE_STALE_MS, type ResourceLiveUnit } from '../usage/resource-live/types.js';
import { ANTIGRAVITY_SOURCE } from '../usage/resource-live/antigravity-quota.js';
import { redactHomePaths, scrubPrivateText } from '../util/scrub.js';

export interface PublishedPoolUsage {
  used: number | null; limit: number | null; unit: ResourceLiveUnit;
  observedAt: string; staleAfter: string; resetAt: string | null; expiresAt: string | null;
  source: string;
  scopes?: { id: string; usedPct: number; resetAt: string }[];
}

const POOLS = ['codex-cmp', 'codex-personal', 'claude', 'claude-api', 'devin', 'zai', 'gemini', 'agy', 'codex-local', 'cursor'];
const IDS: Readonly<Record<string, string>> = { 'codex-personal': 'codex-personal', 'claude-weekly': 'claude',
  'claude-api': 'claude-api', devin: 'devin', 'glm-lite': 'zai', gemini: 'gemini', antigravity: 'agy', local: 'codex-local', cursor: 'cursor' };
const label = (text: string) => redactHomePaths(scrubPrivateText(text, { emails: true })).replace(/\p{Cc}/gu, ' ').slice(0, 160);

/** Keep the original capture time, deadline and unit; a fresh file mtime proves nothing. */
export async function readPublishedPoolUsage(root: string, now: number): Promise<Map<string, PublishedPoolUsage>> {
  const [raw, files] = await Promise.all([
    readResourceLiveFile(root).catch(() => null),
    // Antigravity requires its scoped CLI publication; local models have no percent allowance.
    Promise.all(POOLS.filter(pool => pool !== 'agy' && pool !== 'codex-local')
      .map(pool => showPoolReadings(pool, root).catch(() => ({ readings: [] })))),
  ]);
  const result = new Map<string, PublishedPoolUsage>();
  const keep = (pool: string, usage: PublishedPoolUsage) => {
    const at = Date.parse(usage.observedAt);
    if (!(at <= now)) return;
    const previous = result.get(pool);
    if (!previous || at > Date.parse(previous.observedAt)) result.set(pool, usage);
  };
  for (const row of parseResourceLiveSidecar(raw).readings) {
    const pool = IDS[row.id];
    if (!pool || !row.verified || !row.observed_at || !row.stale_after || !row.source || !row.unit) continue;
    const units = pool === 'codex-local' ? ['models'] : pool === 'claude-api' ? ['usd'] : pool === 'devin' ? ['acu', 'percent'] : ['percent'];
    if (!units.includes(row.unit) || (row.unit === 'models' && !Number.isSafeInteger(row.limit))) continue;
    // Model buckets are independent limits, never an account-wide percentage.
    const scopes = row.id === 'antigravity' && row.source === ANTIGRAVITY_SOURCE && row.execution_context === 'gui-resident'
      ? row.groups?.flatMap(group => group.buckets.map(bucket => ({ id: label(`${group.name} / ${bucket.id} / ${bucket.window}`),
        usedPct: (1 - bucket.remaining) * 100, resetAt: bucket.reset_at }))) : undefined;
    if (row.id === 'antigravity' && !scopes?.length) continue;
    if (row.unit === 'models' ? row.limit === null : row.used === null && !scopes?.length) continue;
    keep(pool, { used: scopes ? null : row.used, limit: scopes ? null : row.limit, unit: row.unit,
      observedAt: row.observed_at, staleAfter: row.stale_after, resetAt: scopes ? null : row.reset_at,
      expiresAt: row.expires_at, source: label(row.source), ...(scopes ? { scopes } : {}) });
  }
  for (const file of files.flatMap(file => file.readings)) {
    const row = file.reading;
    if (!row || row.reset_at * 1000 > 8.64e15) continue;
    // These files carry a percent, not a duration. Never invent a weekly window.
    keep(file.pool, { used: row.pct, limit: 100, unit: 'percent', observedAt: new Date(row.ts * 1000).toISOString(),
      staleAfter: new Date(row.ts * 1000 + RESOURCE_LIVE_STALE_MS).toISOString(),
      resetAt: new Date(row.reset_at * 1000).toISOString(), expiresAt: null, source: `queue/${file.pool}-reading.json` });
  }
  return result;
}
