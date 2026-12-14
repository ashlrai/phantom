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

/** `$ASHLR_HOME/nodes` spelled for operators — the same home-contracted
 * spelling the node store's own fleet-verb failures print, so a relocated
 * $ASHLR_HOME names its real store instead of the default ~/.ashlr one.
 * Resolved lazily so --help and healthy reports pay nothing; the documented
 * spelling is the fallback when resolution itself fails. */
async function nodesStoreDirLabel(): Promise<string> {
  try {
    const { ashlrHomePath } = await import('../core/cloud/store.js');
    return ashlrHomePath('nodes');
  } catch { return '~/.ashlr/nodes'; }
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
  const seen = new Set<string>();
  for (let i = 0; i < args.length && !bad; i++) {
    const arg = args[i]!;
    if (arg === '--json' || arg === '--apply') {
      // The boolean switches are once-only like --owner: a doubled spelling is
      // a usage error, the same refusal every other phm node verb gives.
      if (seen.has(arg)) { bad = true; break; }
      seen.add(arg); continue;
    }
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
    const operatorMessage = /^(?:Invalid |Drive |(?:Universe|Private) storage|Unsafe drive|Cannot create filesystem root)/;
    const message = error instanceof Error && operatorMessage.test(error.message)
      ? error.message : 'Node bridge unavailable or misconfigured.';
    // The local bridge reads the same ~/.ashlr/nodes store as the fleet verbs;
    // its state-file failures get the same file fix, not the config fix.
    const storeState = /^(?:Unsafe drive nodes state|Drive nodes state file is corrupt|Invalid drive nodes state|Drive nodes state capacity exceeded)$/.test(message);
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'bridge',
      error: { code: 'error', message,
        fix: storeState
          ? `The node store file ${await nodesStoreDirLabel()}/nodes.json failed its integrity checks — unsafe file, damaged JSON, invalid state, or over the 16 MiB bound. Inspect it; if it cannot be repaired, move it aside and rejoin — the store never resets its records on its own.`
          : `Check ${await bridgeConfigLabel()} and the node pool config.` } }));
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
