import type { FleetRepoRow } from '../../../../core/fleet/fleet-types.js';
import { formatMetric } from '../../../components/charts/format-metric.js';

export const QUIET_AFTER_MS = 24 * 60 * 60 * 1000;

export function isQuietRepo(row: FleetRepoRow, now: number): boolean {
  if (row.stage === null || row.holds.length > 0) return false;
  if (row.lastMergeAt === null) return true;
  const lastMerge = Date.parse(row.lastMergeAt);
  return !Number.isFinite(lastMerge) || now - lastMerge > QUIET_AFTER_MS;
}

export function orderReposForAttention(rows: readonly FleetRepoRow[], now: number): FleetRepoRow[] {
  const held: FleetRepoRow[] = [];
  const quiet: FleetRepoRow[] = [];
  const inGrant: FleetRepoRow[] = [];
  const outsideGrant: FleetRepoRow[] = [];
  for (const row of rows) {
    if (row.holds.length > 0) held.push(row);
    else if (isQuietRepo(row, now)) quiet.push(row);
    else if (row.stage !== null) inGrant.push(row);
    else outsideGrant.push(row);
  }
  return [...held, ...quiet, ...inGrant, ...outsideGrant];
}

export function repoAttentionSummary(rows: readonly FleetRepoRow[], now: number): string {
  let held = 0;
  let quiet = 0;
  for (const row of rows) {
    if (row.holds.length > 0) held++;
    else if (isQuietRepo(row, now)) quiet++;
  }
  const parts = [`${formatMetric(rows.length)} enrolled`];
  if (held > 0) parts.push(`${formatMetric(held)} held`);
  if (quiet > 0) parts.push(`${formatMetric(quiet)} no merge in 24 h`);
  return parts.join(' · ');
}
