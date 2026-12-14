/**
 * Query-param validation for `GET /api/verse/agent-bus/work-feed` — the same
 * filter rules the two feed CLIs (`phm fleet work-feed`, `phm agents bus work
 * feed`) apply to argv, shared so the HTTP read and the CLI reads can never
 * disagree on what a value means. Read-only: builds the `projectBusWorkFeedView`
 * filter set plus the claims-join flag; it reads no store itself beyond the
 * identity registry the `to`/`owner`/`excludeOwner` matchers resolve through, and an
 * unresolvable ref or unreadable registry keeps exact-label matching exactly
 * like the CLI flags. Every malformed value is a usage error, never a silent
 * empty view.
 */
import { parseSince } from '../fleet/agent-messages.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { agentChannelNameSchema } from './bus-identity.js';
import {
  busWorkFeedExchangeMatcher, busWorkFeedHolderMatcher, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey,
  BUS_WORK_FEED_CONTAINS_MAX, BUS_WORK_FEED_LIMIT_MAX, type BusWorkFeedViewFilters,
} from './bus-work-feed-read.js';
import {
  PROVIDERS, parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome,
} from './bus-v2-schema.js';

/** Raw query values as `URLSearchParams.get` returns them; absent keys are undefined. */
export interface BusWorkFeedQueryInput {
  claims?: string;
  status?: string;
  job?: string;
  repo?: string;
  provider?: string;
  /** The P0..P3 band the work.post announcement envelope carried — the same `--priority` rule every other bus read applies, matched on the job's own priority field. */
  priority?: string;
  tier?: string;
  to?: string;
  /** Peer ref the `with` exchange pairs with `to` — requires `to`. */
  with?: string;
  owner?: string;
  /** Announcer ref to drop — the `owner` match inverted under the same identity-label rule. */
  excludeOwner?: string;
  /** Claim-holder ref — keeps only jobs carrying a live hold whose recorded owner label resolves to this identity; implies the claims join like `open`/`claimable`. */
  holder?: string;
  since?: string;
  before?: string;
  contains?: string;
  channel?: string;
  /** Topic component of a `group:<room>:<topic>` announcement address to keep. */
  topic?: string;
  /** Newest `work.result` citation outcome to keep; one of WORK_RESULT_OUTCOMES. */
  result?: string;
  /** Keep only jobs whose newest `work.result` citation diverges from the last status move; literal `true` like `open`/`claimable`, implying no claims join. */
  diverged?: string;
  /** Retained envelope wire id to keep; matches the job's postId/statusId/result citations. */
  id?: string;
  /** V2 claim key to keep jobs whose declared claimKeys overlap under `claimKeysOverlap` — the same verdict `claim list --key`, `work statuses --key` and claim acquire apply. */
  key?: string;
  open?: string;
  claimable?: string;
  /** Newest-first page bound applied after the filters; absent means the whole filtered view. */
  limit?: string;
}

export type BusWorkFeedQuery =
  | { ok: true; claims: boolean; filters: BusWorkFeedViewFilters; limit?: number }
  | { ok: false; error: string };

/** Printable ASCII routing labels, the same constraint the feed CLIs' --to/--owner/--job enforce. */
const LABEL = /^[\x21-\x7e]{1,128}(?![\s\S])/;

const invalid = (error: string): BusWorkFeedQuery => ({ ok: false, error });

/**
 * Validate one work-feed query into the claims-join flag and the view filter
 * set. `claims`, `open`, `claimable` and `diverged` accept only the literal
 * `true` — the same strictness the endpoint's `claims` parameter always had —
 * and `open`, `claimable` or `holder` imply the claims join exactly like the
 * CLI flags (`diverged` needs none: the verdict reads the job's own
 * citations; `holder` matches each live hold's recorded owner label, so it
 * reads the same bounded hold set `open`/`claimable` consume). `repo`
 * normalizes through `busWorkFeedRepoKey` (the lowercase `owner/name` claim-key
 * rule), `since` and `before` parse through the shared `parseSince` grammar
 * (15m, 2h, 1d, epoch ms or an ISO time) — `since` inclusive, `before`
 * exclusive on the job's `updatedAt`, so the pair reads one [since, before)
 * window — and `contains` takes a non-empty needle of at most
 * `BUS_WORK_FEED_CONTAINS_MAX` characters, `channel` takes the strict
 * bus channel-name grammar — a raw `group:<channel>:` prefix match on the
 * announcement address, never a registry-dependent guess — and `topic`
 * takes the same grammar for the topic component of a well-formed
 * `group:<room>:<topic>` announcement address, the `groupAddressTopicOf`
 * match `work next --topic` applies. `priority` keeps only jobs whose
 * announcement envelope carried that exact P0..P3 band — the same
 * `envelope.priority` equality every other bus read's `--priority` applies,
 * decided on the job's own priority field. `result` keeps
 * jobs whose newest `work.result` citation carries that outcome — one of the
 * `WORK_RESULT_OUTCOMES` codes — `diverged` keeps only jobs whose newest
 * `work.result` citation reports a terminal outcome newer than the job's
 * last status move while the job still reads open — the
 * `busWorkJobDivergedResult` verdict the unified inbox's reconciliation
 * items share — `id` keeps only jobs whose retained
 * envelope citations (the `work.post` announcement, newest `work.status`
 * receipt or newest `work.result` receipt) include that wire id — the same
 * `busWorkFeedJobCitesEnvelope` match the feed `--id` flag and the `work
 * mine` digest's job sections apply — `with` keeps only the two-way
 * exchange the `to` agent and one peer name, either direction on the
 * announcement's `to`/`owner` labels and requiring `to` like every bus
 * `--with` read — `key` keeps only jobs declaring a claim key overlapping
 * that v2 claim key under the same `claimKeysOverlap` verdict `claim list
 * --key`, `work statuses --key` and claim acquire apply, validated by the
 * `parseClaimKey` grammar (wider than the printable-label bound — a
 * `path:` glob may carry spaces) — and `limit` is the
 * page bound `sliceBusWorkFeedView` applies after the filters — an integer
 * in 1..BUS_WORK_FEED_LIMIT_MAX, absent meaning the whole filtered view.
 */
export function parseBusWorkFeedQuery(
  input: BusWorkFeedQueryInput,
  options: { root?: string; now?: number } = {},
): BusWorkFeedQuery {
  const flag = (value: string | undefined): boolean | undefined | 'invalid' =>
    value === undefined ? undefined : value === 'true' ? true : 'invalid';
  const claims = flag(input.claims), open = flag(input.open), claimable = flag(input.claimable),
    diverged = flag(input.diverged);
  if (claims === 'invalid' || open === 'invalid' || claimable === 'invalid' || diverged === 'invalid') {
    return invalid('claims, open, claimable and diverged take only the value true.');
  }
  const filters: BusWorkFeedViewFilters = {};
  if (input.status !== undefined) {
    if (!(WORK_STATUSES as readonly string[]).includes(input.status)) {
      return invalid(`status takes one of ${WORK_STATUSES.join(', ')}.`);
    }
    filters.status = input.status as WorkJob['status'];
  }
  for (const key of ['job', 'to', 'owner', 'excludeOwner', 'id'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!LABEL.test(value)) return invalid(`${key} takes a printable routing label of 1-128 characters.`);
    if (key === 'job') filters.jobId = value;
    else if (key === 'id') filters.id = value;
    else if (key === 'to') filters.toMatch = busWorkFeedPendingToMatcher(value, { root: options.root });
    else if (key === 'owner') filters.ownerMatch = busWorkFeedOwnerMatcher(value, { root: options.root });
    else filters.excludeOwnerMatch = busWorkFeedOwnerMatcher(value, { root: options.root });
  }
  if (input.with !== undefined) {
    if (!LABEL.test(input.with)) return invalid('with takes a printable routing label of 1-128 characters.');
    // `with`+`to` is the exchange read: with no addressed agent there is no
    // exchange for the peer to pair with — the same rule every bus `--with`
    // surface enforces before any store read.
    if (input.to === undefined) return invalid('with takes a printable routing label and requires to.');
    filters.withMatch = busWorkFeedExchangeMatcher(input.to, input.with, { root: options.root });
  }
  if (input.holder !== undefined) {
    // The holder-side counterpart of `owner`/`excludeOwner`: a printable
    // routing label resolved through the same identity registry, matched
    // against each live hold's recorded owner label — never the job's
    // announcer. It reads the claims join, so it implies it exactly like
    // `open`/`claimable` below.
    if (!LABEL.test(input.holder)) return invalid('holder takes a printable routing label of 1-128 characters.');
    filters.holderMatch = busWorkFeedHolderMatcher(input.holder, { root: options.root });
  }
  if (input.key !== undefined) {
    // The same claim-key grammar `claim list --key`, `work statuses --key`,
    // `work claim-next --key` and claim acquire validate — wider than the
    // printable-label bound above, since a `path:` glob may run to 256
    // chars and carry spaces, so the value parses through parseClaimKey
    // itself and a malformed key is a usage error, never a silently
    // widened match.
    if (parseClaimKey(input.key) === undefined) {
      return invalid('key takes a v2 claim key (repo:, path:, queue: or pr:).');
    }
    filters.claimKey = input.key;
  }
  if (input.repo !== undefined) {
    const repo = busWorkFeedRepoKey(input.repo);
    if (repo === undefined) return invalid('repo takes an owner/name repo slug.');
    filters.repo = repo;
  }
  if (input.provider !== undefined) {
    if (!providerSchema.safeParse(input.provider).success) {
      return invalid(`provider takes one of ${PROVIDERS.join(', ')}.`);
    }
    filters.provider = input.provider as WorkJob['provider'];
  }
  if (input.priority !== undefined) {
    // The same P0..P3 band enum every other bus read's --priority validates —
    // a value outside it is a usage error, never a silent empty view.
    if (!(BUS_PRIORITIES as readonly string[]).includes(input.priority)) {
      return invalid(`priority takes one of ${BUS_PRIORITIES.join(', ')}.`);
    }
    filters.priority = input.priority as BusPriority;
  }
  if (input.tier !== undefined) {
    if (!(WORK_TIERS as readonly string[]).includes(input.tier)) {
      return invalid(`tier takes one of ${WORK_TIERS.join(', ')}.`);
    }
    filters.tier = input.tier as WorkDispatch['tier'];
  }
  if (input.since !== undefined) {
    const since = parseSince(input.since, options.now ?? Date.now());
    if (since === null) return invalid('since takes 15m, 2h, 1d, epoch ms or an ISO time.');
    filters.since = since;
  }
  if (input.before !== undefined) {
    const before = parseSince(input.before, options.now ?? Date.now());
    if (before === null) return invalid('before takes 15m, 2h, 1d, epoch ms or an ISO time.');
    filters.before = before;
  }
  if (input.contains !== undefined) {
    if (input.contains.trim() === '' || input.contains.length > BUS_WORK_FEED_CONTAINS_MAX) {
      return invalid(`contains takes a non-empty search text of at most ${BUS_WORK_FEED_CONTAINS_MAX} characters.`);
    }
    filters.contains = input.contains;
  }
  if (input.channel !== undefined) {
    // The same strict channel-name grammar `agents bus channel create`,
    // `agents bus inbox --channel`, `channel read` and `phm messages
    // --channel` enforce — a value that cannot name a room is a usage error,
    // never a guessed match.
    if (!agentChannelNameSchema.safeParse(input.channel).success) {
      return invalid('channel takes a bus channel name (a-z, 0-9, _ -; 1-32 chars).');
    }
    filters.channel = input.channel;
  }
  if (input.topic !== undefined) {
    // The same strict channel-name grammar `--channel` and `work next
    // --topic` enforce — the topic component of a group:<room>:<topic>
    // address, never a registry-dependent guess.
    if (!agentChannelNameSchema.safeParse(input.topic).success) {
      return invalid('topic takes a bus channel topic (a-z, 0-9, _ -; 1-32 chars).');
    }
    filters.topic = input.topic;
  }
  if (input.result !== undefined) {
    // The same outcome enum the work.result body schema enforces — a value
    // outside it is a usage error, never a silent empty view.
    if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(input.result)) {
      return invalid(`result takes one of ${WORK_RESULT_OUTCOMES.join(', ')}.`);
    }
    filters.result = input.result as WorkResultOutcome;
  }
  if (open === true) filters.open = true;
  if (claimable === true) filters.claimable = true;
  if (diverged === true) filters.diverged = true;
  let limit: number | undefined;
  if (input.limit !== undefined) {
    if (!/^[0-9]+$/.test(input.limit)) return invalid(`limit takes an integer from 1 to ${BUS_WORK_FEED_LIMIT_MAX}.`);
    const parsedLimit = Number(input.limit);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > BUS_WORK_FEED_LIMIT_MAX) {
      return invalid(`limit takes an integer from 1 to ${BUS_WORK_FEED_LIMIT_MAX}.`);
    }
    limit = parsedLimit;
  }
  return { ok: true, claims: claims === true || open === true || claimable === true || filters.holderMatch !== undefined,
    filters, ...(limit === undefined ? {} : { limit }) };
}
