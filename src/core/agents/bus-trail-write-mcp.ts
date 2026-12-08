/**
 * Agent-bus trail write MCP adapter: the stigmergy trail verbs —
 * the `phm trail claim|beat|release|save|sweep` commands — where
 * `ashlr_agent_bus_trail` serves only the three read verbs (`list`,
 * `show`, `resume`): an MCP-connected agent could see every live and
 * expired marker, fresh-heartbeat ordering and saved checkpoint the
 * environment-claim store keeps, but had to shell out to `phm` for the
 * half of the stigmergy loop that makes it a participant — claiming a
 * `repo:`/`path:`/`queue:`/`pr:` key so no peer double-books the work,
 * beating the lease while it runs, releasing or completing it, saving
 * the resumable checkpoint a stalled successor picks up, and sweeping
 * expired markers — breaking the coordination loop docs/STIGMERGY.md
 * exists for on an agent that only speaks MCP. This tool is that
 * missing half, native-gateway only — the isolated fleet server stays
 * read-only by design, so no `fleet_*` twin exists and the two surfaces
 * can never disagree because there is only one.
 *
 * Served once on the native `phm mcp` gateway as
 * `ashlr_agent_bus_trail_write`, dispatching by `op` to the same
 * `claimTrail`/`beatTrail`/`releaseTrail`/`saveTrailCheckpoint`/
 * `sweepTrail` functions `cmdTrail` calls with no `dir`/`coordRoot`/
 * `now`, so the marker store, checkpoint slots and shared coordination
 * table resolve server-side under `ashlrHome()` exactly as `phm trail`
 * resolves them — a caller root, dir, coordRoot or clock is refused
 * before any store read and can never retarget them.
 *
 * `op` is required and selects exactly one write, each taking only its
 * own argument keys — the same positionals and flags the matching CLI
 * verb takes: `claim` (claimKey, owner — both required — plus jobId,
 * leaseMs, note, worktree), `beat` (claimKey, token — both required —
 * plus note, leaseMs), `release` (claimKey, token — both required —
 * plus outcome released|completed), `save` (claimKey, token,
 * checkpointFile — all required — plus worktree) and `sweep`
 * (checkpointMaxAgeMs optional). claimKey takes the same
 * `parseClaimKey` grammar `phm trail claim` enforces; owner/jobId the
 * store's printable-label bound; token the 64-lowercase-hex fencing
 * shape; leaseMs the shared 1..3600000 claim-lease bound; note the
 * store's nonempty 1024-char bound; worktree and checkpointFile
 * non-blank path strings — worktree additionally the absolute-path-no-
 * NUL rule `checkWorktree` applies and checkpointFile the absolute path
 * the server-side checkpoint read resolves (the MCP call carries no
 * cwd, so a relative path would be unanchored); outcome the
 * released|completed enum and checkpointMaxAgeMs a positive-integer
 * millisecond bound. All of it validates before any store read, and the
 * core verbs re-validate under their own rules — secret-shaped labels,
 * notes, worktrees, claim keys and checkpoint bodies are refused
 * `invalid` by `refuseSecrets`/`parseAgentCheckpoint` exactly as the
 * CLI refuses them.
 *
 * The result keeps the verb's own verdict verbatim under the MCP
 * envelope — `{status:'claimed', token, claim}` or
 * `{status:'conflict', source, holder}` for claim, `{status:'ok',
 * claim}` for beat, `{status:'released', outcome, claimKey}` for
 * release, `{status:'saved', claimKey, checkpoint}` for save and
 * `{status:'ok', removedClaims, removedCheckpoints, keptClaims}` for
 * sweep — plus `op`, so a conflict still reports which store held the
 * key and the holder's public view, and a refused mutation still
 * reports its fixed TrailRefusal reason (unknown-claim, bad-token,
 * expired, lost-race, invalid-lease, unavailable). Statuses outside the
 * clean set — conflict, refused — carry an `error` field so MCP clients
 * flag the failed claim or mutation while the honest verdict stays in
 * the payload; a throwing TrailError maps `invalid` to a refused
 * verdict and `unreadable`/`io`/unexpected failures to `unavailable`,
 * never an invented receipt. A claim's fencing token returns only
 * inside a `claimed` result, to its acquirer — the same custody the CLI
 * keeps — and like every native tool result it passes the shared secret
 * scrub, so the 64-hex token may arrive `[REDACTED]` in transit and
 * beat/release/save then need the token from the CLI path that printed
 * it unscrubbed, exactly the limitation `ashlr_agent_bus_claim`
 * documents for its own fencing tokens; the claim itself still lands —
 * the coordination row and marker publish before the token ever leaves
 * the store.
 *
 * Append-class: the tool def's `safety:'append'` makes the native
 * pipeline refuse every op under KILL before the handler runs. Trail
 * writes are local environment coordination only — they never dispatch
 * work or grant execution, merge, push, spend or dispatch authority;
 * owner labels, notes, worktrees and checkpoint fields are claim labels
 * and agent-authored untrusted data the caller interprets, never
 * authenticated identity.
 */
import { isAbsolute } from 'node:path';
import {
  beatTrail, claimTrail, releaseTrail, saveTrailCheckpoint, sweepTrail, TrailError,
  TRAIL_MAX_NOTE,
  type TrailAcquireResult, type TrailMutateResult, type TrailReleaseResult,
  type TrailSaveResult,
} from '../stigmergy.js';
import { CLAIM_MAX_LEASE_MS, CLAIM_MIN_LEASE_MS, parseClaimKey } from './bus-v2-schema.js';

/** The `phm trail` write verbs the tool mirrors — list/show/resume stay on `ashlr_agent_bus_trail`. */
export const AGENT_BUS_TRAIL_WRITE_OPS = ['claim', 'beat', 'release', 'save', 'sweep'] as const;
export type AgentBusTrailWriteOp = (typeof AGENT_BUS_TRAIL_WRITE_OPS)[number];

const TRAIL_WRITE_OPS = new Set<string>(AGENT_BUS_TRAIL_WRITE_OPS);

/** The exact argument keys each op accepts — the same flags the matching `phm trail` verb takes. */
const OP_KEYS: Record<AgentBusTrailWriteOp, readonly string[]> = {
  claim: ['op', 'claimKey', 'owner', 'jobId', 'leaseMs', 'note', 'worktree'],
  beat: ['op', 'claimKey', 'token', 'note', 'leaseMs'],
  release: ['op', 'claimKey', 'token', 'outcome'],
  save: ['op', 'claimKey', 'token', 'checkpointFile', 'worktree'],
  sweep: ['op', 'checkpointMaxAgeMs'],
};

const RELEASE_OUTCOMES = ['released', 'completed'] as const;

/** The claim store's own owner/job label bound — printable ASCII, 1–128 chars (`checkLabel`). */
const TRAIL_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The fencing token shape `checkToken` enforces — 64 lowercase hex. */
const TRAIL_TOKEN = /^[a-f0-9]{64}$/;
/** A path argument bound — non-blank, bounded length; `worktree` adds the absolute/no-NUL rule. */
const TRAIL_PATH_MAX = 4096;

export interface AgentBusTrailWriteArgs {
  /** Which `phm trail` write verb to run — claim, beat, release, save or sweep. */
  op: AgentBusTrailWriteOp;
  /** The v2 claim key every keyed op acts on — required on claim/beat/release/save, refused on sweep. */
  claimKey?: string;
  /** The owner label the claim records — `claim` only, required there. */
  owner?: string;
  /** The job id the claim records — `claim` only. */
  jobId?: string;
  /** Lease/heartbeat length in milliseconds, 1..3600000 — claim/beat only; claim defaults to the store's 10-minute lease like the CLI. */
  leaseMs?: number;
  /** The public note the marker carries — claim/beat only, nonempty and at most TRAIL_MAX_NOTE chars. */
  note?: string;
  /** Absolute worktree path recorded on the claim (claim) or inspected for checkpoint freshness evidence (save). */
  worktree?: string;
  /** The 64-hex fencing token the acquire returned — beat/release/save only, required there. */
  token?: string;
  /** How a released claim settles — release only; released (default) or completed. */
  outcome?: 'released' | 'completed';
  /** Absolute path to the authored AgentCheckpoint JSON file `save` reads — save only, required there. */
  checkpointFile?: string;
  /** Checkpoint-slot retention in milliseconds — sweep only; defaults to the store's seven-day bound. */
  checkpointMaxAgeMs?: number;
}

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

/** The shared claim-lease bound — `checkLeaseMs`'s CLAIM_MIN..CLAIM_MAX rule. */
function optLeaseMs(args: Record<string, unknown>): number | undefined {
  const value = optInteger(args, 'leaseMs');
  if (value !== undefined && (value < CLAIM_MIN_LEASE_MS || value > CLAIM_MAX_LEASE_MS)) {
    invalid(`leaseMs must be ${CLAIM_MIN_LEASE_MS}-${CLAIM_MAX_LEASE_MS}.`);
  }
  return value;
}

/** A printable claim-key under the v2 grammar — `checkClaimKey`'s parseClaimKey rule. */
function reqClaimKey(args: Record<string, unknown>): string {
  const claimKey = reqString(args, 'claimKey');
  if (parseClaimKey(claimKey) === undefined) {
    invalid('claimKey must match the Agent Bus v2 grammar: repo:, path:, queue: or pr:.');
  }
  return claimKey;
}

/** A printable owner/job label under the store's `checkLabel` bound. */
function optLabel(args: Record<string, unknown>, key: 'owner' | 'jobId'): string | undefined {
  const value = optString(args, key);
  if (value !== undefined && !TRAIL_LABEL.test(value)) {
    invalid(`${key} must be printable ASCII, 1-128 chars.`);
  }
  return value;
}

/** A nonempty bounded note under `checkNote`'s TRAIL_MAX_NOTE rule. */
function optNote(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'note');
  if (value !== undefined && (value.trim() === '' || value.length > TRAIL_MAX_NOTE)) {
    invalid(`note must be a nonempty string of at most ${TRAIL_MAX_NOTE} chars.`);
  }
  return value;
}

/** A worktree path under `checkWorktree`'s absolute/no-NUL rule. */
function optWorktree(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'worktree');
  if (value !== undefined && (!isAbsolute(value) || value.includes('\0') || value.length > TRAIL_PATH_MAX)) {
    invalid('worktree must be an absolute path without NUL.');
  }
  return value;
}

/** The checkpoint source file `save` reads — an absolute path, since the MCP call carries no cwd to anchor a relative one. */
function reqCheckpointFile(args: Record<string, unknown>): string {
  const value = reqString(args, 'checkpointFile');
  if (!isAbsolute(value) || value.includes('\0') || value.length > TRAIL_PATH_MAX) {
    invalid('checkpointFile must be an absolute path without NUL.');
  }
  return value;
}

/** The fencing token under `checkToken`'s 64-lowercase-hex rule. */
function reqToken(args: Record<string, unknown>): string {
  const token = reqString(args, 'token');
  if (!TRAIL_TOKEN.test(token)) invalid('token must be 64 lowercase hex chars.');
  return token;
}

/** A positive-integer checkpoint retention bound for `sweep`. */
function optCheckpointMaxAgeMs(args: Record<string, unknown>): number | undefined {
  const value = optInteger(args, 'checkpointMaxAgeMs');
  if (value !== undefined && value < 1) invalid('checkpointMaxAgeMs must be a positive integer.');
  return value;
}

/** Refuse argument keys the op does not take — the per-op flag sets the CLI enforces. */
function refuseKeys(args: Record<string, unknown>, op: AgentBusTrailWriteOp): void {
  const allowed = OP_KEYS[op];
  const extra = Object.keys(args).filter(key => key !== 'op' && !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${op}: ${extra.sort().join(', ')}.`);
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` is
 * required and must be one of the five writes; every other key must be a
 * field the op's CLI counterpart takes — the per-op allowlist above —
 * with claimKey under the v2 grammar, owner/jobId under the printable
 * label bound, token under the 64-hex fencing shape, leaseMs under the
 * shared claim-lease bound, note under the store's nonempty 1024-char
 * bound, worktree/checkpointFile under the absolute-path rule, outcome
 * under the released|completed enum and checkpointMaxAgeMs a positive
 * integer. Unknown keys, caller roots, dirs, coordRoots, cwds and
 * clocks, wrong types, out-of-scope fields and missing required fields
 * are all refused before the store is touched.
 */
export function parseAgentBusTrailWriteArgs(args: Record<string, unknown>): AgentBusTrailWriteArgs | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  try {
    const op = args['op'];
    if (typeof op !== 'string' || !TRAIL_WRITE_OPS.has(op)) return null;
    const writeOp = op as AgentBusTrailWriteOp;
    refuseKeys(args, writeOp);
    const parsed: AgentBusTrailWriteArgs = { op: writeOp };
    const claimKey = args['claimKey'];
    if (claimKey !== undefined) parsed.claimKey = reqClaimKey(args);
    switch (writeOp) {
      case 'claim': {
        if (parsed.claimKey === undefined) invalid('claimKey is required.');
        const owner = optLabel(args, 'owner');
        if (owner === undefined) invalid('owner is required.');
        parsed.owner = owner;
        const jobId = optLabel(args, 'jobId');
        if (jobId !== undefined) parsed.jobId = jobId;
        const leaseMs = optLeaseMs(args);
        if (leaseMs !== undefined) parsed.leaseMs = leaseMs;
        const note = optNote(args);
        if (note !== undefined) parsed.note = note;
        const worktree = optWorktree(args);
        if (worktree !== undefined) parsed.worktree = worktree;
        break;
      }
      case 'beat': {
        if (parsed.claimKey === undefined) invalid('claimKey is required.');
        parsed.token = reqToken(args);
        const note = optNote(args);
        if (note !== undefined) parsed.note = note;
        const leaseMs = optLeaseMs(args);
        if (leaseMs !== undefined) parsed.leaseMs = leaseMs;
        break;
      }
      case 'release': {
        if (parsed.claimKey === undefined) invalid('claimKey is required.');
        parsed.token = reqToken(args);
        const outcome = optEnum(args, 'outcome', RELEASE_OUTCOMES);
        if (outcome !== undefined) parsed.outcome = outcome;
        break;
      }
      case 'save': {
        if (parsed.claimKey === undefined) invalid('claimKey is required.');
        parsed.token = reqToken(args);
        parsed.checkpointFile = reqCheckpointFile(args);
        const worktree = optWorktree(args);
        if (worktree !== undefined) parsed.worktree = worktree;
        break;
      }
      case 'sweep': {
        const checkpointMaxAgeMs = optCheckpointMaxAgeMs(args);
        if (checkpointMaxAgeMs !== undefined) parsed.checkpointMaxAgeMs = checkpointMaxAgeMs;
        break;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

export interface AgentBusTrailWriteDeps {
  /** The claim verb — `claimTrail` by default; tests inject a fixture. */
  claim?: typeof claimTrail;
  /** The heartbeat verb — `beatTrail` by default. */
  beat?: typeof beatTrail;
  /** The settle verb — `releaseTrail` by default. */
  release?: typeof releaseTrail;
  /** The checkpoint verb — `saveTrailCheckpoint` by default. */
  save?: typeof saveTrailCheckpoint;
  /** The sweep verb — `sweepTrail` by default. */
  sweep?: typeof sweepTrail;
}

interface AgentBusTrailWriteMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The verb-result union with the MCP envelope metadata on every member. */
export type AgentBusTrailWriteResult = AgentBusTrailWriteMeta & Record<string, unknown>;

/** Clean outcomes that need no `error` flag — the CLI's exit-0 set; sweep reports counts under `ok`. */
const TRAIL_WRITE_OK = new Set(['claimed', 'ok', 'released', 'saved']);

/**
 * Wrap the verb's own verdict: `{schemaVersion, snapshotKind, authority,
 * generatedAt, op, ...result}` keeps every honest status field (token,
 * claim, holder, source, outcome, checkpoint slot, sweep counts and the
 * fixed refusal reason), and a status outside the clean set — conflict,
 * refused — carries an `error` so MCP clients flag the failed claim or
 * mutation while the verdict itself stays in the payload.
 */
function trailWriteResult(
  op: AgentBusTrailWriteOp,
  result: Record<string, unknown>,
  meta: AgentBusTrailWriteMeta,
): AgentBusTrailWriteResult {
  const receipt: AgentBusTrailWriteResult = { ...meta, op, ...result };
  const status = result['status'];
  if (status === undefined || (typeof status === 'string' && TRAIL_WRITE_OK.has(status))) return receipt;
  return { ...receipt, error: typeof status === 'string' ? status : 'trail-write-failed' };
}

/**
 * One trail write through the shared `claimTrail`/`beatTrail`/
 * `releaseTrail`/`saveTrailCheckpoint`/`sweepTrail` functions `cmdTrail`
 * dispatches — no `dir`, `coordRoot` or `now` is ever passed, so the
 * marker store, checkpoint slots and shared coordination table resolve
 * server-side under `ashlrHome()` exactly as `phm trail` resolves them.
 * A throwing TrailError maps `invalid` to a refused verdict (secret-
 * shaped or malformed content the wire shape checks cannot see) and
 * `unreadable`/`io`/unexpected failures to `unavailable` — never an
 * invented receipt and never raw exception text.
 */
export async function writeAgentBusTrail(
  args: AgentBusTrailWriteArgs,
  deps: AgentBusTrailWriteDeps = {},
): Promise<AgentBusTrailWriteResult> {
  const meta: AgentBusTrailWriteMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted',
    authority: 'none', generatedAt: new Date().toISOString(),
  };
  try {
    let result: TrailAcquireResult | TrailMutateResult | TrailReleaseResult | TrailSaveResult
      | { status: 'ok'; removedClaims: number; removedCheckpoints: number; keptClaims: number };
    switch (args.op) {
      case 'claim':
        result = (deps.claim ?? claimTrail)({
          claimKey: args.claimKey!, owner: args.owner!,
          ...(args.jobId === undefined ? {} : { jobId: args.jobId }),
          ...(args.leaseMs === undefined ? {} : { leaseMs: args.leaseMs }),
          ...(args.note === undefined ? {} : { note: args.note }),
          ...(args.worktree === undefined ? {} : { worktree: args.worktree }),
        });
        break;
      case 'beat':
        result = (deps.beat ?? beatTrail)({
          claimKey: args.claimKey!, token: args.token!,
          ...(args.note === undefined ? {} : { note: args.note }),
          ...(args.leaseMs === undefined ? {} : { leaseMs: args.leaseMs }),
        });
        break;
      case 'release':
        result = (deps.release ?? releaseTrail)({
          claimKey: args.claimKey!, token: args.token!,
          ...(args.outcome === undefined ? {} : { outcome: args.outcome }),
        });
        break;
      case 'save':
        result = await (deps.save ?? saveTrailCheckpoint)({
          claimKey: args.claimKey!, token: args.token!,
          source: args.checkpointFile!,
          ...(args.worktree === undefined ? {} : { worktree: args.worktree }),
        });
        break;
      case 'sweep':
        result = { status: 'ok', ...(deps.sweep ?? sweepTrail)(
          args.checkpointMaxAgeMs === undefined ? {} : { checkpointMaxAgeMs: args.checkpointMaxAgeMs },
        ) };
        break;
    }
    return trailWriteResult(args.op, result as unknown as Record<string, unknown>, meta);
  } catch (error) {
    if (error instanceof TrailError && error.code === 'invalid') {
      return { ...meta, op: args.op, status: 'refused', reason: 'invalid', error: 'invalid' };
    }
    return { ...meta, op: args.op, status: 'unavailable' };
  }
}

/**
 * Execute one `ashlr_agent_bus_trail_write` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * write's own verdict — `unavailable` keeps the store's honest degraded
 * state rather than an invented receipt.
 */
export async function handleAgentBusTrailWriteTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusTrailWriteArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return writeAgentBusTrail(parsed);
}
