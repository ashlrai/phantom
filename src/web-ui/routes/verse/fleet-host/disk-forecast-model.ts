import type { DiskForecast } from '../../../../core/fleet/disk-forecast.js';

const date = (value: string) => new Date(value).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
export function diskForecastCard(f: DiskForecast) {
  let line = 'Disk trend unknown: not enough samples';
  let tone: 'bad' | 'warn' | 'ok' = 'ok';
  if (f.status === 'reached') { line = 'Last reading was at or under 150 GB free'; tone = 'bad'; }
  else if (f.status === 'not-falling') line = 'Free disk is not falling';
  else if (f.status === 'projected' && f.hoursUntilThreshold !== null && f.consumptionGbPerHour !== null && f.crossingAt !== null) {
    const duration = f.hoursUntilThreshold < 1 ? `${Math.ceil(f.hoursUntilThreshold * 60)} min` : `${Math.round(f.hoursUntilThreshold)} h`;
    line = `Free disk reaches 150 GB in about ${duration} from the last reading (${date(f.crossingAt)}) at ${f.consumptionGbPerHour.toFixed(1)} GB/h`;
    tone = f.hoursUntilThreshold < 6 ? 'bad' : f.hoursUntilThreshold < 24 ? 'warn' : 'ok';
  }
  const window = f.observedFrom && f.observedTo ? `${date(f.observedFrom)} – ${date(f.observedTo)}` : 'window unknown';
  const growth = f.growthByCategory?.map(row => `${row.category} +${row.gbPerHour.toPrecision(2)} GB/h`).join(', ');
  const caption = `${f.samples} ${f.samples === 1 ? 'sample' : 'samples'} · ${window} · Confidence: ${f.confidence}`;
  return { line, tone, caption: growth ? `${caption} · Measured growth: ${growth}` : caption };
}
