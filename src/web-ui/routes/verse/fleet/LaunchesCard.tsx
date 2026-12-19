/** Fleet view card: jobs started per hour, wasted starts, the longest gap and the top change, from `phm fleet launches --json`. */
import { useId } from 'react';
import type { LaunchRateReport } from '../../../../core/fleet/launch-rate.js';
import { apiGet } from '../../../data/client.js';
import { useQuery, useRefetch } from '../../../data/hooks.js';
import type { QueryDef } from '../../../data/queries.js';
import { openDockPane } from '../dock/dock-store.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { launchRepeatTellPrefill } from './launch-repeat-tell.js';
import { launchRepeatRows } from './launch-repeats.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import styles from './runs-lanes.module.css';

export const launchesQuery: QueryDef<LaunchRateReport> = {
  key: 'verse-fleet-runs-launches-24',
  fetch: signal => apiGet<LaunchRateReport>('/api/verse/fleet/runs/launches?hours=24', signal),
};

/** Same words as the CLI's gap text ("45 m", "2 h 10 m"); the core module reads files, so it stays out of the browser bundle. */
export function gapWords(minutes: number): string {
  const whole = Math.round(minutes), h = Math.floor(whole / 60), m = whole % 60;
  return h === 0 ? `${m} m` : m === 0 ? `${h} h` : `${h} h ${m} m`;
}

export function LaunchesCard() {
  const id = useId();
  const read = useQuery(launchesQuery);
  const refresh = useRefetch(launchesQuery);
  usePollWhileVisible(refresh, 60_000);
  // An older server or an error body is not a measurement.
  const report = read.data?.schema === 'fleet.launches.v1' ? read.data : null;
  const known = report !== null && report.metrics === 'ok';
  const shown = (value: number | null | undefined): string => value === null || value === undefined || !known ? 'unknown' : String(value);
  const gap = known && report.longest_gap ? gapWords(report.longest_gap.minutes) : 'unknown';
  const repeats = launchRepeatRows(report);
  return <section className={styles.panel} aria-labelledby={id} data-testid="launches-card">
    <header className={styles.header}><h2 id={id}>Job starts, last 24 h</h2>
      <span>Same as <code>phm fleet launches --json</code></span></header>
    {report ? <>
      <dl className={styles.numbers} aria-label="Start rate">
        <div><dt>Starts per hour</dt><dd>{shown(report.starts_per_hour)}</dd></div>
        <div><dt>Wasted starts</dt><dd>{known ? `${report.wasted_starts} of ${report.starts}` : 'unknown'}</dd></div>
        <div><dt>Longest gap</dt><dd>{gap}</dd></div>
      </dl>
      <p role="status">{report.recommendations[0] ?? 'Nothing to change.'}</p>
      {repeats.known && repeats.rows.length > 0 && <>
        <h3>Relaunched with no merge</h3>
        <ul aria-label="Relaunched with no merge">
          {repeats.rows.map(row => <li key={row.job} title={row.title}>
            <button type="button" className={styles.linkButton} onClick={() => { requestWorkerLogJob(row.job); openDockPane('worker-log'); }}>{row.job}</button>
            {row.line.slice(row.job.length)}
            {read.status !== 'error' && <> <button type="button" className={styles.linkButton} aria-label={`Tell the leaders about job ${row.job}`} onClick={() => openInterjectDialog({ prefill: launchRepeatTellPrefill(row) })}>Tell the leaders</button></>}
          </li>)}
        </ul>
        {repeats.more > 0 && <p>and {repeats.more} more (<code>phm fleet relaunches --json</code> lists all)</p>}
      </>}
      {read.status === 'error' ? <p role="status">Could not refresh. Showing the last reading.</p> : null}
    </> : <p role="status">{read.status === 'error' || read.data ? 'Job starts: unknown (the report could not be read).' : 'Reading job starts…'}</p>}
  </section>;
}
