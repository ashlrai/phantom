/**
 * MCP adapter for the unified agent-bus claim verbs (`ashlr agents bus`
 * `work next`, `claim message`, `claim acquire|renew|release`,
 * `work claim`, `work claim-next`, and their `phm comms bus next|claim`
 * and `phm fleet bus-next` twins). Until this surface existed an
 * MCP-connected agent could read every bus projection but had to shell
 * out to `phm` for the one step that makes it a worker: taking a lease on
 * claimable work. A `work feed --claimable` read followed by a separate
 * claim can lose the race the atomic `next`/`claim-next` scans exist to
 * close.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same typed inputs the CLI builds, and delegates to the same
 * core claim functions with default options, so the bus store, identity
 * registry, coordination table, claim journal and work feed all resolve
 * server-side exactly as `phm` resolves them (`$ASHLR_HOME/fleet`,
 * `ASHLR_RUNS_DIR`/`~/.ashlr-runs`). No caller root, path, cwd or runs
 * dir is accepted — the per-op key allowlist refuses them outright, and
 * `--wait-ms` stays CLI-side so a tool call can never block for minutes.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs. Claims
 * coordinate scope only — holding one never permits a merge, a push, or
 * spending — and every result keeps its honest status; a refused or
 * failed claim is returned with an `error` field so MCP clients see the
 * failure. Fencing tokens return only inside an acquired claim, to its
 * acquirer — the same custody the CLI keeps.
 */
import { claimNextBusWork } from '../fleet/bus-next-claim.js';
import { mutateBusWorkClaim } from '../fleet/bus-work-claims.js';
import {
  claimBusWorkJob, claimNextBusWorkJob, executeBusClaimBody, newBusClaimOpId,
} from './bus-claims.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { parseClaimKey } from './bus-v2-schema.js';
import { PROVIDERS, WORK_RESULT_OUTCOMES, WORK_TIERS } from './bus-v2-schema.js';
import { BUS_PRIORITIES } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** The `op` values `ashlr_agent_bus_claim` accepts — the claim verbs, kebab-cased. */
export const AGENT_BUS_CLAIM_OPS = [
  'next', 'message', 'claim', 'work-claim', 'work-claim-next',
] as const;
export type AgentBusClaimOp = typeof AGENT_BUS_CLAIM_OPS[number];

/** The read filters `next` shares with every bus read's `--contains`…`--body-kind` vocabulary. */
const NEXT_FILTER_KEYS = [
  'contains', 'since', 'before', 'priority', 'channel', 'topic',
  'from', 'excludeFrom', 'with', 'id', 'inReplyTo', 'bodyKind',
] as const;
/** The feed filters `work-claim-next` shares with `work feed`'s own dims (`to` rides beside them as the addressed agent). */
const JOB_NEXT_FILTER_KEYS = [
  'job', 'key', 'repo', 'provider', 'priority', 'tier', 'announcer', 'excludeAnnouncer',
  'with', 'channel', 'topic', 'result', 'diverged', 'id', 'since', 'before', 'contains',
] as const;

/**
 * The exact argument keys each op accepts — the same flags the matching
 * CLI verb takes. Anything else (a caller `root`, `runsDir`, `waitMs`, a
 * clock or a flag the verb does not have) is refused before dispatch, so
 * no claim option can be retargeted or smuggled past the CLI's own rules.
 * `action`-scoped keys (`owner`/`leaseMs`/`token`/`outcome`) are gated
 * per action inside the handler, the same way the CLI's per-action flag
 * sets refuse them.
 */
const OP_KEYS: Record<AgentBusClaimOp, readonly string[]> = {
  next: ['op', 'to', 'owner', 'leaseMs', ...NEXT_FILTER_KEYS],
  message: ['op', 'action', 'id', 'owner', 'leaseMs', 'token'],
  claim: ['op', 'action', 'claimKey', 'owner', 'leaseMs', 'token', 'outcome', 'id'],
  'work-claim': ['op', 'job', 'owner', 'leaseMs', 'key', 'id'],
  'work-claim-next': ['op', 'to', 'owner', 'leaseMs', ...JOB_NEXT_FILTER_KEYS],
};

const MESSAGE_ACTIONS = ['acquire', 'renew', 'release', 'complete'] as const;
const CLAIM_ACTIONS = ['acquire', 'renew', 'release'] as const;
const RELEASE_OUTCOMES = ['released', 'completed'] as const;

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

function reqInteger(args: Record<string, unknown>, key: string): number {
  const value = optInteger(args, key);
  if (value === undefined) invalid(`${key} is required.`);
  return value;
}

function optEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) invalid(`${key} must be one of: ${allowed.join(', ')}.`);
  return value as T;
}

/** A boolean wire flag — present means the filter applies; a non-boolean value is refused like every other mistyped arg. */
function optBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`${key} must be a boolean.`);
  return value;
}

function reqEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = optEnum(args, key, allowed);
  if (value === undefined) invalid(`${key} is required.`);
  return value;
}

/** `since`/`before` take the shared bus-read grammar — 15m, 2h, 1d, epoch ms or an ISO time — resolved to epoch ms. */
function optTime(args: Record<string, unknown>, key: 'since' | 'before'): number | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  const resolved = parseSince(value);
  if (resolved === null) invalid(`${key} must be 15m, 2h, 1d, epoch ms or an ISO time.`);
  return resolved;
}

/** Refuse argument keys an action does not take — the same per-action flag sets the CLI enforces. */
function refuseKeys(args: Record<string, unknown>, keys: readonly string[], context: string): void {
  const present = keys.filter(key => args[key] !== undefined);
  if (present.length > 0) invalid(`${present.sort().join(', ')} ${context}.`);
}

/** The channel/topic grammar every bus read and claim filter shares — the CLI's UsageError, surfaced as a call error. */
function optChannelName(args: Record<string, unknown>, key: 'channel' | 'topic'): string | undefined {
  const value = optString(args, key);
  if (value !== undefined && !agentChannelNameSchema.safeParse(value).success) {
    invalid(`${key} takes a bus channel ${key === 'channel' ? 'name' : 'topic'} (a-z, 0-9, _ -; 1-32 chars).`);
  }
  return value;
}

/** The `owner/name` repo slug normalized the way the CLI's `--repo` flag normalizes it before the feed sees it. */
function optRepo(args: Record<string, unknown>): string | undefined {
  const raw = optString(args, 'repo');
  if (raw === undefined) return undefined;
  const repo = busWorkFeedRepoKey(raw);
  if (repo === undefined) invalid('repo must be an owner/name repo slug.');
  return repo;
}

/** The lease owner label: the argument wins, PHM_AGENT_ID is the fallback, a per-op default may close the chain. */
function ownerLabel(args: Record<string, unknown>, fallback?: string): string | undefined {
  const value = optString(args, 'owner');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  if (self !== undefined && self.length > 0) return self;
  return fallback;
}

/** The addressed-agent label: the `to` argument wins, PHM_AGENT_ID is the fallback — the `[<agent>]` positional's default on both claim-next verbs. */
function optTo(args: Record<string, unknown>): string | undefined {
  const value = optString(args, 'to');
  if (value !== undefined && value.length > 0) return value;
  const self = process.env['PHM_AGENT_ID'];
  return self !== undefined && self.length > 0 ? self : undefined;
}

/** Claim outcomes that are honest non-acquisitions rather than call failures — the CLI's exit-0 set plus the dry well. */
const CLAIM_OK = new Set(['acquired', 'renewed', 'released', 'completed', 'empty']);

/**
 * Wrap the claim receipt: `{schema, op, ...result}` keeps every honest
 * status field (token, leaseUntil, holder, scope, candidates, held,
 * attempted, skipped), and a status outside the exit-0 set carries an
 * `error` so MCP clients flag the refused or failed claim.
 */
function claimResult(op: AgentBusClaimOp, result: Record<string, unknown>): Record<string, unknown> {
  const receipt = { schema: 'agent-bus.claim.v1', op, ...result };
  const status = result['status'];
  return typeof status === 'string' && CLAIM_OK.has(status)
    ? receipt
    : { ...receipt, error: typeof status === 'string' ? status : 'claim-failed' };
}

/**
 * Execute one `ashlr_agent_bus_claim` call. Throws on malformed arguments
 * (the native pipeline reports them as call errors); claim-level refusals
 * come back as the honest result status with an `error`.
 */
export async function handleAgentBusClaimTool(args: Record<string, unknown>): Promise<unknown> {
  const op = args['op'];
  if (typeof op !== 'string' || !(AGENT_BUS_CLAIM_OPS as readonly string[]).includes(op)) {
    invalid(`op must be one of: ${AGENT_BUS_CLAIM_OPS.join(', ')}.`);
  }
  const claimOp = op as AgentBusClaimOp;
  const allowed = OP_KEYS[claimOp];
  const extra = Object.keys(args).filter(key => !allowed.includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s) for op ${claimOp}: ${extra.sort().join(', ')}.`);

  switch (claimOp) {
    case 'next': {
      // claimNextBusWork — the atomic find-then-claim the v1 `work next`,
      // `comms bus next` and `fleet bus-next` verbs share: oldest
      // highest-priority live claimable envelope addressed to `to`.
      const to = optTo(args);
      if (to === undefined) invalid('to is required when PHM_AGENT_ID is not set.');
      const owner = ownerLabel(args, to);
      if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
      const result = claimNextBusWork({
        to, owner, leaseMs: reqInteger(args, 'leaseMs'),
        contains: optString(args, 'contains'), since: optTime(args, 'since'), before: optTime(args, 'before'),
        priority: optEnum(args, 'priority', BUS_PRIORITIES),
        channel: optChannelName(args, 'channel'), topic: optChannelName(args, 'topic'),
        from: optString(args, 'from'), excludeFrom: optString(args, 'excludeFrom'),
        with: optString(args, 'with'), id: optString(args, 'id'),
        inReplyTo: optString(args, 'inReplyTo'), bodyKind: optString(args, 'bodyKind'),
      });
      return claimResult(claimOp, result as unknown as Record<string, unknown>);
    }
    case 'message': {
      // mutateBusWorkClaim — the message-id lease journal `comms bus claim`
      // and `agents bus claim message` mutate: acquire takes owner+leaseMs,
      // renew/release/complete take the fencing token and nothing else.
      const action = reqEnum(args, 'action', MESSAGE_ACTIONS);
      const id = reqString(args, 'id');
      if (action === 'acquire') {
        refuseKeys(args, ['token'], 'does not apply to acquire');
        const owner = ownerLabel(args);
        if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
        return claimResult(claimOp, mutateBusWorkClaim({
          action, id, owner, leaseMs: reqInteger(args, 'leaseMs'),
        }) as unknown as Record<string, unknown>);
      }
      refuseKeys(args, ['owner', 'leaseMs'], `does not apply to ${action}`);
      return claimResult(claimOp, mutateBusWorkClaim({
        action, id, token: reqString(args, 'token'),
      }) as unknown as Record<string, unknown>);
    }
    case 'claim': {
      // executeBusClaimBody — the v2 claim-key verbs `agents bus claim
      // acquire|renew|release` run against the coordination table: acquire
      // takes claimKey+owner+leaseMs, renew adds the new lease length and
      // token, release settles with the token and outcome.
      const action = reqEnum(args, 'action', CLAIM_ACTIONS);
      const claimKey = reqString(args, 'claimKey');
      if (parseClaimKey(claimKey) === undefined) invalid('claimKey must be a v2 claim key (repo:, path:, queue: or pr:).');
      const opId = optString(args, 'id');
      let body: Record<string, unknown>;
      if (action === 'acquire') {
        refuseKeys(args, ['token', 'outcome'], 'does not apply to acquire');
        const owner = ownerLabel(args);
        if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
        body = { kind: 'work.claim', op: 'acquire', claimKey, owner, leaseMs: reqInteger(args, 'leaseMs') };
      } else if (action === 'renew') {
        refuseKeys(args, ['owner', 'outcome'], 'does not apply to renew');
        body = { kind: 'work.claim', op: 'renew', claimKey, token: reqString(args, 'token'), leaseMs: reqInteger(args, 'leaseMs') };
      } else {
        refuseKeys(args, ['owner', 'leaseMs'], 'does not apply to release');
        body = { kind: 'work.release', claimKey, token: reqString(args, 'token'),
          outcome: reqEnum(args, 'outcome', RELEASE_OUTCOMES) };
      }
      const result = executeBusClaimBody(body, opId ?? newBusClaimOpId(), {});
      return claimResult(claimOp, (result ?? { v: 2, status: 'unavailable' }) as unknown as Record<string, unknown>);
    }
    case 'work-claim': {
      // claimBusWorkJob — claim one declared key of an announced work-feed
      // job: the feed verifies the job is shown and open, the key resolves
      // from the job's own claimKeys, and the lease lands in the same
      // coordination table every other claim origin shares.
      const owner = ownerLabel(args);
      if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
      const key = optString(args, 'key');
      if (key !== undefined && parseClaimKey(key) === undefined) {
        invalid('key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const opId = optString(args, 'id');
      const result = claimBusWorkJob({
        job: reqString(args, 'job'), owner, leaseMs: reqInteger(args, 'leaseMs'),
        ...(key === undefined ? {} : { key }), ...(opId === undefined ? {} : { id: opId }),
      });
      return claimResult(claimOp, result as unknown as Record<string, unknown>);
    }
    case 'work-claim-next': {
      // claimNextBusWorkJob — the job-level companion to `next`: atomically
      // claims the next claimable work-feed job under the same filters
      // `work feed` accepts, so "give me work" never degrades into a read
      // followed by a claim that can lose the race. `to` is the addressed
      // agent the pending-work rule narrows to (argument, then
      // PHM_AGENT_ID, the `work claim-next [<agent>]` positional's default).
      const to = optTo(args);
      if (to === undefined) invalid('to is required when PHM_AGENT_ID is not set.');
      const owner = ownerLabel(args, to);
      if (owner === undefined) invalid('owner is required when PHM_AGENT_ID is not set.');
      // `key` is the claim-key overlap filter the CLI's --key flag applies:
      // candidates are jobs declaring a key overlapping it, and only the
      // overlapping declared keys are leased — never a non-overlapping
      // sibling standing in for the requested scope.
      const claimKey = optString(args, 'key');
      if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) {
        invalid('key must be a v2 claim key (repo:, path:, queue: or pr:).');
      }
      const result = claimNextBusWorkJob({
        owner, leaseMs: reqInteger(args, 'leaseMs'), to,
        jobId: optString(args, 'job'), claimKey, repo: optRepo(args),
        provider: optEnum(args, 'provider', PROVIDERS), priority: optEnum(args, 'priority', BUS_PRIORITIES),
        tier: optEnum(args, 'tier', WORK_TIERS),
        announcer: optString(args, 'announcer'), excludeAnnouncer: optString(args, 'excludeAnnouncer'),
        with: optString(args, 'with'), channel: optChannelName(args, 'channel'), topic: optChannelName(args, 'topic'),
        result: optEnum(args, 'result', WORK_RESULT_OUTCOMES), diverged: optBoolean(args, 'diverged'),
        id: optString(args, 'id'),
        since: optTime(args, 'since'), before: optTime(args, 'before'), contains: optString(args, 'contains'),
      });
      return claimResult(claimOp, result as unknown as Record<string, unknown>);
    }
  }
}
