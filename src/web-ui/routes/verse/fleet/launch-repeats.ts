export const LAUNCH_REPEATS_SHOWN = 3;

export interface RepeatRow {
  job: string;
  line: string;
  title: string;
}

function isLabel(value: unknown): value is string {
  return typeof value === 'string' && /^[\w][\w.@-]*$/.test(value);
}

export function launchRepeatRows(report: unknown): { rows: RepeatRow[]; more: number; known: boolean } {
  const rows: RepeatRow[] = [];
  if (typeof report !== 'object' || report === null ||
      !('schema' in report) || report.schema !== 'fleet.launches.v1' ||
      !('metrics' in report) || report.metrics !== 'ok' ||
      !('repeat_jobs' in report) || !Array.isArray(report.repeat_jobs)) {
    return { rows, more: 0, known: false };
  }

  let more = 0;
  for (const entry of report.repeat_jobs) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { job, launches, lanes, minutes_spent, prs, suggest } = entry as Record<string, unknown>;
    if (!isLabel(job) || job.length >= 120 || typeof launches !== 'number' ||
        !Number.isInteger(launches) || launches < 1) continue;
    if (rows.length === LAUNCH_REPEATS_SHOWN) {
      more++;
      continue;
    }

    const laneNames = Array.isArray(lanes) ? lanes.filter(isLabel).join(' and ') : '';
    const time = typeof minutes_spent === 'number' && Number.isFinite(minutes_spent) && minutes_spent >= 0
      ? `${Math.round(minutes_spent)} min` : 'time unknown';
    let prText = 'PR count unknown';
    if (typeof prs === 'number' && Number.isInteger(prs) && prs >= 0) {
      prText = prs === 0 ? 'no PR came out' : `${prs} PR${prs === 1 ? '' : 's'} came out, none merged`;
    }
    rows.push({
      job,
      line: `${job}: ${launches} start${launches === 1 ? '' : 's'} on ${laneNames || 'an unknown lane'}, ${time}, ${prText}`,
      title: typeof suggest === 'string' ? suggest : '',
    });
  }
  return { rows, more, known: true };
}
