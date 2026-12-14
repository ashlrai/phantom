/**
 * Agent-bus wakes MCP adapter: the wake-hint read — `readAgentWakes` and
 * `readAllWakes`, the same reads `phm agents bus wakes` and
 * `phm agents bus wakes --all` serve. `ashlr_agent_bus_work`'s digest
 * carries only a capped newest slice of the queue tail; this tool answers
 * the wake questions that slice cannot — "which hints arrived since my
 * last check", "which wake was about job X", "whose hints keep landing" —
 * with the projection's own filters and its per-hint resolution: every
 * `bus.send` hint resolves the live message it refers to (summary,
 * priority, sender handle, channel, and for claimable work or a job
 * citation the live `held`/`holder` plus `job` feed-state evidence), and
 * every `wh-…` claim-holder hint re-derives the terminal `work.status`
 * receipt that woke the holder. A hint is a routing hint to read the
 * inbox — never a body, never authority.
 *
 * Served twice off this one implementation: `fleet_agent_wakes` on the
 * isolated phantom-fleet server and `ashlr_agent_bus_wakes` on the native
 * `phm mcp` gateway (`handleAgentBusWakesTool`), so the two surfaces can
 * never disagree on an argument rule, a filter's meaning or a page's
 * honest counts. `ashlr_agent_bus_work` answers "what is pending for me"
 * and `ashlr_agent_bus_inbox` the addressed-mail page; this tool answers
 * the wake-hint slice an MCP-connected agent could not page without
 * shelling out to `phm` or reaching for the isolated fleet server.
 *
 * `agent` is optional. Supplied, it resolves through the server-owned
 * identity registry with the same handle/`agent:`/stable-id/alias refs
 * `resolveAgent` accepts; a ref that resolves to no identity but matches
 * the printable-label rule keeps literal-`to` matching under `scope:
 * 'label'` — the same fallback the CLI read reports — so hints queued
 * under a bare coordination label stay readable by their addressee, and a
 * resolved ref reads that identity's queue under `scope: 'identity'`.
 * Omitted, the read is fleet-wide — every hint in the bounded queue tail
 * across all addressees under `scope: 'fleet'`, the same
 * `phm agents bus wakes --all` read — so a leader or comms pass sees who
 * has pending hints in one call instead of one per identity.
 * `since`, `job`, `from`, `excludeFrom`, `to`, `with`, `channel`, `topic`,
 * `priority`, `contains`, `thread`, `inReplyTo`, `bodyKind`, `result`,
 * `key`, `repo`, `referent` and `id` apply the same rules the `phm agents bus wakes`
 * flags share and are validated before any store read; the page always
 * reports `matched` (every hint the bounded queue tail accepted before
 * its row cap), `truncated` (the queue tail or cap cut matches beyond
 * the shown slice) and `skipped` (the verified damaged-row count inside
 * the observed window), so a capped or partially damaged list is never
 * passed off as the whole queue. Read-only: no caller root, path or cwd
 * is accepted — the store, registry, hold table, wake queue and feed
 * roots stay server-owned — and the tool never claims, acks, replies,
 * posts or renews TTL. Routing labels are data, never authenticated
 * identity; an unreadable store, registry, hold table or wake queue
 * stays `unavailable`/`retryable`/`unknown-agent`/`invalid` with its own
 * reason, and `held`/`job`/referent resolution degrade to null or
 * unknown — never an empty page or proven-free work passed off as fact.
 */
import {
  busReadContains, readAgentWakes, readAllWakes, WAKE_REFERENT_STATES,
  type AllWakesPage, type WakePage, type WakeReferentState,
} from './bus-unified.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** The printable-label rule `agent`, `job`, `from`, `excludeFrom` and `id` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const WAKE_KEYS = new Set(['agent', 'since', 'before', 'job', 'from', 'excludeFrom', 'to', 'with', 'channel', 'topic', 'priority', 'contains', 'id', 'thread', 'inReplyTo', 'bodyKind', 'result', 'key', 'repo', 'referent']);
const LABEL_KEYS = ['job', 'from', 'excludeFrom', 'to', 'with', 'id', 'thread', 'inReplyTo', 'bodyKind'] as const;

export interface AgentBusWakesArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — resolved through the server-side registry. Omit for the fleet-wide read: every hint in the bounded queue tail, each row's own `to` naming its addressee. */
  agent?: string;
  /** Keep only hints recorded strictly after this epoch-ms cutoff — the wakes read's own boundary. */
  since?: number;
  /** Keep only hints recorded strictly before this epoch-ms cutoff — the exclusive upper bound composing with `since` into the wakes read's own `(since, before)` window on queue time. */
  before?: number;
  /** Keep only hints provably naming this job id — the same `busBodyJobMatch` rule every bus `--job` read applies. */
  job?: string;
  /** Keep only hints sent under any registered spelling of this sender ref. */
  from?: string;
  /** Drop hints sent under any registered spelling of this sender ref. */
  excludeFrom?: string;
  /** Keep only hints whose own `to` recipient label this ref resolves to — every registered spelling of one identity, exact-label matching when the ref resolves to nothing; the same `agentRefAddressMatcher` rule `phm agents bus wakes --to` and the other bus reads' `--to`/`--from` apply, so the fleet read narrows to one addressee without a per-identity pass. */
  to?: string;
  /** Keep only hints that ARE the two-way exchange the addressed agent and this peer name — decided on the hint's own queue-row to/from, an agent-identity to and a peer from; meaningful only with `agent` — the fleet-wide read reports an honest empty match — the same rule `phm agents bus wakes --with` applies. */
  with?: string;
  /** Keep only hints addressed to `group:<name>:*` of this channel — the same room prefix `phm agents bus wakes --channel` and every other bus read's channel filter match. */
  channel?: string;
  /** Keep only hints whose own `to` label parses to this exact topic component of a well-formed `group:<room>:<topic>` address — the same `groupAddressTopicOf` match `phm agents bus wakes --topic` and every other bus read's topic filter apply, composing with `channel` into one room AND one topic. */
  topic?: string;
  /** Keep only hints in one exact P0–P3 band, decided on the resolved referent — the same match `phm agents bus wakes --priority` applies. */
  priority?: BusPriority;
  /** Keep only hints whose resolved referent text carries this needle — the shared `--contains` rule. */
  contains?: string;
  /** Keep only the hint whose own id is strictly equal to the value — the triggering envelope's wire id on a bus.send hint, the wh-… claim-holder id on those — the same exact-id match `phm agents bus wakes --id` applies. */
  id?: string;
  /** Keep only hints whose resolved referent is a note/context body carrying this v2 thread label — the same match `phm agents bus wakes --thread` applies. */
  thread?: string;
  /** Keep only hints whose resolved referent body cites this envelope id through its own inReplyTo field — the same own-property exact match `phm agents bus wakes --in-reply-to` applies. */
  inReplyTo?: string;
  /** Keep only hints whose resolved referent body carries this exact kind discriminator — the same `busBodyKind` match `phm agents bus wakes --body-kind` applies; a resolved claim-holder hint's citing work.status receipt matches only `work.status`. */
  bodyKind?: string;
  /** Keep only hints whose resolved referent is a `work.result` body reporting this outcome — the same `WORK_RESULT_OUTCOMES` codes and kind-scoped `busBodyResultOutcome` match `phm agents bus wakes --result` applies; a claim-holder hint's citing work.status receipt and unresolved/unknown referents never match. */
  result?: WorkResultOutcome;
  /** Keep only hints whose resolved referent provably declares a claim key overlapping this v2 claim key — an ordinary bus.send hint through its live message's body, a resolved claim-holder hint through the job its citing status names in the durable statuses registry — the same `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict `phm agents bus wakes --key` applies; unresolved/unknown referents never match. */
  key?: string;
  /** Keep only hints whose resolved referent provably scopes to this `owner/name` repo — the normalized lowercase key `busWorkFeedRepoKey` returns; an ordinary bus.send hint through its live message's body, a resolved claim-holder hint through the job its citing status names in the durable statuses registry — the same `busBodyRepoMatch` verdict `phm agents bus wakes --repo` applies; unresolved/unknown referents never match. */
  repo?: string;
  /** Keep only hints whose own resolution verdict equals this state — `resolved` when the referent is live evidence, `unresolved` when the store holds none — the same match `phm agents bus wakes --referent` applies; `unknown` is not a value because an unreadable store makes the read unavailable first. */
  referent?: WakeReferentState;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * is optional — supplied it selects the addressed read, omitted it
 * selects the fleet-wide read — and every other key takes the same value
 * rules `phm agents bus wakes` flags and the other bus reads share:
 * `job`/`from`/`excludeFrom`/`to`/`with`/`id`/`thread`/`inReplyTo`/`bodyKind`
 * printable routing labels (`id` the exact hint-id match), `channel` and
 * `topic` the strict channel-name grammar, the P0–P3 priority enum, the
 * `WORK_RESULT_OUTCOMES` result-outcome enum, `key` the v2 claim-key
 * grammar `parseClaimKey` owns (wider than the printable-label bound — a
 * `path:` glob may carry spaces), `repo` the `owner/name` repo slug
 * `busWorkFeedRepoKey` normalizes, `since`/`before` the shared
 * `15m`/`2h`/`1d`/epoch-ms/ISO grammar resolved to a safe non-negative
 * epoch-ms integer, and `contains` the bounded free-text needle
 * `busReadContains` normalizes. Unknown keys, wrong types, caller roots
 * and malformed values are all refused before the store is touched.
 */
export function parseAgentBusWakesArgs(args: Record<string, unknown>): AgentBusWakesArgs | null {
  if (Object.keys(args).some(key => !WAKE_KEYS.has(key))) return null;
  const agent = args.agent;
  if (agent !== undefined && (typeof agent !== 'string' || !BUS_LABEL.test(agent))) return null;

  const parsed: AgentBusWakesArgs = {};
  if (agent !== undefined) parsed.agent = agent;
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    parsed[key] = value;
  }
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    parsed.channel = channel;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    parsed.topic = topic;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority as BusPriority;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result as WorkResultOutcome;
  }
  const key = args.key;
  if (key !== undefined) {
    // The v2 claim-key grammar `parseClaimKey` owns — wider than the
    // printable-label bound a `path:` glob needs — the same validation
    // `ashlr_agent_bus_inbox`'s key filter applies.
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    // The `owner/name` slug grammar `busWorkFeedRepoKey` owns — the same
    // normalization `ashlr_agent_bus_inbox`'s repo filter applies.
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    parsed.repo = normalized;
  }
  const referent = args.referent;
  if (referent !== undefined) {
    if (typeof referent !== 'string' || !(WAKE_REFERENT_STATES as readonly string[]).includes(referent)) return null;
    parsed.referent = referent as WakeReferentState;
  }
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.before = resolved;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  return parsed;
}

export interface AgentBusWakesDeps {
  read?: typeof readAgentWakes;
  readAll?: typeof readAllWakes;
}

interface AgentBusWakesMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared wake-page union with the MCP envelope metadata on every member, so `status` still narrows. */
export type AgentBusWakesResult = (WakePage | AllWakesPage) extends infer Member
  ? Member extends WakePage | AllWakesPage ? AgentBusWakesMeta & Member : never
  : never;

/**
 * One wake-hint page through the shared `readAgentWakes`/`readAllWakes`
 * projections — the identical reads `phm agents bus wakes` and
 * `phm agents bus wakes --all` run, so identity/label scope, fleet scope,
 * queue-tail `matched`/`truncated` honesty, claim-holder citation
 * re-derivation and per-hint message resolution can never diverge
 * between the CLI and this tool. Every page status passes through
 * untouched: `ok` keeps `agent`, `scope`, `wakes`, `matched` and
 * `truncated`; `unknown-agent`, `unavailable` and `invalid` keep their
 * own status and reason — never an invented empty page passed off as
 * "no wakes".
 */
export async function readAgentBusWakes(
  args: AgentBusWakesArgs,
  deps: AgentBusWakesDeps = {},
): Promise<AgentBusWakesResult> {
  const filter = {
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.with === undefined ? {} : { with: args.with }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.topic === undefined ? {} : { topic: args.topic }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.inReplyTo === undefined ? {} : { inReplyTo: args.inReplyTo }),
    ...(args.bodyKind === undefined ? {} : { bodyKind: args.bodyKind }),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.key === undefined ? {} : { key: args.key }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.referent === undefined ? {} : { referent: args.referent }),
  };
  const page: WakePage | AllWakesPage = args.agent === undefined
    ? (deps.readAll ?? readAllWakes)(args.since, {}, filter)
    : (deps.read ?? readAgentWakes)(args.agent, args.since, {}, filter);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...page,
  };
}

/**
 * Execute one `ashlr_agent_bus_wakes` call on the native gateway. Malformed
 * arguments come back as an `{ error }` refusal payload (the native
 * pipeline flags it `isError`); a well-formed call returns the wake page
 * verbatim — an `unknown-agent`, `unavailable` or `invalid` read keeps its
 * own status and reason rather than an invented empty page.
 */
export async function handleAgentBusWakesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusWakesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusWakes(parsed);
}
