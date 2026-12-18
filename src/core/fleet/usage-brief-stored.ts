/**
 * Read-only stored usage-history projection for `phm fleet usage-brief
 * --stored-only`. This module deliberately has no resource-ledger import:
 * standby agents can project measured evidence without probing providers,
 * creating directories, locking, appending or otherwise changing the store.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  parseUsageHistory, projectUsageHistory, USAGE_HISTORY_SCHEMA, usageHistoryPath, type UsageHistoryV1,
} from './usage-history.js';

const MAX_STORED_HISTORY_BYTES = 16 * 1024 * 1024;

export interface StoredUsageBriefHistory extends UsageHistoryV1 {
  source_mode: 'stored-only';
  readOnly: true;
}

type StoredSnapshot = { schema: typeof USAGE_HISTORY_SCHEMA; rows: unknown[] };

type StoredHistoryRead =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'malformed' }
  | { state: 'wrong-schema' }
  | { state: 'readable'; raw: StoredSnapshot };

const ownSchema = (raw: unknown): raw is StoredSnapshot => raw !== null && typeof raw === 'object' && !Array.isArray(raw)
  && (raw as Record<string, unknown>).schema === USAGE_HISTORY_SCHEMA && Array.isArray((raw as Record<string, unknown>).rows);

/** Validate each row at its own observation time, independent of retention and row caps. */
function hasMalformedRows(snapshot: StoredSnapshot): boolean {
  return snapshot.rows.some(row => {
    const observedAt = (row as { observed_at?: unknown } | null)?.observed_at;
    return typeof observedAt !== 'string'
      || parseUsageHistory({ schema: snapshot.schema, rows: [row] }, Date.parse(observedAt)).length === 0;
  });
}

/** Classify the stored file without throwing; absence is evidence missing, every damaged shape is degraded. */
async function readStoredHistoryFile(path: string): Promise<StoredHistoryRead> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as { code?: unknown }).code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_STORED_HISTORY_BYTES) return { state: 'unreadable' };
    let raw: unknown;
    try {
      raw = JSON.parse(await handle.readFile('utf8')) as unknown;
    } catch {
      return { state: 'malformed' };
    }
    return ownSchema(raw) ? { state: 'readable', raw } : { state: 'wrong-schema' };
  } catch {
    return { state: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Project only `metrics/usage-history.json`; generated_at is projection time, while reading timestamps stay unchanged. */
export async function readStoredUsageBrief(opts: { runsDir?: string; now?: () => number; pool?: string } = {}): Promise<StoredUsageBriefHistory> {
  const runsDir = opts.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const nowMs = (opts.now ?? Date.now)();
  const result: StoredUsageBriefHistory = {
    schema: USAGE_HISTORY_SCHEMA, v: 1, generated_at: new Date(nowMs).toISOString(), source_state: 'missing',
    pools: [], source_mode: 'stored-only', readOnly: true,
  };
  const stored = await readStoredHistoryFile(usageHistoryPath(runsDir));
  if (stored.state !== 'readable') {
    result.source_state = stored.state === 'absent' ? 'missing' : 'degraded';
    return result;
  }
  const damaged = hasMalformedRows(stored.raw);
  const rows = parseUsageHistory(stored.raw, nowMs);
  result.pools = projectUsageHistory(rows, nowMs).filter(pool => opts.pool === undefined || pool.pool === opts.pool);
  result.source_state = damaged ? 'degraded' : rows.length ? 'healthy' : 'missing';
  return result;
}
