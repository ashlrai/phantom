/** Claim one declared key of an announced bus v2 work-feed job; claims coordinate scope only, never identity or authority. */
import { isAbsolute } from 'node:path';
import { claimBusWorkJob } from '../core/agents/bus-claims.js';
import { frameBusWorkJobClaim } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';

const usage = `Usage: ashlr fleet work-claim --job <id> --lease-ms <1..3600000> [--key <claimKey>] [--owner <label>] [--id <opId>] [--root <absolute>] [--frame <cli>] --json
The fleet spelling of \`phm agents bus work claim --job <id>\` — the same claimBusWorkJob call, so the surfaces can never disagree: the live work feed verifies the job is shown and still open, --key must be one of the job's own declared claimKeys (the default prefers queue:<jobId>, else the first declared key), and the lease lands in the same coordination table every other claim origin shares. --owner is the lease owner routing label, defaulting to PHM_AGENT_ID; --id is the claim operation id feeding the lease source id, default a fresh bus claim op id — on work-claim-next --id is instead the retained-envelope citation filter, the same flag-name split the agents bus verbs keep. acquired returns the job ref, the live holds on the job's other declared claim keys and the fencing token for its acquirer only; conflict names the holder and never the token; every outcome the feed read produced also carries skipped, the tolerant scan's verified damaged-row count, so a claim decided on partial coverage says how complete its verdict was. --frame <cli> (${BUS_CLIS.join(', ')}) marks the echoed job's announcement-authored fields — title, newest status detail, declared dispatch scope/acceptance — as the same bounded untrusted block agents bus work claim --frame produces under the shared JOB CLAIM markers, carried as framed beside the JSON result; only outcomes that resolve a job frame anything. Local coordination only; claims never permit a merge, a push or spending. Exit 0 acquired, 2 invalid or usage, 1 otherwise.`;

export async function cmdFleetWorkClaim(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let root: string | undefined, job: string | undefined, key: string | undefined,
    owner: string | undefined, opId: string | undefined, frame: BusCli | undefined, json = false;
  let leaseMs: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--json' && !json) { json = true; continue; }
    if (!flag.startsWith('-')) { console.error(usage); return 2; }
    if (!['--root', '--job', '--lease-ms', '--key', '--owner', '--id', '--frame'].includes(flag)) {
      console.error(usage); return 2;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { console.error(usage); return 2; }
    if (flag === '--root' && root === undefined) root = value;
    else if (flag === '--job' && job === undefined) job = value;
    else if (flag === '--key' && key === undefined) {
      if (parseClaimKey(value) === undefined) { console.error(usage); return 2; }
      key = value;
    } else if (flag === '--owner' && owner === undefined) owner = value;
    else if (flag === '--id' && opId === undefined) opId = value;
    else if (flag === '--frame' && frame === undefined &&
      (BUS_CLIS as readonly string[]).includes(value)) frame = value as BusCli;
    else if (flag === '--lease-ms' && leaseMs === undefined && /^\d+$/.test(value)) leaseMs = Number(value);
    else { console.error(usage); return 2; }
  }
  if (!json || job === undefined || leaseMs === undefined ||
    (root !== undefined && (!isAbsolute(root) || root.includes('\0')))) {
    console.error(usage); return 2;
  }
  const leaseOwner = owner ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (leaseOwner === undefined) { console.error(usage); return 2; }
  const result = claimBusWorkJob({ job, owner: leaseOwner, leaseMs,
    ...(root === undefined ? {} : { root }),
    ...(key === undefined ? {} : { key }),
    ...(opId === undefined ? {} : { id: opId }) });
  const framed = frame !== undefined && 'job' in result && result.job !== undefined
    ? frameBusWorkJobClaim(frame, result.job) : undefined;
  try { console.log(JSON.stringify(framed === undefined ? result : { ...result, framed })); }
  catch { return 1; }
  return result.status === 'acquired' ? 0 : result.status === 'invalid' ? 2 : 1;
}
