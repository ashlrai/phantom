import type { PoolRow } from '../../../../core/fleet/pools-view.js';
import { span } from './pools-board-model.js';

export function poolNeedsTell(row: PoolRow): boolean {
  return row.verdict === 'slow down' || (row.wasteAlert === true && row.projectedUnusedPct !== null);
}

const percent = (value: number | null, unit = '%'): string => value === null ? 'unknown' : `${value}${unit}`;

/** Prefill from the pool's reported pace and projection, using only the fields needed to explain the alert. */
export function poolTellPrefill(row: PoolRow): string {
  const id = row.id.replace(/\s+/g, ' ').trim().slice(0, 80).trimEnd();
  const burn = `burn ${percent(row.burnPctPerHour, '%/h')} vs ${percent(row.burnTargetPctPerHour, '%/h')} needed`;
  if (row.verdict === 'slow down') {
    const emptyMs = Date.parse(row.projectedEmptyAt ?? '');
    const empty = Number.isFinite(emptyMs)
      ? new Date(emptyMs).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/\s+/g, ' ')
      : 'before reset';
    return `Re pool ${id}: runs dry early (${percent(row.usedPct)} used, empty ${empty}, ${burn}). `;
  }
  const unused = row.projectedUnusedPct === null ? null : Math.round(row.projectedUnusedPct);
  const reset = row.hoursLeft === null ? 'unknown' : span(row.hoursLeft);
  return `Re pool ${id}: ${percent(unused)} will go unused at reset in ${reset}, ${burn}${row.held === true ? '; lane is held' : ''}. `;
}
