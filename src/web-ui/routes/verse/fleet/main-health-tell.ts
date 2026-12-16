import type { RedAgeRow } from '../../../../core/fleet/main-red-age.js';

export function mainHealthTellPrefill(row: RedAgeRow): string {
  const time = row.redMinutes === null ? 'red, time unknown' : `red ${row.redMinutes} min`;
  const attempts = row.attempts === null ? 'attempts unknown' : `${row.attempts} attempt${row.attempts === 1 ? '' : 's'}`;
  const fix = row.currentJob === null ? '' : `, fix job ${row.currentJob}`;
  return `Re main on ${row.repo}: ${time}, ${attempts}${fix}. `;
}
