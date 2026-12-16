const HOUR = 3600;
const HALF_HOUR = HOUR / 2;
const MAX_DATE_MS = 8.64e15;
export const DISK_GROWTH_CATEGORIES = ['worktrees', 'logs', 'caches', 'other fleet data'] as const;
type GrowthCategory = typeof DISK_GROWTH_CATEGORIES[number];

/** Projection from decimal-GB disk-growth samples. */
export interface DiskForecast {
  schema: 'fleet.disk-forecast.v1';
  status: 'projected' | 'reached' | 'not-falling' | 'unknown';
  thresholdGb: 150;
  samples: number;
  freeGb: number | null;
  observedFrom: string | null;
  observedTo: string | null;
  consumptionGbPerHour: number | null;
  hoursUntilThreshold: number | null;
  crossingAt: string | null;
  launchedJobs: number | null;
  confidence: 'high' | 'low' | 'unknown';
  /** Positive net growth among directories measured at both endpoints. Null means no comparable sizes. */
  growthByCategory: { category: GrowthCategory; gbPerHour: number }[] | null;
}

type Sample = { at: number; free: number; sizes: Record<string, unknown> | null };
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const size = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function growthCategory(path: string): GrowthCategory | null {
  if (/^(?:\/[^/]+)*\/Projects\/ashlrai\/wt\/[^/]+$/.test(path)) return 'worktrees';
  const dir = /^(?:\/[^/]+)*\/\.ashlr-runs\/([^/]+)$/.exec(path)?.[1];
  if (!dir || dir === '.' || dir === '..') return null;
  if (dir === 'wt') return 'worktrees';
  if (dir === 'logs') return 'logs';
  if (dir === 'cache' || dir === 'caches') return 'caches';
  return 'other fleet data';
}

function growthByCategory(first: Sample, last: Sample, hours: number): DiskForecast['growthByCategory'] {
  if (!first.sizes || !last.sizes) return null;
  const growth = new Map<GrowthCategory, number>();
  for (const [path, end] of Object.entries(last.sizes)) {
    const category = growthCategory(path), start = first.sizes[path];
    if (category && size(start) && size(end)) growth.set(category, (growth.get(category) ?? 0) + (end - start));
  }
  if (!growth.size) return null;
  return [...growth].map(([category, delta]) => ({ category, gbPerHour: delta / hours }))
    .filter(row => Number.isFinite(row.gbPerHour) && row.gbPerHour > 0)
    .sort((a, b) => b.gbPerHour - a.gbPerHour || a.category.localeCompare(b.category));
}

export function diskForecast(storage: string | null, jobs: string | null, now = Date.now()): DiskForecast {
  const result: DiskForecast = { schema: 'fleet.disk-forecast.v1', status: 'unknown', thresholdGb: 150,
    samples: 0, freeGb: null, observedFrom: null, observedTo: null, consumptionGbPerHour: null,
    hoursUntilThreshold: null, crossingAt: null, launchedJobs: null, confidence: 'unknown', growthByCategory: null };
  let data: unknown;
  try { data = JSON.parse(storage ?? ''); } catch { return result; }
  if (!Array.isArray(data)) return result;
  const samples = new Map<number, Sample>();
  for (const row of data) {
    const sample = record(row);
    if (!sample) continue;
    const { at, free_gb: free } = sample;
    if (!size(at) || at * 1000 > Math.min(now, MAX_DATE_MS) || !size(free)) continue;
    samples.set(at, { at, free, sizes: record(sample.sizes_gb) });
  }
  const sorted = [...samples.values()].sort((a, b) => a.at - b.at);
  const last = sorted.at(-1);
  if (!last) return result;
  const recent = sorted.filter(row => last.at - row.at <= HOUR);
  let rows = recent.length >= 3 && last.at - recent[0]!.at >= HOUR / 3
    ? recent : sorted.filter(row => last.at - row.at <= 12 * HOUR);
  // A rebound can invalidate the previous rate. Keep the final pair when it shows the rebound itself.
  for (let i = rows.length - 1; i > 0; i--) {
    if (rows[i]!.free - rows[i - 1]!.free >= 1) {
      rows = rows.slice(Math.min(i, rows.length - 2));
      break;
    }
  }
  result.samples = rows.length;
  const first = rows[0]!;
  result.freeGb = last.free;
  result.observedTo = new Date(last.at * 1000).toISOString();
  if (first.at !== last.at) {
    result.observedFrom = new Date(first.at * 1000).toISOString();
    const hours = (last.at - first.at) / HOUR;
    const change = first.free - last.free;
    const rate = change / hours;
    if (Number.isFinite(rate)) {
      result.consumptionGbPerHour = rate;
      const tolerance = Math.max(1, Math.abs(change) * 0.2);
      const consistent = rows.every((row, i) => i === 0 || (row.at - rows[i - 1]!.at <= HALF_HOUR &&
        Math.abs(row.free - (first.free - rate * ((row.at - first.at) / HOUR))) <= tolerance));
      result.confidence = rows.length >= 4 && hours >= 0.5 && now - last.at * 1000 <= HALF_HOUR * 1000 && consistent ? 'high' : 'low';
    }
    result.growthByCategory = growthByCategory(first, last, hours);
    if (jobs !== null) {
      const ids = new Set<string>();
      for (const line of jobs.split(/\r?\n/)) {
        try {
          const row: unknown = JSON.parse(line);
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
          const r = row as Record<string, unknown>;
          const id = [r.job, r.job_id, r.jobId, r.id].find((v): v is string => typeof v === 'string');
          const event = [r.event, r.type, r.kind].find((v): v is string => typeof v === 'string');
          const time = [r.ts, r.timestamp, r.at, r.time, r.mergedAt, r.closedAt, r.recordedAt, r.updatedAt].find(v => v !== undefined && v !== null);
          const ms = typeof time === 'string' ? Date.parse(time) : typeof time === 'number' ? time * (time < 1e12 ? 1000 : 1) : NaN;
          if (event === 'launch' && id && ms > first.at * 1000 && ms <= last.at * 1000) ids.add(id);
        } catch { /* ignore malformed ledger rows */ }
      }
      result.launchedJobs = ids.size;
    }
  }
  if (last.free <= result.thresholdGb) { result.status = 'reached'; result.hoursUntilThreshold = 0; result.crossingAt = result.observedTo; }
  else if (result.consumptionGbPerHour !== null && result.consumptionGbPerHour > 0) {
    const hours = (last.free - result.thresholdGb) / result.consumptionGbPerHour;
    const crossing = last.at * 1000 + hours * 3_600_000;
    if (Number.isFinite(crossing) && crossing <= MAX_DATE_MS) {
      result.status = 'projected'; result.hoursUntilThreshold = hours; result.crossingAt = new Date(crossing).toISOString();
    }
  } else if (result.consumptionGbPerHour !== null) result.status = 'not-falling';
  return result;
}
