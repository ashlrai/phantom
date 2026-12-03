/**
 * MCP adapter for the unified agent-bus work-feed write verbs
 * (`agents bus work post` and `agents bus work status`, and their
 * `comms`/`fleet` twins). Until this surface existed an MCP-connected
 * agent could claim announced work (`ashlr_agent_bus_claim`) and read the
 * per-agent digest (`ashlr_agent_bus_work`) but had to shell out to `phm`
 * for the two steps that make it a reporter: announcing a job and posting
 * its status — breaking the claim -> announce -> report loop for an agent
 * that only speaks MCP.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same typed inputs the CLI builds, and delegates to the same
 * core send functions (`announceWork` / `updateWorkStatus`) with default
 * options, so the bus store, identity registry, work feed, coordination
 * table and wake queue all resolve server-side exactly as `phm` resolves
 * them (`$ASHLR_HOME/fleet`, `ASHLR_RUNS_DIR`/`~/.ashlr-runs`). No caller
 * root, path, cwd or runs dir is accepted — the per-op key allowlist
 * refuses them outright.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs, and the
 * core post path re-checks KILL plus the comms pause. Announcements and
 * statuses are untrusted routing data — a `work.post` never executes, and
 * a `work.status` moves feed state only for the announcing identity, the
 * same owner rule the feed projection enforces. Every result keeps its
 * honest status: `posted`/`duplicate` are clean, every refused or failed
 * status carries an `error` field so MCP clients see the failure.
 */
import { announceWork, updateWorkStatus, type UnifiedSendResult } from './bus-unified.js';
import {
  parseClaimKey, PROVIDERS, repoSlugSchema, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch,
} from './bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

/** The `op` values `ashlr_agent_bus_work_write` accepts — the work-feed write verbs, bare names. */
export const AGENT_BUS_WORK_WRITE_OPS = ['post', 'status'] as const;
export type AgentBusWorkWriteOp = typeof AGENT_BUS_WORK_WRITE_OPS[number];

/** The send-envelope fields both verbs share — the CLI's `--priority/--ttl/--id/--wake` plus sender and route. */
const SEND_KEYS = ['from', 'to', 'id', 'priority', 'ttlMs', 'wake'] as const;

/**
 * The exact argument keys each op accepts — the same flags the matching
 * CLI verb takes (`work post`: --job --title --repo --claim --provider
 * --tier --scope --acceptance; `work status`: --job --status --detail,
 * both over the shared send flags). Anything else — a caller `root`,
 * `runsDir`, a clock or a flag the verb does not have — is refused before
 * dispatch, so no send option can be retargeted or smuggled past the
 * CLI's own rules. `dispatch` folds the CLI's all-or-none
 * --tier/--scope/--acceptance triple into one nested object.
 */
const OP_KEYS: Record<AgentBusWorkWriteOp, readonly string[]> = {
  post: ['op', ...SEND_KEYS, 'job', 'title', 'repo', 'claimKeys', 'provider', 'dispatch'],
  status: ['op', ...SEND_KEYS, 'job', 'status', 'detail'],
};

const DISPATCH_KEYS = ['tier', 'scope', 'acceptance'] as const;
/** The work feed's own bound on one announcement's claim-key list (workPostBodySchema). */
const CLAIM_KEYS_MAX = 16;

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

function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`${key} must be a boolean.`);
  return value;
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

function reqEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = optEnum(args, key, allowed);
  if (value === undefined) invalid(`${key} is required.`);
  return value;
}

/** The sender ref: the `from` argument wins, PHM_AGENT_ID is the fallback — the CLI's `actor('--from')`. */
function fromLabel(args: Record<string, unknown>): string {
  const value = optString(args, 'from');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return invalid('from is required when PHM_AGENT_ID is not set.');
}

/** The addressed routing label: a non-empty `to` wins, absent falls to the work feed's leaders default inside workRoute. */
function optTo(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'to');
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** The `owner/name` repo slug the announcement carries verbatim — the same grammar workPostBodySchema enforces, checked early like the claim op's claimKey. */
function reqRepo(args: Record<string, unknown>): string {
  const value = reqString(args, 'repo');
  if (!repoSlugSchema.safeParse(value).success) invalid('repo must be an owner/name repo slug.');
  return value;
}

/**
 * The announcement's claim keys: the CLI's repeated `--claim` flag as one
 * array. Each entry must parse as a v2 claim key — the same grammar the
 * `claim` op's `claimKey` argument is held to — and the feed's own
 * 16-key bound is enforced here rather than surfacing as a generic
 * 'invalid' send result.
 */
function optClaimKeys(args: Record<string, unknown>): string[] {
  const value = args['claimKeys'];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    invalid('claimKeys must be an array of claim key strings.');
  }
  if (value.length > CLAIM_KEYS_MAX) invalid(`claimKeys takes at most ${CLAIM_KEYS_MAX} keys.`);
  for (const entry of value as string[]) {
    if (parseClaimKey(entry) === undefined) {
      invalid('claimKeys entries must be v2 claim keys (repo:, path:, queue: or pr:).');
    }
  }
  return value as string[];
}

/**
 * The dispatch spec: the CLI's --tier/--scope/--acceptance flags, which it
 * requires together with --tier drawn from WORK_TIERS. The wire carries
 * them as one nested object; length bounds stay with the body schema so a
 * too-long scope reports the same 'invalid' send result the CLI reports.
 */
function optDispatch(args: Record<string, unknown>): WorkDispatch | undefined {
  const value = args['dispatch'];
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid('dispatch must be an object {tier, scope, acceptance}.');
  }
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter(key => !(DISPATCH_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) invalid(`Unexpected dispatch field(s): ${extra.sort().join(', ')}.`);
  const tier = record['tier'];
  const scope = record['scope'];
  const acceptance = record['acceptance'];
  if ([tier, scope, acceptance].some(field => field === undefined)) {
    invalid('dispatch requires tier, scope and acceptance together.');
  }
  if (typeof tier !== 'string' || !(WORK_TIERS as readonly string[]).includes(tier)) {
    invalid(`dispatch.tier must be one of: ${WORK_TIERS.join(', ')}.`);
  }
  if (typeof scope !== 'string' || typeof acceptance !== 'string') {
    invalid('dispatch.scope and dispatch.acceptance must be strings.');
  }
  return { tier: tier as WorkDispatch['tier'], scope, acceptance };
}

/** The send-envelope fields both verbs share, mapped onto SendCommon (`ttlMs` is the wire name for the core's `ttl` milliseconds). */
function sendCommon(args: Record<string, unknown>): {
  from: string; to?: string; id?: string; priority?: BusPriority; ttl?: number; wake?: boolean;
} {
  return {
    from: fromLabel(args),
    to: optTo(args),
    id: optString(args, 'id'),
    priority: optEnum(args, 'priority', BUS_PRIORITIES),
    ttl: optInteger(args, 'ttlMs'),
    wake: optBoolean(args, 'wake'),
  };
}

/** Send outcomes that are honest successes rather than call failures — a posted send, or a stable-id retry deduplicated. */
const WORK_WRITE_OK = new Set(['posted', 'duplicate']);

/**
 * Wrap the send receipt: `{schema, op, ...result}` keeps every honest
 * status field (id, cursor, to, wake, claimHoldersWoken, claimHolders,
 * statusRecorded), and a status outside the posted/duplicate set carries
 * an `error` so MCP clients flag the refused or failed send.
 */
function workWriteResult(op: AgentBusWorkWriteOp, result: UnifiedSendResult): Record<string, unknown> {
  const receipt = { schema: 'agent-bus.work-write.v1', op, ...(result as unknown as Record<string, unknown>) };
  return WORK_WRITE_OK.has(result.status) ? receipt : { ...receipt, error: result.status };
}

/**
 * Execute one `ashlr_agent_bus_work_write` call. Throws on malformed
 * arguments (the native pipeline reports them as call errors); send-level
 * refusals come back as the honest result status with an `error`.
 */
export async function handleAgentBusWorkWriteTool(args: Record<string, unknown>): Promise<unknown> {
  const op = args['op'];
  if (typeof op !== 'string' || !(AGENT_BUS_WORK_WRITE_OPS as readonly string[]).includes(op)) {
    invalid(`op must be one of: ${AGENT_BUS_WORK_WRITE_OPS.join(', ')}.`);
  }
  const writeOp = op as AgentBusWorkWriteOp;
  const allowed = OP_KEYS[writeOp];
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${writeOp}: ${extra.sort().join(', ')}.`);

  const common = sendCommon(args);
  if (writeOp === 'post') {
    // announceWork — the work.post the feed projects until its TTL ends:
    // the same registered-sender resolution, provider default, live-feed
    // conflict check and dead-letter route refusal the CLI runs.
    const result = await announceWork({
      ...common, jobId: reqString(args, 'job'), title: reqString(args, 'title'),
      repo: reqRepo(args), claimKeys: optClaimKeys(args),
      provider: optEnum(args, 'provider', PROVIDERS), dispatch: optDispatch(args),
    }, {});
    return workWriteResult(writeOp, result);
  }
  // updateWorkStatus — the work.status for a feed-shown job: only the
  // announcing identity may move it; a terminal status fans out
  // claim-holder wake hints and records the coordination status row
  // exactly as the CLI does.
  const result = await updateWorkStatus({
    ...common, jobId: reqString(args, 'job'),
    status: reqEnum(args, 'status', WORK_STATUSES), detail: optString(args, 'detail'),
  }, {});
  return workWriteResult(writeOp, result);
}
