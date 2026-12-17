import { useEffect } from 'react';
import { useQuery, useRefetch } from '../../data/hooks.js';
import { codemodeQuery, type CodemodeFamilyView } from './codemode-source.js';
import styles from './CodeModePanel.module.css';

export const CODEMODE_POLL_MS = 60_000;

export function duration(sec: number): string {
  if (sec >= 3600) return (sec / 3600).toFixed(1) + ' h';
  if (sec >= 60) return Math.round(sec / 60) + ' min';
  return Math.round(sec) + ' s';
}

const compact = (x: number): string => (x >= 1_000_000 ? (x / 1_000_000).toFixed(1) + 'M' : x >= 1_000 ? Math.round(x / 1_000) + 'k' : String(x));

const STATE_LABEL: Record<CodemodeFamilyView['state'], string> = {
  promoted: 'Replaying',
  candidate: 'Learning',
  demoted: 'Paused: drift',
  'not-compiled': 'Not compiled',
};

function FamilyRow({ f }: { f: CodemodeFamilyView }) {
  const label = STATE_LABEL[f.state] + (f.version !== null ? ' · v' + f.version : '');
  return <li className={styles.row}>
    <div className={styles.rowHead}>
      <span className={styles.name}>{f.title || f.family}</span>
      <span className={styles.badge} data-state={f.state}>{label}</span>
    </div>
    <p className={styles.detail}>
      {f.agentRuns !== null && f.agentEmptyRuns !== null
        ? f.agentEmptyRuns + ' of ' + f.agentRuns + ' agent runs ended with no change' + (f.medianEmptyWallS !== null ? ', typically after ' + duration(f.medianEmptyWallS) : '') + (f.medianEmptyTokens !== null ? ' and ' + compact(f.medianEmptyTokens) + ' tokens' : '') + '.'
        : 'No agent baseline yet.'}
      {f.state === 'candidate' && f.evidenceRuns !== null && f.minRuns !== null ? ' Needs ' + f.minRuns + ' runs that show the same steps; has ' + f.evidenceRuns + '.' : ''}
    </p>
    <p className={styles.detail}>
      {f.replays ? 'Settled ' + f.settled + ' of ' + f.replays + ' with no model · saved ' + duration(f.wallSavedS) + (f.tokensSaved !== null ? ' and ' + compact(f.tokensSaved) + ' tokens' : '') : 'No replays yet.'}
    </p>
  </li>;
}

/** Code mode: recurring jobs compiled into scripts that run with no model. Polls GET /api/app/codemode. */
export function CodeModePanel() {
  const query = useQuery(codemodeQuery);
  const refetch = useRefetch(codemodeQuery);
  useEffect(() => {
    const timer = window.setInterval(refetch, CODEMODE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refetch]);
  const feed = query.data;
  return <section className={styles.panel} aria-labelledby="codemode-title">
    <div className={styles.heading}>
      <h2 id="codemode-title">Code mode</h2>
      <p>Repeat jobs compiled into scripts that run without a model. Anything a script cannot settle goes to an agent on the cheapest free lane.</p>
    </div>
    {query.status === 'error' && !feed ? <p role="alert" className={styles.muted}>Code mode data unavailable.</p> : null}
    {!feed ? (query.status === 'error' ? null : <p className={styles.muted}>Loading code mode...</p>) : <>
      <p className={styles.totals} aria-label="Code mode totals">
        <strong>{feed.settled}</strong> of {feed.replays} jobs settled without a model · <strong>{duration(feed.wallSavedS)}</strong> agent time saved · tokens saved <strong>{feed.tokensSaved !== null ? compact(feed.tokensSaved) : 'unknown'}</strong>
      </p>
      {feed.families.length ? <ul className={styles.list} aria-label="Compiled job families">{feed.families.map((f) => <FamilyRow key={f.family} f={f} />)}</ul>
        : <p className={styles.muted}>No job families compiled yet.</p>}
    </>}
  </section>;
}
