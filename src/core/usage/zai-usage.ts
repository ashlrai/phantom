/**
 * zai-usage.ts — the zai (Z.ai GLM Coding Lite) row of the "Every resource"
 * panel. zai is the one GLM Lite lane: dispatchd paces it from its own
 * included-quota window and publishes the reading as the `zai` row of
 * <runsDir>/queue/resources.json ({ used_frac, reset_at }), the same file
 * `ashlr fleet resources` reads. This reader projects that row; it never
 * touches the lane's credential or the provider.
 */
import { stat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  isNonNegativeNumber,
  isUsageRecord,
  parseEpochOrIsoMs,
  type UsageResourceReading,
} from './resource-usage-types.js';

const MAX_OBSERVATION_AGE_MS = 60 * 60_000;

export const ZAI_USAGE_SOURCE = 'zai-lane-resources';

export interface ZaiUsageDeps {
  /** Runs dir; default ASHLR_RUNS_DIR then ~/.ashlr-runs. */
  runsDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
  readText?: (path: string) => Promise<string>;
  /** File mtime in epoch ms, or null when unreadable. */
  mtimeMs?: (path: string) => Promise<number | null>;
}

function resetIso(value: unknown): string | null {
  const ms = parseEpochOrIsoMs(value);
  return Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString() : null;
}

/** The zai window as a percent reading, or null when nothing valid is published. */
export async function readZaiUsage(deps: ZaiUsageDeps = {}): Promise<UsageResourceReading | null> {
  const runsDir = deps.runsDir ?? (deps.env ?? process.env).ASHLR_RUNS_DIR ?? join(deps.homeDir ?? homedir(), '.ashlr-runs');
  const path = join(runsDir, 'queue', 'resources.json');
  let raw: unknown;
  let mtime: number | null;
  try {
    raw = JSON.parse(await (deps.readText ?? ((p: string) => readFile(p, 'utf8')))(path));
    mtime = await (deps.mtimeMs ?? (async (p: string) => (await stat(p)).mtimeMs))(path).catch(() => null);
  } catch {
    return null;
  }
  if (!isUsageRecord(raw)) return null;
  const rows = isUsageRecord(raw.lanes) ? raw.lanes : raw;
  const row = Object.prototype.hasOwnProperty.call(rows, 'zai') ? rows.zai : undefined;
  if (!isUsageRecord(row)) return null;
  const frac = row.used_frac;
  if (!isNonNegativeNumber(frac)) return null;
  // The shared file can be rewritten for other lanes without updating Z.ai.
  const observedMs = row.observed_at === undefined ? mtime : parseEpochOrIsoMs(row.observed_at);
  const now = (deps.now ?? Date.now)();
  if (observedMs === null || !Number.isFinite(observedMs) || observedMs < 0 ||
    observedMs > now || now - observedMs > MAX_OBSERVATION_AGE_MS) return null;
  const resetsAt = resetIso(row.reset_at) ?? resetIso(row.reset_epoch);
  if (resetsAt !== null && Date.parse(resetsAt) <= now) return null;
  return {
    used: Math.round(Math.min(frac, 1) * 10_000) / 100,
    limit: 100,
    unit: 'percent',
    resetsAt,
    source: ZAI_USAGE_SOURCE,
    asOf: new Date(observedMs).toISOString(),
  };
}
