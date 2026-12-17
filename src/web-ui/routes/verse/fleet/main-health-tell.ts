import type { RedAgeRow } from '../../../../core/fleet/main-red-age.js';

export function mainRedNeedsTell(row: RedAgeRow): boolean {
  return row.state === 'red';
}

function compactId(id: string): string {
  return id.replace(/\s+/g, ' ').trim().slice(0, 120).trimEnd();
}

export function mainRedTellPrefill(row: RedAgeRow): string {
  const time = row.redMinutes === null ? 'red' : `red ${row.redMinutes} min`;
  const attempts = row.attempts === null ? 'attempts unknown' : `${row.attempts} attempt${row.attempts === 1 ? '' : 's'}`;
  const fix = row.currentJob === null ? '' : `, fix job ${compactId(row.currentJob)}`;
  return `Re main on ${compactId(row.repo)}: ${time}, ${attempts}${fix}. `;
}
