/**
 * learn/harness-outcomes.ts — per harness version: what its dispatches became.
 *
 * A read-only projection of the fleet runtime journal. Dispatch rows carry the
 * harnessVersionId they ran with (fleet-runtime-journal.proposalHarnessIndex
 * reads the same field); landing rows say which proposals merged. Nothing is
 * written and nothing here can change what is in force.
 *
 * Unknown is null, never 0: a version with no priced dispatch has no median
 * cost, one with no merge has no time to merge. Rows from before the harness
 * was wired (harnessVersionId absent) prove nothing and are left out.
 */
import { readJournalSince, type FleetJournalRecord } from '../fleet/fleet-runtime-journal.js';
import type { HarnessOutcomeRowV1, HarnessOutcomesV1 } from './harness-types.js';

export const HARNESS_OUTCOMES_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Pure: journal rows (any order) → one row per harness version seen in the window. */
export function projectHarnessOutcomes(rows: readonly FleetJournalRecord[], now: Date = new Date()): HarnessOutcomesV1 {
  const sinceMs = now.getTime() - HARNESS_OUTCOMES_WINDOW_DAYS * DAY_MS;

  // Proposal → time of its merge; a later revert un-merges it.
  const mergedAt = new Map<string, number>();
  const landings = rows
    .filter((r): r is Extract<FleetJournalRecord, { type: 'landing' }> => r.type === 'landing' && !!r.proposalId)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const l of landings) {
    if (l.kind === 'merge') mergedAt.set(l.proposalId!, Date.parse(l.at));
    else mergedAt.delete(l.proposalId!);
  }

  const groups = new Map<string | null, { dispatches: number; merges: number; costs: number[]; mergeMs: number[] }>();
  for (const row of rows) {
    if (row.type !== 'dispatch' || !row.dispatched || row.harnessVersionId === undefined) continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at <= sinceMs) continue;
    let g = groups.get(row.harnessVersionId);
    if (!g) groups.set(row.harnessVersionId, (g = { dispatches: 0, merges: 0, costs: [], mergeMs: [] }));
    g.dispatches += 1;
    // Zero spend means unmetered here, not free.
    if (typeof row.spentUsd === 'number' && Number.isFinite(row.spentUsd) && row.spentUsd > 0) g.costs.push(row.spentUsd);
    const merged = row.proposalId ? mergedAt.get(row.proposalId) : undefined;
    if (merged !== undefined && Number.isFinite(merged)) {
      g.merges += 1;
      if (merged >= at) g.mergeMs.push(merged - at);
    }
  }

  const out: HarnessOutcomeRowV1[] = [...groups].map(([versionId, g]) => ({
    versionId,
    dispatches: g.dispatches,
    merges: g.merges,
    mergeRate: g.dispatches > 0 ? g.merges / g.dispatches : null,
    medianCostUsd: median(g.costs),
    medianWallMs: median(g.mergeMs),
  }));
  // Baseline first, then by volume.
  out.sort((a, b) => (a.versionId === null ? -1 : b.versionId === null ? 1 : b.dispatches - a.dispatches));
  return { windowDays: HARNESS_OUTCOMES_WINDOW_DAYS, rows: out };
}

/** Reads the journal off the request path; an unreadable journal is an empty projection. */
export async function readHarnessOutcomes(
  now: Date = new Date(),
  read: typeof readJournalSince = readJournalSince,
): Promise<HarnessOutcomesV1> {
  const rows = await read(now.getTime() - HARNESS_OUTCOMES_WINDOW_DAYS * DAY_MS).catch(() => []);
  return projectHarnessOutcomes(rows, now);
}
