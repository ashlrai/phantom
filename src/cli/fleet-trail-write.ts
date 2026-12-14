/**
 * The stigmergy trail claim lifecycle on the fleet surface. Claim, beat
 * and release dispatch to the same claimTrail, beatTrail and releaseTrail
 * cores `phm trail claim`, `beat` and `release` and the
 * `ashlr_agent_bus_trail_write` MCP ops run, against the same
 * <ashlr home>/stigmergy marker store and shared coordination table, so
 * the surfaces can never disagree; claims coordinate scope only, never
 * identity or authority.
 */
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';
import {
  AGENT_BUS_TRAIL_WRITE_OPS, trailWriteResult,
  type AgentBusTrailWriteOp,
} from '../core/agents/bus-trail-write-mcp.js';
import {
  beatTrail, claimTrail, releaseTrail, TrailError,
  type TrailAcquireResult, type TrailMutateResult, type TrailReleaseResult,
} from '../core/stigmergy.js';

const OPS = AGENT_BUS_TRAIL_WRITE_OPS;
const RELEASE_OUTCOMES = ['released', 'completed'] as const;
/** The fencing-token grammar `phm trail beat|release` enforces — 64 lowercase hex chars. */
const TRAIL_TOKEN = /^[a-f0-9]{64}$/;

const usage = `Usage: ashlr fleet trail-write claim --key <claimKey> [--owner <label>] [--job <id>] [--lease-ms <1..3600000>] [--note <text>] [--worktree <dir>] [--json]
       ashlr fleet trail-write beat --key <claimKey> --token <64-hex> [--note <text>] [--lease-ms <1..3600000>] [--json]
       ashlr fleet trail-write release --key <claimKey> --token <64-hex> [--outcome released|completed] [--json]
The fleet spelling of \`phm trail claim\`, \`beat\` and \`release\` and the
claim/beat/release ops \`ashlr_agent_bus_trail_write\` serves over MCP — every
spelling dispatches
to the same claimTrail/beatTrail/releaseTrail cores against the same
<ashlr home>/stigmergy marker store and the same shared coordination table, so
the surfaces can never disagree: claim acquires the environment claim key
(repo:, path:, queue: or pr:) — registering the marker and its coordination
row atomically, conflict-safe against every other claim origin — and answers
the fencing token to the acquirer only; beat extends the lease and refreshes
the note for the live token holder; release settles the marker and row
released or completed while the checkpoint slot survives for the next
claimant. --owner wins over the PHM_AGENT_ID fallback the way every bus claim
owner resolves; an owner that resolves to nothing is a usage error. The
per-op flag scoping is the identical allowlist the MCP adapter enforces —
claim takes owner/job/lease-ms/note/worktree, beat token/note/lease-ms,
release token/outcome — so a flag an op does not take is a usage error, never
a silently dropped argument, and no caller root, dir, coordRoot or clock is
accepted: the store and table roots stay server-owned exactly as \`phm trail\`
resolves them. The \`phm trail save\` and \`sweep\` verbs and the \`fleet trail\`
marker list plus the \`phm trail show\` and \`resume\` single-marker reads stay
on their own spellings — save reads a caller-supplied checkpoint path the
no-paths rule cannot accept and sweep is fleet-wide garbage collection, not a
per-agent lifecycle step. The receipt is
always the agent-bus.trail-write.v1 document — {schema, op, ...result} with an
error field on every non-clean status — printed as one JSON line (--json is
accepted for spelling compatibility): claimed carries the fencing token, ok
the refreshed claim view, released the outcome and claimKey, conflict the
holder (trail or coordination source), refused its reason (unknown-claim,
bad-token, expired, lost-race, invalid-lease, unavailable) and a store that
cannot be read the honest unavailable verdict — never an invented claim.
Claims coordinate the machine's environment only: holding one never permits
a merge, a push, dispatch or spending, and the fencing token is custody data
for the path that minted it, never identity or authority. Exit 0 on
claimed/ok/released, 2 on invalid input or usage, 1 on any other
conflict/refused/unavailable verdict.`;

/** The value flags each op accepts — the identical per-op scoping `ashlr_agent_bus_trail_write`'s key allowlist keeps. */
const OP_FLAGS: Record<AgentBusTrailWriteOp, readonly string[]> = {
  claim: ['--key', '--owner', '--job', '--lease-ms', '--note', '--worktree'],
  beat: ['--key', '--token', '--note', '--lease-ms'],
  release: ['--key', '--token', '--outcome'],
};

export interface FleetTrailWriteDeps {
  /** Trail store root override — the same scratch seam `claimTrail`'s `dir` keeps; never a CLI flag. */
  dir?: string;
  /** Coordination-table root override — `claimTrail`'s `coordRoot`; never a CLI flag. */
  coordRoot?: string;
  /** Frozen clock for tests — also resolves lease windows. */
  now?: number;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetTrailWrite(args: string[], deps: FleetTrailWriteDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, ahead of the op dispatch.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const invalid = (): number => { error(usage); return 2; };
  const op = args[0] as AgentBusTrailWriteOp | undefined;
  if (op === undefined || !(OPS as readonly string[]).includes(op)) return invalid();
  const allowed = OP_FLAGS[op];
  const values = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') continue;
    if (!token.startsWith('-') || !allowed.includes(token) || values.has(token)) return invalid();
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) return invalid();
    values.set(token, value);
  }
  const key = values.get('--key');
  if (key === undefined || parseClaimKey(key) === undefined) return invalid();
  const leaseRaw = values.get('--lease-ms');
  let leaseMs: number | undefined;
  if (leaseRaw !== undefined) {
    if (!/^\d+$/.test(leaseRaw)) return invalid();
    leaseMs = Number(leaseRaw);
    if (!Number.isSafeInteger(leaseMs)) return invalid();
  }
  const note = values.get('--note');
  const shared = {
    ...(deps.dir === undefined ? {} : { dir: deps.dir }),
    ...(deps.coordRoot === undefined ? {} : { coordRoot: deps.coordRoot }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  let result: TrailAcquireResult | TrailMutateResult | TrailReleaseResult;
  try {
    if (op === 'claim') {
      // claimTrail — the `phm trail claim` acquire: --owner wins, PHM_AGENT_ID
      // is the fallback the MCP adapter's ownerLabel applies; an owner that
      // resolves to nothing is a usage error, never an invented claimant.
      const ownerFlag = values.get('--owner');
      const owner = ownerFlag !== undefined && ownerFlag.length > 0 ? ownerFlag
        : (process.env['PHM_AGENT_ID'] ?? '');
      if (owner.length === 0) return invalid();
      const jobId = values.get('--job');
      const worktree = values.get('--worktree');
      result = claimTrail({
        claimKey: key, owner,
        ...(jobId === undefined ? {} : { jobId }),
        ...(leaseMs === undefined ? {} : { leaseMs }),
        ...(note === undefined ? {} : { note }),
        ...(worktree === undefined ? {} : { worktree }),
        ...shared,
      });
    } else {
      const token = values.get('--token');
      if (token === undefined || !TRAIL_TOKEN.test(token)) return invalid();
      if (op === 'beat') {
        result = beatTrail({
          claimKey: key, token,
          ...(note === undefined ? {} : { note }),
          ...(leaseMs === undefined ? {} : { leaseMs }),
          ...shared,
        });
      } else {
        const outcome = values.get('--outcome');
        if (outcome !== undefined && !(RELEASE_OUTCOMES as readonly string[]).includes(outcome)) {
          return invalid();
        }
        result = releaseTrail({
          claimKey: key, token,
          ...(outcome === undefined ? {} : { outcome: outcome as 'released' | 'completed' }),
          ...shared,
        });
      }
    }
  } catch (error_) {
    if (error_ instanceof TrailError) {
      // 'invalid' is malformed or refused caller input — the same verdict
      // `phm trail` exits 2 on; 'unreadable'/'io' is a store fault reported
      // as the honest unavailable receipt `runTrailWrite` returns over MCP.
      if (error_.code === 'invalid') { error(error_.message); return 2; }
      output(JSON.stringify({ schema: 'agent-bus.trail-write.v1', op, status: 'unavailable', error: 'trail-store-unavailable' }));
      return 1;
    }
    error('fleet trail-write: operation failed.');
    return 1;
  }
  const receipt = trailWriteResult(op, result);
  try { output(JSON.stringify(receipt)); }
  catch { return 1; }
  // The receipt's own honesty flag drives the exit: every non-clean status
  // (conflict, refused, unavailable) carries `error`, every clean one does
  // not — the same verdict the MCP client reads.
  return 'error' in receipt ? 1 : 0;
}
