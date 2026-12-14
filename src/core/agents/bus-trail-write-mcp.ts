/**
 * MCP adapter for the stigmergy trail claim lifecycle (`phm trail claim`,
 * `beat`, `release`). Until this surface existed an MCP-connected agent
 * could read every trail marker through `ashlr_agent_bus_trail` — live
 * claims, heartbeat freshness, notes, worktrees and saved checkpoints —
 * and could take bus work claims through `ashlr_agent_bus_claim`, but had
 * to shell out to `phm` for the one step that makes it a trail worker:
 * holding an environment claim. The trail store
 * (`<ashlr home>/stigmergy`, docs/STIGMERGY.md) is how agents coordinate
 * through the environment — every `repo:`/`path:`/`queue:`/`pr:` claim
 * leaves a marker carrying the heartbeat, note, worktree and resumable
 * checkpoint slot the shared coordination table has no room for — and its
 * claim verbs register in that same coordination table (origin
 * `resource`), so a trail claim and a bus claim exclude each other
 * exactly as the CLI enforces.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same typed inputs the CLI builds, and delegates to the same
 * `claimTrail`/`beatTrail`/`releaseTrail` core verbs with default
 * options, so the trail store and coordination table resolve server-side
 * exactly as `phm` resolves them (`$ASHLR_HOME/stigmergy`,
 * `$ASHLR_HOME/fleet`). No caller root, path, cwd, dir, coordRoot or clock
 * is accepted — the per-op key allowlist refuses them outright, and the
 * store roots stay server-owned. `save` and `sweep` stay CLI-only: `save`
 * reads a caller-supplied checkpoint file path the no-paths rule cannot
 * accept, and `sweep` is fleet-wide marker garbage collection, not a
 * per-agent claim lifecycle step.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs. Trail
 * claims coordinate the machine's environment only — holding one never
 * permits a merge, a push, or spending — and every result keeps its
 * honest status; a refused or conflicted claim is returned with an
 * `error` field so MCP clients see the failure. The fencing token a
 * `claim` returns goes only to its acquirer — the same custody the CLI
 * keeps — and like every native result it still passes the shared secret
 * scrub, so a hex token may arrive redacted and `beat`/`release` then
 * need the token from the path that minted it unscrubbed. Owner, jobId,
 * note, worktree and checkpoint fields are agent-authored routing data,
 * never authenticated identity.
 */
import {
  beatTrail, claimTrail, releaseTrail, TrailError,
  type TrailAcquireResult, type TrailMutateResult, type TrailReleaseResult,
} from '../stigmergy.js';
import { parseClaimKey } from './bus-v2-schema.js';

/** The `phm trail` write verbs the tool mirrors — `save`/`sweep` stay CLI-only. */
export const AGENT_BUS_TRAIL_WRITE_OPS = ['claim', 'beat', 'release'] as const;
export type AgentBusTrailWriteOp = (typeof AGENT_BUS_TRAIL_WRITE_OPS)[number];

/** The fencing-token grammar `phm trail beat|release|save` enforces — 64 lowercase hex chars. */
const TRAIL_TOKEN = /^[a-f0-9]{64}$/;
const RELEASE_OUTCOMES = ['released', 'completed'] as const;

/**
 * The exact argument keys each op accepts — the same flags the matching
 * CLI verb takes. Anything else (a caller `root`, `dir`, `coordRoot`,
 * `now`, a checkpoint `source` path or a flag the verb does not have) is
 * refused before dispatch, so no trail option can be retargeted or
 * smuggled past the CLI's own rules.
 */
const OP_KEYS: Record<AgentBusTrailWriteOp, readonly string[]> = {
  claim: ['op', 'claimKey', 'owner', 'jobId', 'leaseMs', 'note', 'worktree'],
  beat: ['op', 'claimKey', 'token', 'note', 'leaseMs'],
  release: ['op', 'claimKey', 'token', 'outcome'],
};

function invalid(message: string): never {
  throw new Error(message);
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} must be a string.`);
  return value;
}

function reqString(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (value === undefined || value.length === 0) invalid(`${key} is required.`);
  return value;
}

function optInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${key} must be an integer.`);
  return value;
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/** The claim owner label: the argument wins, PHM_AGENT_ID is the fallback — the `--owner` flag's value resolved the way every bus claim owner resolves. */
function ownerLabel(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'owner');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  return self !== undefined && self.length > 0 ? self : undefined;
}

/** The v2 claim-key grammar every `phm trail` verb and `parseClaimKey` share — validated before the store is touched. */
function reqClaimKey(args: Record<string, unknown>): string {
  const claimKey = reqString(args, 'claimKey');
  if (parseClaimKey(claimKey) === undefined) invalid('claimKey must be a v2 claim key (repo:, path:, queue: or pr:).');
  return claimKey;
}

/** The fencing token `beat`/`release` present — the same 64-lowercase-hex grammar the core enforces, refused early as a call error. */
function reqToken(args: Record<string, unknown>): string {
  const token = reqString(args, 'token');
  if (!TRAIL_TOKEN.test(token)) invalid('token must be 64 lowercase hex chars.');
  return token;
}

/** The honest statuses each op returns clean — everything else carries an `error` so MCP clients flag the refused or failed step. */
const TRAIL_WRITE_OK: Record<AgentBusTrailWriteOp, ReadonlySet<string>> = {
  claim: new Set(['claimed']),
  beat: new Set(['ok']),
  release: new Set(['released']),
};

/**
 * Wrap the trail receipt: `{schema, op, ...result}` keeps every honest
 * status field (token, claim view, holder, outcome, claimKey), and a
 * status outside the op's clean set carries an `error` — the refusal
 * reason where the result records one (`bad-token`, `expired`,
 * `lost-race`, `invalid-lease`, `unavailable`, `unknown-claim`) or the
 * status itself (`conflict`) — so MCP clients flag the refused or
 * failed step. Exported so `ashlr fleet trail-write` prints the
 * identical receipt document the MCP tool returns — the surfaces can
 * never disagree on a verdict's shape.
 */
export function trailWriteResult(
  op: AgentBusTrailWriteOp,
  result: TrailAcquireResult | TrailMutateResult | TrailReleaseResult,
): Record<string, unknown> {
  const receipt = { schema: 'agent-bus.trail-write.v1', op, ...(result as unknown as Record<string, unknown>) };
  const status = (result as { status?: unknown }).status;
  if (typeof status === 'string' && TRAIL_WRITE_OK[op].has(status)) return receipt;
  const reason = (result as { reason?: unknown }).reason;
  return {
    ...receipt,
    error: typeof reason === 'string' ? reason
      : typeof status === 'string' ? status : 'trail-write-failed',
  };
}

/**
 * Run one trail write, mapping the core's thrown `TrailError` onto the
 * wire contract: an `invalid` code is malformed caller input (the same
 * call error every other adapter's `invalid()` raises — it also covers
 * the secret-shaped-content refusal `refuseSecrets` applies), while an
 * `unreadable`/`io` code is a store failure reported as an honest
 * `unavailable` result, never raw exception text or an invented claim.
 */
function runTrailWrite<T>(op: AgentBusTrailWriteOp, fn: () => T): Record<string, unknown> {
  try {
    return trailWriteResult(op, fn() as TrailAcquireResult | TrailMutateResult | TrailReleaseResult);
  } catch (error) {
    if (error instanceof TrailError) {
      if (error.code === 'invalid') invalid(error.message);
      return { schema: 'agent-bus.trail-write.v1', op, status: 'unavailable', error: 'trail-store-unavailable' };
    }
    throw error;
  }
}

/**
 * Execute one `ashlr_agent_bus_trail_write` call. Throws on malformed
 * arguments (the native pipeline reports them as call errors); claim-level
 * refusals and conflicts come back as the honest result status with an
 * `error`.
 */
export async function handleAgentBusTrailWriteTool(args: Record<string, unknown>): Promise<unknown> {
  const op = args['op'];
  if (typeof op !== 'string' || !(AGENT_BUS_TRAIL_WRITE_OPS as readonly string[]).includes(op)) {
    invalid(`op must be one of: ${AGENT_BUS_TRAIL_WRITE_OPS.join(', ')}.`);
  }
  const writeOp = op as AgentBusTrailWriteOp;
  const allowed = OP_KEYS[writeOp];
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${writeOp}: ${extra.sort().join(', ')}.`);

  const jobId = optString(args, 'jobId');
  const leaseMs = optInteger(args, 'leaseMs');
  const note = optString(args, 'note');
  switch (writeOp) {
    case 'claim': {
      // claimTrail — the `phm trail claim` acquire: registers the marker
      // and its shared coordination-table row atomically, conflict-safe
      // against every other claim origin, and returns the fencing token
      // only to this acquirer.
      const owner = ownerLabel(args);
      if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
      const worktree = optString(args, 'worktree');
      return runTrailWrite(writeOp, () => claimTrail({
        claimKey: reqClaimKey(args), owner,
        ...(jobId === undefined ? {} : { jobId }),
        ...(leaseMs === undefined ? {} : { leaseMs }),
        ...(note === undefined ? {} : { note }),
        ...(worktree === undefined ? {} : { worktree }),
      }));
    }
    case 'beat': {
      // beatTrail — the `phm trail beat` heartbeat: only the live token
      // holder may extend the lease and refresh the visible note.
      return runTrailWrite(writeOp, () => beatTrail({
        claimKey: reqClaimKey(args), token: reqToken(args),
        ...(note === undefined ? {} : { note }),
        ...(leaseMs === undefined ? {} : { leaseMs }),
      }));
    }
    case 'release': {
      // releaseTrail — the `phm trail release` settle: the marker
      // evaporates while the checkpoint slot survives for the next
      // claimant; the shared-table row settles released or completed.
      const outcome = optEnum(args, 'outcome', RELEASE_OUTCOMES);
      return runTrailWrite(writeOp, () => releaseTrail({
        claimKey: reqClaimKey(args), token: reqToken(args),
        ...(outcome === undefined ? {} : { outcome }),
      }));
    }
  }
}
