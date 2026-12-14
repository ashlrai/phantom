/** Read-only: precheck skip rate per repo and lane from the tail of jobs.jsonl. */
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isPrecheckSkipRow } from '../core/fleet/jobs-ledger-dialect.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = 'Usage: ashlr fleet skips [--hours N] [--json]';
const HOUR = 3_600_000;
const TAIL_LINES = 3000;
const TAIL_BYTES = 8 * 1024 * 1024;

/** What a jobs-tail read may carry: bare lines are a complete read;
 * { lines, truncated } marks a retained tail whose older rows were cut —
 * the same disclosure contract JobsLedgerRead gives the text-mode reports. */
export type SkipsRead = string[] | { lines: string[]; truncated: boolean };
/** Injected reader: the last lines of jobs.jsonl, or null when unreadable. */
export type SkipsReader = (lines: number) => Promise<SkipsRead | null>;

export interface SkipCounts { launches: number; skips: number; skip_share: number }
export interface SkipGroup extends SkipCounts { name: string }
export interface FleetSkipsReport {
  schema: 'fleet.skips.v1';
  window_hours: number;
  known: boolean;
  /** True when the retained tail cut older ledger rows; counts are then a lower bound. */
  ledgerTruncated: boolean;
  totals: SkipCounts | null;
  by_repo: SkipGroup[];
  by_lane: SkipGroup[];
}

export const readJobsTail: SkipsReader = async (lines) => {
  try {
    const fh = await open(join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl'), 'r');
    try {
      const { size } = await fh.stat();
      // Read one byte before the window: a '\n' proof byte means the window
      // opens on a line boundary and the first retained line is complete.
      const len = Math.min(size, TAIL_BYTES + 1);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const all = buf.toString('utf8').split(/\r?\n/);
      const cut = size > len;
      if (cut) all.shift(); // first line may be cut mid-row
      const kept = all.filter(Boolean);
      return { lines: kept.slice(-lines), truncated: cut || kept.length > lines };
    } finally { await fh.close(); }
  } catch { return null; }
};

/** One text-mode line naming both retained bounds when the ledger was cut,
 * so partial counts are never passed off as whole history. */
export function skipsTailNote(truncated: boolean): string | null {
  if (!truncated) return null;
  return `Job history covered only the newest ${TAIL_LINES} lines within the newest ${TAIL_BYTES / (1024 * 1024)} MiB of metrics/jobs.jsonl; older rows were not counted.`;
}

const bump = (c: SkipCounts, skip: boolean): void => {
  if (skip) c.skips++; else c.launches++;
  c.skip_share = c.skips / (c.launches + c.skips);
};
const label = (v: unknown): string => typeof v === 'string' && v.trim() ? v.trim() : 'unknown';

export async function fleetSkips(read: SkipsReader = readJobsTail, hours = 6, now = Date.now()): Promise<FleetSkipsReport> {
  const report: FleetSkipsReport = { schema: 'fleet.skips.v1', window_hours: hours, known: false, ledgerTruncated: false, totals: null, by_repo: [], by_lane: [] };
  let tail: SkipsRead | null;
  try { tail = await read(TAIL_LINES); } catch { tail = null; }
  if (tail === null) return report;
  const { lines, truncated } = Array.isArray(tail) ? { lines: tail, truncated: false } : tail;
  report.known = true;
  report.ledgerTruncated = truncated;
  report.totals = { launches: 0, skips: 0, skip_share: 0 };
  const maps = [new Map<string, SkipGroup>(), new Map<string, SkipGroup>()];
  for (const line of lines.slice(-TAIL_LINES)) {
    let row: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(line);
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      row = v as Record<string, unknown>;
    } catch { continue; }
    if (row.event !== 'launch' && !isPrecheckSkipRow(row)) continue;
    const at = typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at) || at < now - hours * HOUR || at > now) continue;
    const skip = row.event !== 'launch';
    bump(report.totals, skip);
    [label(row.repo), label(row.pool ?? row.lane)].forEach((name, i) => {
      const g = maps[i]!.get(name) ?? { name, launches: 0, skips: 0, skip_share: 0 };
      maps[i]!.set(name, g);
      bump(g, skip);
    });
  }
  // Worst first: highest skip share, then most skips, then name.
  const order = (a: SkipGroup, b: SkipGroup): number => b.skip_share - a.skip_share || b.skips - a.skips || a.name.localeCompare(b.name);
  report.by_repo = [...maps[0]!.values()].sort(order);
  report.by_lane = [...maps[1]!.values()].sort(order);
  return report;
}

const line = (g: SkipGroup): string => `${g.name}: ${g.launches} launches, ${g.skips} skips, ${(g.skip_share * 100).toFixed(1)}% skipped`;

export async function cmdFleetSkips(args: string[], read: SkipsReader = readJobsTail, now = Date.now()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nRead the last ${TAIL_LINES} lines within the newest ${TAIL_BYTES / (1024 * 1024)} MiB of jobs.jsonl and report ledgerTruncated when older rows were cut. Over --hours (positive number, default 6) count launches and precheck skips per repo and per lane, worst skip share first. One plain line per repo. Unreadable metrics print unknown.`);
    return 0;
  }
  let hours = 6;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') json = true;
    else if (a === '--hours') {
      const v = args[++i];
      hours = v !== undefined && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
      if (!(hours > 0) || !Number.isFinite(hours)) { console.error(`${usage}\n--hours needs a positive number`); return 2; }
    } else { console.error(usage); return 2; }
  }
  const r = await fleetSkips(read, hours, now);
  if (json) {
    console.log(JSON.stringify(sanitizePublicJson(r)));
    return 0;
  }
  const note = skipsTailNote(r.ledgerTruncated);
  const body = r.totals === null ? 'Skips: unknown (metrics unreadable)'
    : r.by_repo.length ? r.by_repo.map(line).join('\n') : `No launches or skips in the last ${hours} hours.`;
  console.log(sanitizePublicJson([note, body].filter((part): part is string => part !== null).join('\n')));
  return 0;
}
