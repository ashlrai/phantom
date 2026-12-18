import { defaultRuntimeIdentityDeps, readRuntimeIdentity, type RuntimeIdentityDeps, UNKNOWN } from '../core/fleet/runtime-identity.js';

const usage = 'Usage: ashlr fleet runtime-identity [--json] [--require-fresh] [--help]';
const help = `${usage}\n--require-fresh exits 2 unless the state timestamp is fresh and host and asOf are known.\nThis does not verify state content, assignment, enqueue, claim access, or dispatch.`;

/** Print sanitized, read-only evidence of which host and build is answering. */
export async function cmdFleetRuntimeIdentity(args: string[], deps: RuntimeIdentityDeps = defaultRuntimeIdentityDeps()): Promise<number> {
  const json = args.includes('--json');
  const allowed = new Set(['--json', '--require-fresh', '--help', '-h']);
  const invalid = args.some(arg => !allowed.has(arg)) || new Set(args).size !== args.length ||
    (args.includes('--help') && args.includes('-h'));
  if (invalid) {
    if (json) console.log(JSON.stringify({ error: 'invalid arguments', usage }));
    else console.error(usage);
    return 2;
  }
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0; }
  const requireFresh = args.includes('--require-fresh');
  const id = readRuntimeIdentity(deps);
  const fresh = id.fleetState.stale === false && id.host !== UNKNOWN && id.asOf !== UNKNOWN;
  const exitCode = requireFresh && !fresh ? 2 : 0;
  if (json) { console.log(JSON.stringify(id, null, 2)); return exitCode; }
  const f = id.fleetState;
  const lines = [
    `host: ${id.host}`,
    `platform: ${id.platform}`,
    `asOf: ${id.asOf}`,
    `installedVersion: ${id.installedVersion}`,
    `sourceVersion: ${id.sourceVersion}`,
    `versionDrift: ${id.versionDrift}`,
    `fleetState.path: ${f.path}`,
    `fleetState.mtime: ${f.mtime}`,
    `fleetState.ageSeconds: ${f.ageSeconds}`,
    `fleetState.stale: ${f.stale}`,
    `tailnetName: ${id.tailnetName}`,
    ...id.reasons.map(reason => `reason: ${reason}`),
  ];
  if (requireFresh && !fresh) {
    lines.push(`freshness cannot be certified: fleetState.stale=${f.stale}, host=${id.host}, asOf=${id.asOf}`);
  }
  console.log(lines.join('\n'));
  return exitCode;
}
