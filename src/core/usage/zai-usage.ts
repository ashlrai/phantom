/**
 * zai-usage.ts — the zai (Z.ai GLM Coding Lite) row of the "Every resource"
 * panel. zai is the one GLM Lite lane: dispatchd paces it from its own
 * included-quota window and publishes the reading as the `zai` row of
 * <runsDir>/queue/resources.json ({ used_frac, reset_at }), the same file
 * `ashlr fleet resources` reads. This reader projects that row; it never
 * touches the lane's credential or the provider.
 */
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SHORT_QUOTA_MAX_AGE_MS } from '../fleet/resource-reset-evidence.js';
import {
  isNonNegativeNumber,
  isUsageRecord,
  parseEpochOrIsoMs,
  type UsageResourceReading,
} from './resource-usage-types.js';

export const ZAI_USAGE_SOURCE = 'zai-lane-resources';
const MAX_BYTES = 1024 * 1024;
const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEK_MS = 7 * 86_400_000;

type WindowReading = { used: number; resetsAt: string | null };
export type ZaiUsageReading = UsageResourceReading & WindowReading & { weekly?: WindowReading };

export interface ZaiUsageDeps {
  /** Runs dir; default ASHLR_RUNS_DIR then ~/.ashlr-runs. */
  runsDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  readText?: (path: string) => Promise<string>;
  /** File mtime in epoch ms, or null when unreadable. */
  mtimeMs?: (path: string) => Promise<number | null>;
}

function resetIso(value: unknown): string | null {
  const ms = parseEpochOrIsoMs(value);
  return Number.isFinite(ms) && ms >= 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
}

function windowReading(row: unknown): WindowReading | null {
  if (!isUsageRecord(row) || !isNonNegativeNumber(row.used_frac)) return null;
  return { used: Math.round(Math.min(row.used_frac, 1) * 10_000) / 100, resetsAt: resetIso(row.reset_at) };
}

async function readPublication(path: string): Promise<[string, number]> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('invalid Z.ai usage publication');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    return [buffer.toString('utf8', 0, bytesRead), info.mtimeMs];
  } finally { await fd.close(); }
}

/** The zai window as a percent reading, or null when nothing valid is published. */
export async function readZaiUsage(deps: ZaiUsageDeps = {}): Promise<ZaiUsageReading | null> {
  const runsDir = deps.runsDir ?? (deps.env ?? process.env).ASHLR_RUNS_DIR ?? join(deps.homeDir ?? homedir(), '.ashlr-runs');
  const path = join(runsDir, 'queue', 'resources.json');
  let raw: unknown;
  let mtime: number | null;
  try {
    const [body, observed] = deps.readText ? [await deps.readText(path), null]
      : await readPublication(path);
    raw = JSON.parse(body);
    const readMtime = deps.mtimeMs ?? (deps.readText ? async (p: string) => (await stat(p)).mtimeMs : undefined);
    mtime = readMtime ? await readMtime(path).catch(() => null) : observed;
  } catch {
    return null;
  }
  if (!isUsageRecord(raw)) return null;
  const rows = isUsageRecord(raw.lanes) ? raw.lanes : raw;
  const row = Object.prototype.hasOwnProperty.call(rows, 'zai') ? rows.zai : undefined;
  if (!isUsageRecord(row)) return null;
  const reading = windowReading(row);
  const weekly = windowReading(row.weekly);
  const asOf = row.observed_at === undefined ? resetIso(mtime === null ? null : new Date(mtime).toJSON()) : resetIso(row.observed_at);
  if (!reading || asOf === null) return null;
  return {
    ...reading,
    limit: 100,
    unit: 'percent',
    source: ZAI_USAGE_SOURCE,
    asOf,
    ...(weekly ? { weekly } : {}),
  };
}

/** A reset must still be ahead and must fit the stated window at capture time. */
export function currentZaiUsage(reading: ZaiUsageReading | null, now: number): ZaiUsageReading | null {
  if (!reading) return null;
  const observed = Date.parse(reading.asOf);
  if (!(observed <= now && now - observed < SHORT_QUOTA_MAX_AGE_MS)) return null;
  const endsWithin = (window: WindowReading, duration: number) => {
    const reset = Date.parse(window.resetsAt ?? '');
    return now < reset && reset <= observed + duration;
  };
  if (!endsWithin(reading, FIVE_HOURS_MS)) return null;
  const { weekly, ...short } = reading;
  return weekly && endsWithin(weekly, WEEK_MS) ? reading : short;
}
