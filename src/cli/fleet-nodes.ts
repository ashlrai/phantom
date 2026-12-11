/**
 * The phantom.nodes.v1 node inventory: registered nodes with heartbeat
 * freshness, live jobs, advertised slots, capacity holds, self-reported load,
 * caps and gh-auth. The same document GET /api/nodes serves; read-only.
 */
import { formatAge } from '../core/nodes/age.js';
import { buildNodesSnapshot, NODES_SCHEMA } from '../core/nodes/view.js';
import { readConfiguredNodeProfiles } from '../core/drive/nodes/profiles.js';

const usage = 'Usage: ashlr fleet nodes [--json] [--now <ISO-8601>]';

export async function cmdFleetNodes(args: string[]): Promise<number> {
  const json = args.includes('--json');
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return 0;
  }
  let nowMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--now') {
      nowMs = Date.parse(args[++i] ?? '');
      if (Number.isFinite(nowMs)) continue;
    }
    const error = `Invalid arguments. ${usage}`;
    // --json answers with the snapshot's own envelope — schema, readOnly and
    // a string error, the same fields a degraded snapshot carries — while
    // stderr keeps the human line, so a --json consumer never parses prose
    // for the usage verdict.
    if (json) console.log(JSON.stringify({ schema: NODES_SCHEMA, readOnly: true, error }));
    console.error(error);
    return 2;
  }
  const snap = buildNodesSnapshot({ nowMs, profiles: readConfiguredNodeProfiles() });
  if (json) console.log(JSON.stringify(snap));
  else {
    console.log(`Nodes (${snap.nodes.length}) · leader: ${snap.leaderId ?? 'none (no live lease)'} · source: ${snap.sourcePath} · observed: ${snap.observedAt ?? 'unknown'}`);
    for (const n of snap.nodes) {
      // The gh verdict only decides anything where the node advertises the
      // gh cap — the same gate `phm nodes` and `phm nodes doctor` apply — so
      // a node that cannot take GitHub work does not read "gh-auth unknown"
      // as a caveat it never claimed.
      const gh = n.caps.includes('gh') ? `  gh-auth ${n.ghAuth}` : '';
      console.log(`${n.leader ? '★' : ' '} ${n.id}  ${n.role}  ${n.status}  heartbeat ${formatAge(n.heartbeatAgeMs)}  jobs ${n.liveJobs.length}  slots ${n.slots ?? 'unbounded'}${n.held ? `  held=${n.held}` : ''}${n.usage != null ? `  load=${Math.round(n.usage / 10)}%` : ''}${gh}  caps ${n.caps.join(',') || '-'}`);
    }
    if (snap.error) console.log(`! ${snap.error}`);
  }
  return snap.error ? 1 : 0;
}
