/** `phm node bridge [--owner <scope>] [--apply] [--json]`: thin handler over the ready.tsv -> node bridge. */
import { nodeBridgeHeldFix, nodeBridgeInertFix, type NodeBridgeReport } from '../core/drive/nodes/ready-bridge.js';

const USAGE = 'Usage: phm node bridge [--owner <scope>] [--apply] [--json]';

/** `$ASHLR_HOME/node-bridge.json` spelled for operators — the real path under
 * a relocated home, contracted to `~` on a default install. The store module
 * loads lazily so --help stays off its graph; the documented spelling is the
 * fallback when resolution itself fails. */
async function bridgeConfigLabel(): Promise<string> {
  try {
    const { ashlrHomePath } = await import('../core/cloud/store.js');
    return ashlrHomePath('node-bridge.json');
  } catch { return '~/.ashlr/node-bridge.json'; }
}

function text(r: NodeBridgeReport, fix: string | null): string {
  const head = `node bridge ${r.mode} owner=${r.owner ?? 'unset'} ${r.inert ? `inert: ${r.inert}` : 'active'}${r.held ? ` held: ${r.held}` : ''}`;
  return [head,
    ...(fix ? [`fix: ${fix}`] : []),
    ...r.nodes.map(n => `node ${n.nodeId} caps=${n.caps.join(',') || '-'} free=${n.freeSlots ?? 'unknown'}/${n.slots ?? 'unknown'}`),
    ...r.rows.map(row => `${row.job} ${row.offload ? `-> ${row.nodeId}` : `stays local: ${row.reasons.join(',')}`}`),
    ...r.leases.map(l => `lease ${l.job} ${l.state} router=${l.routerState ?? 'absent'} next=${l.action}`)].join('\n');
}

export async function cmdNodeBridge(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(`${USAGE}\nDry run by default: lists ready.tsv rows that would offload to a node and why each stays local. --apply runs one claim/reconcile pass (needs ${await bridgeConfigLabel()} enabled).\nAll node commands: phm node --help`); return 0; }
  const json = args.includes('--json');
  // --owner takes the scope as --owner <scope> or --owner=<scope> — the =
  // spelling every other valued phm node flag already takes. It may appear
  // once across spellings, an empty scope is no scope, and the boolean flags
  // never take a value.
  let owner: string | undefined, bad = false;
  for (let i = 0; i < args.length && !bad; i++) {
    const arg = args[i]!;
    if (arg === '--json' || arg === '--apply') continue;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (name !== '--owner') { bad = true; break; }
    const value = inline ?? args[++i];
    if (owner !== undefined || value === undefined || value === '' || (inline === undefined && value.startsWith('--'))) { bad = true; break; }
    owner = value;
  }
  if (bad) {
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'bridge', error: { code: 'usage', message: USAGE, fix: 'Run: phm node bridge --help' } }));
    else console.error(USAGE);
    return 2;
  }
  const { runConfiguredNodeBridge } = await import('../core/drive/nodes/ready-bridge-run.js');
  let report: NodeBridgeReport;
  try {
    report = await runConfiguredNodeBridge({ apply: args.includes('--apply'), ...(owner ? { owner } : {}) });
  } catch (error) {
    // Store and privacy messages in this stack are fixed operator-facing
    // strings; anything else stays masked, as in the node fleet verbs.
    const operatorMessage = /^(?:Invalid |Drive |(?:Universe|Private) storage|Unsafe drive|Cannot create filesystem root|Corrupt drive)/;
    const message = error instanceof Error && operatorMessage.test(error.message)
      ? error.message : 'Node bridge unavailable or misconfigured.';
    // The local bridge reads the same nodes store as the fleet verbs; a
    // state-file failure names that file, not the bridge config.
    const storeState = message === 'Drive nodes state file is corrupt'
      || /^(?:Unsafe drive nodes state|Corrupt drive nodes state|Invalid drive nodes state|Drive nodes state capacity exceeded)$/.test(message);
    let nodesFile = '~/.ashlr/nodes/nodes.json';
    try {
      const { ashlrHomePath } = await import('../core/cloud/store.js');
      nodesFile = `${ashlrHomePath('nodes')}/nodes.json`;
    } catch { /* documented default when home resolution itself fails */ }
    const fix = message === 'Drive nodes state file is corrupt'
      ? `The registry file ${nodesFile} is corrupt and cannot be read. To start a fresh registry — queued jobs and live sessions are lost — move that file aside and retry.`
      : storeState
        ? `The node store file ${nodesFile} failed its integrity checks — unsafe file, damaged JSON, invalid state, or over the 16 MiB bound. Inspect it; if it cannot be repaired, move it aside and rejoin — the store never resets its records on its own.`
        : `Check ${await bridgeConfigLabel()} and the node pool config.`;
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'bridge',
      error: { code: 'error', message, fix } }));
    else console.error(message);
    return 1;
  }
  // An inert report names its reason code; the fix line says what clears it,
  // spelled with the same config path the help and error text use. A held
  // pass never carries inert (it returns before the apply path), so the same
  // fix slot covers whichever blocker the pass hit.
  const fix = report.inert ? nodeBridgeInertFix(report.inert, await bridgeConfigLabel()) : nodeBridgeHeldFix(report.held);
  console.log(json ? JSON.stringify({ schemaVersion: 1, command: 'bridge', ...report, ...(fix ? { fix } : {}) }) : text(report, fix));
  return 0;
}
