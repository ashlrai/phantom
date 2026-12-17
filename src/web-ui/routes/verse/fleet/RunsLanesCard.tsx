import { useId } from 'react';
import { EmptyState } from '../../../components/primitives/EmptyState.js';
import { SkeletonLine } from '../../../components/primitives/Skeleton.js';
import { StatusBadge } from '../../../components/primitives/StatusBadge.js';
import { runQuery } from '../../../data/cache.js';
import { useQuery } from '../../../data/hooks.js';
import { useNow } from '../autonomy/use-ticker.js';
import { openDockPane } from '../dock/dock-store.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import { laneShort } from './lane-label.js';
import { laneNeedsTell, laneTellPrefill } from './lane-tell.js';
import { headerExtras, headerText, laneFill, laneNote, sortLanes } from './runs-lanes-model.js';
import { runsLanesQuery } from './runs-lanes-queries.js';
import { tickStaleness } from './tick-staleness.js';
import { notInBuild } from './workers-card-queries.js';
import styles from './runs-lanes.module.css';

export function RunsLanesCard() {
  const id = useId();
  const read = useQuery(runsLanesQuery);
  const now = useNow();
  usePollWhileVisible(() => { void runQuery(runsLanesQuery.key, () => runsLanesQuery.fetch()); }, 5_000, { enabled: !notInBuild(read.error) });
  const data = read.data;
  const tick = data ? tickStaleness(data.lastTick, now) : null;
  const canTell = !read.error && tick?.level === 'fresh';
  const extras = data ? headerExtras(data, now) : [];
  return <section className={styles.panel} aria-labelledby={id}>
    <header className={styles.header}><h2 id={id}>Lanes on this Mac</h2>
      {data ? <span data-level={tick?.level}>{headerText(data, now)}</span> : null}
      {extras.length ? <span data-testid="lanes-header-extras">{extras.join(' · ')}</span> : null}
    </header>
    {data && data.sources.runsDir !== 'healthy' ? <StatusBadge status="degraded">runs directory {data.sources.runsDir}</StatusBadge> : null}
    {read.error ? <EmptyState compact title="Lane refresh unavailable" body={notInBuild(read.error) ? 'The runs API is not in this build yet.' : 'Unable to read live lanes. Any rows below are from the last successful read.'} /> : null}
    {read.status === 'loading' ? <SkeletonLine /> : data ? data.lanes.length === 0 ? <p>No lanes reported on this Mac.</p>
      : <div className={styles.scroll}><table><thead><tr>{['Lane', 'Running/Target', 'Queued', 'Tokens 1h', 'Merged 24h', 'Note'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{sortLanes(data.lanes).map(lane => <tr key={lane.lane}>
          <th scope="row" title={lane.lane}><button type="button" className={styles.linkButton} onClick={() => openDockPane('fleet-lanes')} aria-label={`Open Lanes pane for ${lane.lane}`}>{laneShort(lane.lane)}</button></th><td>{laneFill(lane)}</td>
          <td title={laneNote(lane)}>{lane.queued > 0 ? <button type="button" className={styles.linkButton} onClick={() => openDockPane('fleet-queue')} aria-label={`Open Queue pane, ${lane.queued} queued in ${lane.lane}`}>{lane.queued}</button> : lane.queued}</td>
          <td>{lane.tokensLastHour ?? '—'}</td><td>{lane.merged24h ?? '—'}</td>
          <td>{laneNote(lane)}
            {canTell && laneNeedsTell(lane) ? <> <button
              type="button"
              className={styles.linkButton}
              aria-label={`Tell the leaders about lane ${lane.lane}`}
              onClick={() => openInterjectDialog({ prefill: laneTellPrefill(lane) })}
            >Tell the leaders</button></> : null}
          </td>
        </tr>)}</tbody></table></div> : null}
  </section>;
}
