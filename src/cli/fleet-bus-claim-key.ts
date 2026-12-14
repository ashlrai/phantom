/** Acquire, renew or release a raw v2 claim key against the coordination table; claims coordinate scope only, never identity or authority. */
import { isAbsolute } from 'node:path';
import { busClaimExitCode, executeBusClaimBody, newBusClaimOpId, type BusClaimResult } from '../core/agents/bus-claims.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';

const usage = `Usage: ashlr fleet bus-claim-key acquire --key <claimKey> --lease-ms <1..3600000> [--owner <label>] [--id <opId>] [--root <absolute>] --json
renew --key <claimKey> --token <claim-token> --lease-ms <1..3600000> [--id <opId>] [--root <absolute>] --json
release --key <claimKey> --token <claim-token> --outcome <released|completed> [--id <opId>] [--root <absolute>] --json
The fleet spelling of \`phm agents bus claim acquire|renew|release\` and the claim op \`ashlr_agent_bus_claim\` serves over MCP — every spelling dispatches to the same executeBusClaimBody against the same coordination table, so the surfaces can never disagree: acquire leases the key for --owner (default PHM_AGENT_ID) for --lease-ms and answers the fencing token to the acquirer only; renew extends the live lease the token names; release settles it released or completed. --key must be a v2 claim key (repo:, path:, queue: or pr:) whose overlaps decide conflicts against every other claim origin; conflict names the holder and never the token; --id is the claim operation id feeding the lease source id, default a fresh bus claim op id, so a retried acquire replays its receipt instead of double-leasing. Flags an op does not take are usage errors, the same per-op scoping the MCP adapter enforces. Local coordination only; claims never permit a merge, a push or spending. Exit 0 on acquired/renewed/released/completed, 2 on invalid or usage, 1 otherwise.`;

const OPS = ['acquire', 'renew', 'release'] as const;
type ClaimOp = (typeof OPS)[number];
const RELEASE_OUTCOMES = ['released', 'completed'] as const;

export async function cmdFleetBusClaimKey(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  const op = args[0] as ClaimOp | undefined;
  if (op === undefined || !(OPS as readonly string[]).includes(op)) { console.error(usage); return 2; }
  const allowed = op === 'acquire'
    ? ['--key', '--lease-ms', '--owner', '--id', '--root']
    : op === 'renew'
      ? ['--key', '--token', '--lease-ms', '--id', '--root']
      : ['--key', '--token', '--outcome', '--id', '--root'];
  const values = new Map<string, string>();
  let json = false;
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--json' && !json) { json = true; continue; }
    if (!flag.startsWith('-') || !allowed.includes(flag) || values.has(flag)) { console.error(usage); return 2; }
    const value = args[++i];
    if (!value || value.startsWith('--')) { console.error(usage); return 2; }
    values.set(flag, value);
  }
  const key = values.get('--key');
  if (!json || key === undefined || parseClaimKey(key) === undefined) { console.error(usage); return 2; }
  const root = values.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { console.error(usage); return 2; }
  const opId = values.get('--id');
  const leaseMsRaw = values.get('--lease-ms');
  if (leaseMsRaw !== undefined && !/^\d+$/.test(leaseMsRaw)) { console.error(usage); return 2; }
  const leaseMs = leaseMsRaw === undefined ? undefined : Number(leaseMsRaw);
  let body: Record<string, unknown>;
  if (op === 'acquire') {
    const owner = values.get('--owner') ?? (process.env['PHM_AGENT_ID'] || undefined);
    if (owner === undefined || leaseMs === undefined) { console.error(usage); return 2; }
    body = { kind: 'work.claim', op, claimKey: key, owner, leaseMs };
  } else if (op === 'renew') {
    const token = values.get('--token');
    if (token === undefined || leaseMs === undefined) { console.error(usage); return 2; }
    body = { kind: 'work.claim', op, claimKey: key, token, leaseMs };
  } else {
    const token = values.get('--token'), outcome = values.get('--outcome');
    if (token === undefined || outcome === undefined ||
      !(RELEASE_OUTCOMES as readonly string[]).includes(outcome)) { console.error(usage); return 2; }
    body = { kind: 'work.release', claimKey: key, token, outcome };
  }
  const result: BusClaimResult = executeBusClaimBody(body, opId ?? newBusClaimOpId(),
    root === undefined ? {} : { root }) ?? { v: 2, status: 'invalid' };
  try { console.log(JSON.stringify(result)); }
  catch { return 1; }
  return busClaimExitCode(result);
}
