import { readRuntimeIdentity, type RuntimeIdentityDeps, UNKNOWN } from '../core/fleet/runtime-identity.js';
import { defaultRuntimeIdentityDeps } from '../core/fleet/runtime-identity-live.js';

const usage = 'Usage: ashlr fleet runtime-identity [--json] [--require-fresh] [--max-age-seconds <number>] [--help]';
const help = `${usage}\n--require-fresh exits 2 unless the state timestamp is fresh and host and asOf are known.\n--max-age-seconds requires fresh evidence with a known age within the positive budget.\nThis does not verify state content, assignment, enqueue, claim access, or dispatch.`;

/** Print sanitized, read-only evidence of which host and build is answering. */
export async function cmdFleetRuntimeIdentity(args: string[], deps?: RuntimeIdentityDeps): Promise<number> {
  const json = args.includes('--json');
  const seen = new Set<string>();
  let maxAge: number | undefined;
  let invalid = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) { invalid = true; break; }
    seen.add(arg);
    if (arg === '--max-age-seconds') {
      const value = args[++i];
      maxAge = value === undefined || value.trim() === '' ? NaN : Number(value);
      if (!Number.isFinite(maxAge) || maxAge <= 0) invalid = true;
    } else if (!['--json', '--require-fresh', '--help', '-h'].includes(arg)) invalid = true;
  }
  invalid ||= seen.has('--help') && seen.has('-h');
  if (invalid) {
    if (json) console.log(JSON.stringify({ error: 'invalid arguments', usage }));
    else console.error(usage);
    return 2;
  }
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return 0; }
  const requireFresh = args.includes('--require-fresh');
  const id = readRuntimeIdentity(deps ?? defaultRuntimeIdentityDeps());
  const fresh = id.fleetState.stale === false && id.host !== UNKNOWN && id.asOf !== UNKNOWN;
  const age = id.fleetState.ageSeconds;
  const withinBudget = maxAge === undefined || (fresh && typeof age === 'number' && Number.isFinite(age) && age >= 0 && age <= maxAge);
  const exitCode = (requireFresh && !fresh) || !withinBudget ? 2 : 0;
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
  if (!withinBudget) lines.push(`age certification failed: fleetState.ageSeconds=${age}, maxAgeSeconds=${maxAge}, fleetState.stale=${f.stale}, host=${id.host}, asOf=${id.asOf}`);
  console.log(lines.join('\n'));
  return exitCode;
}
