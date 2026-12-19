import { useQuery } from '../../../data/hooks.js';
import { teamQuery } from '../fleet-team/TeamPane.js';
import { teamPaneReadState } from '../fleet-team/team-pane-read.js';
import styles from './fleet-org.module.css';

/** Team row in the org view: the same people as `phm team --json`, with the pools each brings. Joining another computer is `phm node join`. A failed refresh keeps the last people and says so. */
export function TeamRow({ visible }: { visible: boolean }) {
  const read = useQuery(teamQuery, { enabled: visible, freshMs: 0 });
  const people = read.data?.people;
  const shown = teamPaneReadState({ status: read.status, hasData: people !== undefined, error: read.error, updatedAt: read.updatedAt, nowMs: Date.now() });
  return <section className={styles.tier} aria-label="Team">
    <h3 className={styles.title}>Team</h3>
    {people === undefined || shown.show !== 'data' ? <p className={styles.quiet}>{shown.show === 'error-only' ? 'Team unknown.' : 'Reading the team…'}</p>
      : people.length === 0 ? <p className={styles.quiet}>Just you. Add a co-founder with phm team add.</p>
      : <ul className={styles.machines}>{people.map(p => <li className={styles.machine} key={p.id}>
        <strong>{p.displayName}</strong> · pools: {p.lanes.length ? p.lanes.join(', ') : 'none'}{p.poolSharePct === undefined ? '' : ` · ${p.poolSharePct}% share`}
      </li>)}</ul>}
    {shown.show === 'data' && shown.failureNote !== null && <p className={styles.quiet} role="status">{shown.failureNote}</p>}
  </section>;
}
