import type { NodesSnapshot } from '../../../core/nodes/view.js';
import { formatAge } from '../../../core/nodes/age.js';
import { StatusBadge, type Tone } from '../../components/primitives/StatusBadge.js';
import { apiGet } from '../../data/client.js';
import { useQuery, useRefetch } from '../../data/hooks.js';
import type { QueryDef } from '../../data/queries.js';
import { usePollWhileVisible } from '../verse/shell/section-visibility.js';
import panel from './Panel.module.css';
import styles from './NodesPanel.module.css';

export const nodesQuery: QueryDef<NodesSnapshot> = {
  key: 'nodes', fetch: (signal) => apiGet<NodesSnapshot>('/api/nodes', signal),
};

// Node health includes down, which the shared run-status palette does not map.
const NODE_TONE: Record<string, Tone> = { ready: 'success', stale: 'warning', down: 'danger', unknown: 'unknown', offline: 'danger' };

/** The node's advertised capacity signals — slot bound, last reported hold and
 * self-reported load — joined for the roster's second line, or null when the
 * record carries none of them (a never-joined profile host, for example). */
function nodeCapacityNote(n: NodesSnapshot['nodes'][number]): string | null {
  const parts = [n.slots != null ? `${n.slots} slots` : null, n.held != null ? n.held : null,
    n.usage != null ? `${Math.round(n.usage / 10)}% load` : null].filter((s): s is string => s !== null);
  return parts.length ? parts.join(' · ') : null;
}

/** Nodes that joined this fleet. Same projection as `phm fleet nodes --json`; no credentials are ever in it. */
export function NodesPanel() {
  const query = useQuery(nodesQuery);
  const refetch = useRefetch(nodesQuery);
  usePollWhileVisible(refetch, 15_000);
  const snap = query.data;
  return (
    <details className={panel.panel} data-state-key="fleet-dashboard-nodes">
      <summary className={panel.panelHeader}>
        <span className={panel.panelTitle}>Nodes{snap ? ` (${snap.nodes.length})` : ''}</span>
        {snap ? <span className={styles.leaderNote}>{snap.leaderId ? `Leader: ${snap.leaderId}` : 'No live leader lease'}</span> : null}
      </summary>
      <div className={panel.panelBody}>
        {query.status === 'error' && !snap ? (
          <p role="alert">Nodes unavailable. Run <code>phm fleet nodes</code> in a terminal to see why, then reload.</p>
        ) : !snap ? (
          <p role="status">Loading nodes...</p>
        ) : snap.nodes.length === 0 ? (
          <p className={panel.emptyState}>
            {snap.error ? <span role="alert">Node inventory: {snap.error}. Run <code>phm fleet nodes</code> to inspect the inventory.</span> : <>No nodes have joined. Run <code>phm node join</code> on a machine to add it.</>}
          </p>
        ) : (
          <>
            <div className={styles.scroll}>
              <table className={styles.table}>
                <caption className={styles.caption}>Nodes, heartbeat age and live jobs</caption>
                <thead>
                  <tr>
                    <th scope="col">Node</th><th scope="col">Role</th><th scope="col">Status</th>
                    <th scope="col">Heartbeat</th><th scope="col">Live jobs</th><th scope="col">gh auth</th><th scope="col">Caps</th>
                  </tr>
                </thead>
                <tbody>
                  {snap.nodes.map((n) => (
                    <tr key={n.id}>
                      <th scope="row">{n.id}{n.leader ? <span className={styles.leader} title="Holds the fleet lease"> ★ leader</span> : null}
                        {n.owners.length ? <small>{n.owners.join(', ')}</small> : null}
                        {n.profile ? <small>{n.profile.label}: max {n.profile.maxCliAgents} agents{n.profile.localModels ? '' : ', no local models'}</small> : null}
                        {nodeCapacityNote(n) ? <small>{nodeCapacityNote(n)}</small> : null}</th>
                      <td>{n.role}</td>
                      <td><StatusBadge status={n.status} tone={NODE_TONE[n.status]} /></td>
                      <td>{n.heartbeatAgeMs === null ? 'no heartbeat' : `${formatAge(n.heartbeatAgeMs)} ago`}</td>
                      <td>{n.liveJobs.length}</td>
                      <td>{n.ghAuth}</td>
                      <td>{n.caps.join(', ') || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {snap.error ? <p role="alert" className={styles.problem}>{snap.error}</p> : null}
          </>
        )}
      </div>
    </details>
  );
}
