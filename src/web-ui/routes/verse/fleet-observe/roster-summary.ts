import type { ObserveRosterRow } from './observe-model.js';

/** A session is blocked when it reports at least one non-blank blocker. */
export function isBlockedRow(row: ObserveRosterRow): boolean {
  return row.blockers.trim() !== '';
}

/** One-line headline for the "All agents" table: how many sessions, how many stuck, how many unowned. */
export function rosterSummary(rows: readonly ObserveRosterRow[]): { total: number; blocked: number; ownerUnknown: number; text: string | null } {
  const total = rows.length;
  const blocked = rows.filter(isBlockedRow).length;
  const ownerUnknown = rows.filter((row) => row.ownership === null).length;
  if (total === 0) return { total, blocked, ownerUnknown, text: null };
  const parts = [total === 1 ? '1 session' : `${total} sessions`];
  if (blocked > 0) parts.push(`${blocked} blocked`);
  if (ownerUnknown > 0) parts.push(`${ownerUnknown} owner unknown`);
  return { total, blocked, ownerUnknown, text: parts.join(' · ') };
}
