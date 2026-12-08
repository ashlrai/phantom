/**
 * Agent-bus trail MCP adapter: the stigmergy trail-marker read — the same
 * `readTrailClaims` state-aware scan `phm trail list` shares with the
 * unified inbox's `trail` source, `agents bus work mine`'s trail section
 * and `agents bus status`'s trail probe, plus the checkpoint slot read
 * `phm trail resume` serves. The trail store (`<ashlr home>/stigmergy`,
 * docs/STIGMERGY.md) is how agents coordinate through the environment:
 * every `repo:`/`path:`/`queue:`/`pr:` claim leaves a marker carrying the
 * heartbeat, note, worktree and resumable checkpoint slot the shared
 * coordination table has no room for, so any agent can see live work and
 * pick up where another stalled.
 *
 * Every sibling surface shows only a slice of it:
 * `ashlr_agent_bus_claims` lists trail claims as bare coordination-table
 * rows (origin `resource`) with no marker detail, the unified inbox's
 * trail source itemizes only `expired` markers as stalled-work pickups
 * and `ashlr_agent_bus_work`'s trail section likewise narrows to expired
 * markers one agent's labels denote — so an MCP-connected agent could
 * see that a claim exists and that an expired one is pickup work, but
 * had no read answering "which trail claims are live right now, how
 * fresh is each heartbeat, what note/worktree/job did the claimant
 * record, and what does the saved checkpoint say" without shelling out
 * to `phm trail list|show|resume` or reaching for a CLI-only surface.
 *
 * `op` is required and picks one of the three `phm trail` read verbs —
 * `list` (`phm trail list`, every retained marker live-first freshest
 * heartbeat first), `show` (`phm trail show <key>`, one marker's view)
 * and `resume` (`phm trail resume <key>`, one marker's view plus the
 * parsed checkpoint its slot holds) — and every other argument takes
 * the same value rule the matching CLI shape shares, all validated
 * before any store read: `claimKey` is required on `show`/`resume` and
 * refused on `list`, taking the same `parseClaimKey` grammar
 * `phm trail claim` enforces (repo:<owner/name>, path:<owner/name>:<glob>,
 * queue:<id> or pr:<owner/name>#<n>); `limit` is accepted on `list` only,
 * an integer page bound of 1..TRAIL_MAX_CLAIMS that keeps the first
 * claims of the store's own order and makes the result report `matched`
 * (the scanned total before the slice) and `omitted` (the markers beyond
 * the shown page) — absent, every scanned claim returns exactly as
 * `phm trail list` prints them. `list` also takes the shared bus read
 * filter set `phm trail list` flags apply — `status` (`live`/`expired`),
 * `job` (the marker's jobId citation), `key` (claim-key overlap under
 * `claimKeysOverlap`), `repo` (owner/name scope), `owner`/`excludeOwner`
 * (identity-label resolution), `contains` (the rendered text fields) and
 * `since`/`before` (the `leaseUntil` window, the same 15m/2h/1d/epoch-ms/
 * ISO grammar every bus read's time filter takes) — all refused on
 * `show`/`resume`, where a single named marker needs no narrowing.
 * Unknown keys, wrong types, caller roots, paths, cwds and clocks are all
 * refused before the store is touched.
 *
 * The read is the state-aware `readTrailClaims` scan — the claims dir is
 * probed before a single marker is trusted: `missing` is a
 * verified-absent claims dir (no marker can exist without it, so `show`
 * and `resume` answer a proven `claim: null`, never an undecidable
 * miss), `available` the classified views and `unavailable` any read
 * that cannot prove the marker set — a throwing scan degrades to the
 * same `unavailable` state, never an empty list passed off as fact.
 * `unreadable` counts damaged marker files the strict per-file read
 * skipped and `truncated` marks a scan capped at TRAIL_MAX_CLAIMS whose
 * tail was never read, so a partial marker set is a floor, never a
 * complete list — the same honesty `phm trail list` reports through the
 * shared `listTrailClaimsFiltered` read. `show`/`resume` find the claim
 * inside that one scan, so a
 * corrupt marker for the named key answers `claim: null` beside the
 * `unreadable` count rather than a guessed view; `resume` then reads
 * the checkpoint slot `publicView` proved exists through the same
 * `readAgentCheckpoint`/`parseAgentCheckpoint` validation `phm trail
 * resume` applies — a slot that fails validation answers
 * `checkpoint: null`, and a claim with no slot answers the same, the
 * slot path on the claim view distinguishing "no checkpoint saved"
 * from "saved but unreadable".
 *
 * Served on the native `phm mcp` gateway as `ashlr_agent_bus_trail`
 * (`handleAgentBusTrailTool`). Read-only: the trail store root stays
 * server-owned under `ashlrHome()` — no caller root, path, cwd, dir or
 * clock is accepted — and the tool never claims, beats, releases,
 * saves, sweeps or resumes into execution; markers coordinate the
 * machine's environment and grant no execution, claim, merge, push,
 * spend or dispatch authority. Owner labels are claim labels the
 * claimant wrote, never authenticated identities; `note`, `worktree`
 * and the checkpoint's authored fields are agent-authored untrusted
 * data the caller interprets — every native result still passes the
 * shared secret scrub.
 */
import {
  readAgentCheckpoint, type AgentCheckpoint,
} from '../agent-checkpoint.js';
import {
  readTrailClaims,
  type TrailClaimView, type TrailClaimsRead,
} from '../stigmergy.js';
import { parseClaimKey } from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { BUS_READ_CONTAINS_MAX } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  listTrailClaimsFiltered, TRAIL_CLAIM_STATES, TRAIL_CLAIMS_LIST_LIMIT_MAX,
  type TrailClaimsListOptions, type TrailClaimsListResult, type TrailClaimsOwnerMatch,
} from './trail-claims-list.js';

/** The `phm trail` read verbs the tool mirrors — claim/beat/release/save/sweep stay CLI-only writes. */
export const AGENT_BUS_TRAIL_OPS = ['list', 'show', 'resume'] as const;
export type AgentBusTrailOp = (typeof AGENT_BUS_TRAIL_OPS)[number];

/** The claim-store owner-label bound — wider than the 128-char marker owner field because filter refs are routing labels, not stored owners. */
const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids share — the trail `jobId` citation grammar: 1-128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

/** The `list`-only filter keys — the same names `phm trail list` flags take; refused on `show`/`resume`. */
const TRAIL_LIST_FILTER_KEYS = ['status', 'job', 'key', 'repo', 'owner', 'excludeOwner', 'contains', 'since', 'before'] as const;

const TRAIL_KEYS = new Set(['op', 'claimKey', 'limit', ...TRAIL_LIST_FILTER_KEYS]);

export interface AgentBusTrailArgs {
  /** Which `phm trail` read verb to run — `list` every marker, `show`/`resume` the one `claimKey` names. */
  op: AgentBusTrailOp;
  /** The v2 claim key `show`/`resume` resolve — required on those ops, refused on `list`. */
  claimKey?: string;
  /** `list` only: keep the first `limit` claims of the store's own order; the result then reports `matched`/`omitted`. */
  limit?: number;
  /** `list` only: keep markers in this lifecycle state — `live` or `expired`. */
  status?: string;
  /** `list` only: keep markers whose `jobId` citation equals this routing label. */
  job?: string;
  /** `list` only: keep markers whose claim key overlaps this v2 claim key under `claimKeysOverlap`. */
  key?: string;
  /** `list` only: keep markers scoped to this normalized `owner/name` repo slug. */
  repo?: string;
  /** `list` only: keep markers whose owner label matches this routing ref through identity-label resolution. */
  owner?: string;
  /** `list` only: drop markers whose owner label matches this routing ref — the `owner` resolution inverted. */
  excludeOwner?: string;
  /** `list` only: keep markers whose rendered text fields carry this needle. */
  contains?: string;
  /** `list` only: keep markers whose `leaseUntil` lands at or after this epoch-ms cutoff. */
  since?: number;
  /** `list` only: keep markers whose `leaseUntil` lands strictly before this epoch-ms cutoff. */
  before?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `op` is
 * required and must be one of the closed AGENT_BUS_TRAIL_OPS set;
 * `claimKey` takes the same `parseClaimKey` grammar `phm trail claim`
 * enforces and is required on `show`/`resume` while refused on `list`;
 * `limit` is an integer page bound of 1..TRAIL_MAX_CLAIMS accepted on
 * `list` only; the `list` filter set takes the same value rules the
 * matching CLI flags and `claim list`/`work statuses` arguments share —
 * `status` the live/expired enum, `job` the printable routing-label
 * grammar, `key` the `parseClaimKey` grammar, `repo` the `owner/name`
 * slug normalized through `busWorkFeedRepoKey`, `owner`/`excludeOwner`
 * the printable-label bound, `contains` the shared bus `--contains`
 * bound and `since`/`before` the shared bus time grammar resolved
 * through `parseSince` — and is refused whole on `show`/`resume`, where
 * a single named marker needs no narrowing. Unknown keys, wrong types,
 * caller roots, paths, cwds and malformed values are all refused before
 * the store is touched.
 */
export function parseAgentBusTrailArgs(args: Record<string, unknown>): AgentBusTrailArgs | null {
  if (Object.keys(args).some(key => !TRAIL_KEYS.has(key))) return null;
  const op = args.op;
  if (typeof op !== 'string' || !(AGENT_BUS_TRAIL_OPS as readonly string[]).includes(op)) return null;
  const parsed: AgentBusTrailArgs = { op: op as AgentBusTrailOp };
  const claimKey = args.claimKey;
  if (claimKey !== undefined) {
    if (typeof claimKey !== 'string' || parseClaimKey(claimKey) === undefined) return null;
    parsed.claimKey = claimKey;
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > TRAIL_CLAIMS_LIST_LIMIT_MAX) return null;
    parsed.limit = limit;
  }
  if (parsed.op === 'list') {
    if (parsed.claimKey !== undefined) return null;
    const status = args.status;
    if (status !== undefined) {
      if (typeof status !== 'string' || !(TRAIL_CLAIM_STATES as readonly string[]).includes(status)) return null;
      parsed.status = status;
    }
    const job = args.job;
    if (job !== undefined) {
      if (typeof job !== 'string' || !JOB_LABEL.test(job)) return null;
      parsed.job = job;
    }
    const key = args.key;
    if (key !== undefined) {
      if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
      parsed.key = key;
    }
    const repo = args.repo;
    if (repo !== undefined) {
      if (typeof repo !== 'string') return null;
      const normalized = busWorkFeedRepoKey(repo);
      if (normalized === undefined) return null;
      parsed.repo = normalized;
    }
    const owner = args.owner;
    if (owner !== undefined) {
      if (typeof owner !== 'string' || !OWNER_LABEL.test(owner)) return null;
      parsed.owner = owner;
    }
    const excludeOwner = args.excludeOwner;
    if (excludeOwner !== undefined) {
      if (typeof excludeOwner !== 'string' || !OWNER_LABEL.test(excludeOwner)) return null;
      parsed.excludeOwner = excludeOwner;
    }
    const contains = args.contains;
    if (contains !== undefined) {
      if (typeof contains !== 'string' || contains.trim() === '' || contains.length > BUS_READ_CONTAINS_MAX) return null;
      parsed.contains = contains;
    }
    const since = args.since;
    if (since !== undefined) {
      if (typeof since !== 'string') return null;
      const resolved = parseSince(since);
      if (resolved === null) return null;
      parsed.since = resolved;
    }
    const before = args.before;
    if (before !== undefined) {
      if (typeof before !== 'string') return null;
      const resolved = parseSince(before);
      if (resolved === null) return null;
      parsed.before = resolved;
    }
    return parsed;
  }
  if (parsed.claimKey === undefined || parsed.limit !== undefined ||
      TRAIL_LIST_FILTER_KEYS.some(filter => args[filter] !== undefined)) return null;
  return parsed;
}

export interface AgentBusTrailDeps {
  /** The filtered list read — `listTrailClaimsFiltered` by default; tests inject a fixture. */
  list?: (options: TrailClaimsListOptions) => TrailClaimsListResult;
  /** The state-aware marker scan `show`/`resume` resolve inside — `readTrailClaims` by default; tests inject a fixture. */
  readTrail?: (options: { dir?: string; now?: number }) => TrailClaimsRead;
  /** The checkpoint slot read — `readAgentCheckpoint` by default; a throwing read degrades to `checkpoint: null`. */
  readCheckpoint?: (path: string) => Promise<AgentCheckpoint>;
}

interface AgentBusTrailMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

interface AgentBusTrailBase extends AgentBusTrailMeta {
  /** The marker store's own state — `missing` verified-absent, `available` scanned, `unavailable` unproven. */
  state: TrailClaimsRead['state'];
  /** Damaged marker files the strict per-file read skipped — degraded coverage, the set a floor. */
  unreadable: number;
  /** True when the scan hit TRAIL_MAX_CLAIMS and never read the tail — `claims`/`claim` are then a floor. */
  truncated: boolean;
}

export interface AgentBusTrailListResult extends AgentBusTrailBase {
  op: 'list';
  /** Every scanned marker the filters kept, live first then freshest heartbeat first — the `phm trail list` order. */
  claims: TrailClaimView[];
  /** Present only when `limit` was given: the filtered total before the slice. */
  matched?: number;
  /** Present only when `limit` was given: the markers beyond the shown page. */
  omitted?: number;
  /** Present only when `owner` was given: how the ref resolved — an identity-label match or the exact-label fallback, with the registry state behind it. */
  owner?: TrailClaimsOwnerMatch;
  /** Present only when `excludeOwner` was given: the same resolution report `owner` carries, inverted. */
  excludeOwner?: TrailClaimsOwnerMatch;
}

export interface AgentBusTrailShowResult extends AgentBusTrailBase {
  op: 'show';
  /** The named marker's view, or null — a proven miss under `missing`, an absent-or-corrupt marker under `available` (see `unreadable`), never a guessed view under `unavailable`. */
  claim: TrailClaimView | null;
}

export interface AgentBusTrailResumeResult extends AgentBusTrailBase {
  op: 'resume';
  /** The named marker's view, or null under the same rules `show` applies. */
  claim: TrailClaimView | null;
  /** The parsed checkpoint the claim's slot holds — null when no slot exists or the slot fails the same validation `phm trail resume` applies; agent-authored untrusted data. */
  checkpoint: AgentCheckpoint | null;
}

/** The op-discriminated result union with the MCP envelope metadata on every member. */
export type AgentBusTrailResult =
  | AgentBusTrailListResult
  | AgentBusTrailShowResult
  | AgentBusTrailResumeResult;

const trailMeta = (): AgentBusTrailMeta => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: new Date().toISOString(),
});

/**
 * One trail read. `list` runs the shared `listTrailClaimsFiltered` read —
 * the identical filtered projection `phm trail list` serves, so marker
 * classification, ordering, the filter semantics and the
 * missing/available/unavailable honesty can never diverge between the
 * surfaces — while `show`/`resume` resolve inside the same
 * `readTrailClaims` scan every other trail consumer shares, one
 * consistent snapshot, and `resume` adds only the checkpoint slot read
 * `phm trail resume` performs, through the same `readAgentCheckpoint`
 * validation. A store that cannot be proven reports `state:
 * 'unavailable'` with empty claims and zeroed counts — never an invented
 * empty marker set — and a throwing checkpoint read reports
 * `checkpoint: null`, matching `resumeTrail`'s own degradation. An
 * `invalid` list verdict cannot arise through `parseAgentBusTrailArgs`
 * (every filter is validated before this runs) but passes through as the
 * `{ error: 'invalid' }` refusal rather than a guessed projection.
 */
export async function readAgentBusTrail(
  args: AgentBusTrailArgs,
  deps: AgentBusTrailDeps = {},
): Promise<AgentBusTrailResult | { error: 'invalid' }> {
  const meta = trailMeta();
  if (args.op === 'list') {
    const list = deps.list ?? listTrailClaimsFiltered;
    let result: TrailClaimsListResult;
    try {
      result = list({
        ...(args.status === undefined ? {} : { status: args.status }),
        ...(args.job === undefined ? {} : { job: args.job }),
        ...(args.key === undefined ? {} : { key: args.key }),
        ...(args.repo === undefined ? {} : { repo: args.repo }),
        ...(args.owner === undefined ? {} : { owner: args.owner }),
        ...(args.excludeOwner === undefined ? {} : { excludeOwner: args.excludeOwner }),
        ...(args.contains === undefined ? {} : { contains: args.contains }),
        ...(args.since === undefined ? {} : { since: args.since }),
        ...(args.before === undefined ? {} : { before: args.before }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      });
    } catch { result = { status: 'unavailable', asOf: meta.generatedAt }; }
    if (result.status === 'invalid') return { error: 'invalid' };
    if (result.status === 'unavailable') {
      return { ...meta, op: 'list', state: 'unavailable', claims: [], unreadable: 0, truncated: false };
    }
    return {
      ...meta, op: 'list', state: result.state, claims: result.claims,
      unreadable: result.unreadable, truncated: result.truncated,
      ...(result.matched === undefined ? {} : { matched: result.matched, omitted: result.omitted }),
      ...(result.owner === undefined ? {} : { owner: result.owner }),
      ...(result.excludeOwner === undefined ? {} : { excludeOwner: result.excludeOwner }),
    };
  }
  const readTrail = deps.readTrail ?? readTrailClaims;
  let scan: TrailClaimsRead;
  try { scan = readTrail({}); }
  catch { scan = { state: 'unavailable', claims: [], unreadable: 0, truncated: false }; }
  const base: AgentBusTrailBase = {
    ...meta,
    state: scan.state, unreadable: scan.unreadable, truncated: scan.truncated,
  };
  const claim = scan.claims.find(item => item.claimKey === args.claimKey) ?? null;
  if (args.op === 'show') return { ...base, op: 'show', claim };
  let checkpoint: AgentCheckpoint | null = null;
  if (claim?.checkpoint !== undefined) {
    try { checkpoint = await (deps.readCheckpoint ?? readAgentCheckpoint)(claim.checkpoint); }
    catch { checkpoint = null; }
  }
  return { ...base, op: 'resume', claim, checkpoint };
}

/**
 * Execute one `ashlr_agent_bus_trail` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * op's projection verbatim — `missing`/`unavailable` keep their own
 * state rather than an invented empty marker set.
 */
export async function handleAgentBusTrailTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusTrailArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusTrail(parsed);
}
