import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { scrubSecrets } from '../core/util/scrub.js';

const safePoolName = (name: string): string => scrubSecrets(
  name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim(),
).slice(0, 200);

const usage = 'Usage: ashlr fleet api-pools [--json] [--cost-per-job USD] [--jobs-per-slot-hour N] [--ceiling N] [--snapshot PATH]\nRead API pool pacing from queue status. Missing cost or ceiling means an unknown slot target.';
type Row = Record<string, unknown>;
const row = (value: unknown): Row => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
export interface ApiPoolOptions { costPerJob?: number; jobsPerSlotHour?: number; ceiling?: number; snapshotPath?: string }
export interface ApiPoolReader { (path: string): Promise<string> }

const validateSnapshotPath = (path: string): string => {
  if (!path) throw new Error('Snapshot path is required');
  if (!isAbsolute(path)) throw new Error('Snapshot path must be absolute');
  return path;
};

interface ArrayPoolRow {
  remaining: number | null; need_usd_per_hour: number | null;
  hours_left: number | null; projected_end_pct: number | null;
}

interface ObjectPoolRow {
  name: string; spent: number | null; balance: number | null;
  hours_left: number | null; need_usd_per_hour: number | null;
  remaining: number | null; projected_end_pct: number | null;
  est_job_usd: number | null; idle?: boolean;
}

export type ApiPool = ArrayPoolRow | ObjectPoolRow;

export function apiPools(status: unknown, options: ApiPoolOptions = {}) {
  const budget = row(row(row(status).budget)['claude-api']);
  const raw = budget.pools;
  let pools: ApiPool[];
  if (Array.isArray(raw)) {
    // Array form (original behavior): open pools only, unnamed.
    pools = raw.map(row).filter(pool => pool.open === true || pool.status === 'open').map((pool): ArrayPoolRow => ({
      remaining: number(pool.remaining), need_usd_per_hour: number(pool.need_usd_per_hour),
      hours_left: number(pool.hours_left), projected_end_pct: number(pool.projected_end_pct),
    }));
  } else if (typeof raw === 'object' && raw !== null) {
    // Object form keyed by pool name (gift, monthly, ...): every pool is shown.
    pools = Object.entries(raw as Row).map(([name, value]): ObjectPoolRow => {
      const p = row(value);
      const entry: ObjectPoolRow = {
        name,
        spent: number(p.spent),
        balance: number(p.balance),
        hours_left: number(p.hours_left),
        need_usd_per_hour: number(p.need_usd_per_hour),
        remaining: number(p.remaining),
        projected_end_pct: number(p.projected_end_pct),
        est_job_usd: number(p.est_job_usd ?? budget.estimated_cost_per_job ?? options.costPerJob),
      };
      // Idle only on evidence: a known zero spend with under 720 known hours
      // left. An unknown spend or unknown hours never reads as idle.
      if (entry.spent === 0 && entry.hours_left !== null && entry.hours_left < 720) entry.idle = true;
      return entry;
    });
  } else {
    throw new Error('API pool observations unavailable');
  }
  const total = pools.every(pool => pool.need_usd_per_hour !== null)
    ? pools.reduce((sum, pool) => sum + pool.need_usd_per_hour!, 0) : null;
  const need = total !== null && Number.isFinite(total) ? total : null;
  const cost = number(options.costPerJob ?? budget.estimated_cost_per_job);
  const jobs = number(options.jobsPerSlotHour ?? budget.jobs_per_slot_hour ?? 4);
  const ceiling = number(options.ceiling ?? budget.ceiling);
  const valid = cost !== null && cost > 0 && jobs !== null && jobs > 0 && ceiling !== null && Number.isInteger(ceiling);
  const rate = valid ? cost * jobs : null;
  const quotient = need !== null && need > 0 && rate !== null && Number.isFinite(rate) && rate > 0 ? need / rate : null;
  const target = need === 0 ? 0 : quotient !== null && Number.isFinite(quotient) && quotient > 0 ? Math.min(ceiling!, Math.ceil(quotient)) : null;
  return { schema: 'fleet.api-pools.v1', readOnly: true, pools, need_usd_per_hour: need,
    estimated_cost_per_job: cost, jobs_per_slot_hour: jobs, ceiling,
    slot_target: target };
}

/** One text line per pool: object-form pools by name, array-form pools by position. */
function poolLine(pool: ApiPool, index: number): string {
  if (!('name' in pool)) {
    return `Pool ${index + 1}: remaining $${pool.remaining ?? 'unknown'}, need $${pool.need_usd_per_hour ?? 'unknown'}/hour, hours left ${pool.hours_left ?? 'unknown'}, projected end ${pool.projected_end_pct ?? 'unknown'}%`;
  }
  const costLine = pool.est_job_usd !== null ? ` est $${pool.est_job_usd}/job` : '';
  return `Pool "${safePoolName(pool.name)}": spent $${pool.spent ?? 'unknown'}, balance $${pool.balance ?? 'unknown'}, hours left ${pool.hours_left ?? 'unknown'}, projected end ${pool.projected_end_pct ?? 'unknown'}%${costLine}${pool.idle ? ' (IDLE)' : ''}`;
}

export async function cmdFleetApiPools(args: string[], reader: ApiPoolReader = path => readFile(path, 'utf8')): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  const options: ApiPoolOptions = {};
  const flags = new Map<string, 'costPerJob' | 'jobsPerSlotHour' | 'ceiling'>([
    ['--cost-per-job', 'costPerJob'],
    ['--jobs-per-slot-hour', 'jobsPerSlotHour'],
    ['--ceiling', 'ceiling'],
  ]);
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (seen.has(flag)) { console.error(usage); return 2; }
    seen.add(flag);
    if (flag === '--json') continue;
    if (flag === '--snapshot') {
      const value = args[++i];
      if (!value) {
        console.error(usage);
        return 2;
      }
      try {
        options.snapshotPath = validateSnapshotPath(value);
      } catch (e) {
        console.error(`error: ${e instanceof Error ? e.message : 'invalid snapshot path'}`);
        return 2;
      }
      continue;
    }
    const key = flags.get(flag), value = args[++i];
    const parsed = value?.trim() ? Number(value) : NaN;
    if (!key || !Number.isFinite(parsed) || parsed < 0 || (key !== 'ceiling' && parsed === 0) || (key === 'ceiling' && !Number.isInteger(parsed))) {
      console.error(usage); return 2;
    }
    options[key] = parsed;
  }
  try {
    let path: string;
    if (options.snapshotPath) {
      path = options.snapshotPath;
    } else {
      path = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
    }
    const rawJson = await reader(path);
    const report = apiPools(JSON.parse(rawJson), options);

    // A snapshot read names its origin in the report.
    if (options.snapshotPath) {
      // For snapshots, we should sanitize to remove any private path info but keep the report
      const reportWithSource = { ...report, source: 'snapshot' };
      console.log(args.includes('--json') ? JSON.stringify(sanitizePublicJson(reportWithSource)) : [
        ...report.pools.map(poolLine),
        `Source: snapshot`,
        `Total need: $${report.need_usd_per_hour ?? 'unknown'}/hour; slot target: ${report.slot_target ?? 'unknown'} (ceiling ${report.ceiling ?? 'unknown'})`,
      ].join('\n'));
    } else {
      console.log(args.includes('--json') ? JSON.stringify(sanitizePublicJson(report)) : [
        ...report.pools.map(poolLine),
        `Total need: $${report.need_usd_per_hour ?? 'unknown'}/hour; slot target: ${report.slot_target ?? 'unknown'} (ceiling ${report.ceiling ?? 'unknown'})`,
      ].join('\n'));
    }
    return 0;
  } catch {
    // --json still answers with the report envelope: no pools key, an error
    // reason, exit 1 — the same shape the unfed/lane-starve/dead-heads family
    // uses, so a script never parses prose on stderr for the failure verdict.
    if (args.includes('--json')) {
      const errorReport = { schema: 'fleet.api-pools.v1', readOnly: true, error: 'unable to read API pool observations',
        ...(options.snapshotPath ? { source: 'snapshot' } : {}) };
      console.log(JSON.stringify(errorReport));
    }
    console.error('error: unable to read API pool observations');
    return 1;
  }
}
