/** Read the bounded local work feed. Labels grant no execution authority. */
import { scanBusInbox, type BusInboxReceipt } from '../fleet/bus-inbox.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import type { BusPriority } from '../fleet/bus-envelope.js';
import { coordinationRowBlocks, listCoordination, type CoordinationOrigin, type CoordinationView } from './claim-store.js';
import { projectBusWorkFeed, type WorkFeedOwnerKeyFor, type WorkFeedProviderFor, type WorkFeedRefusalReceipt,
  type WorkFeedResult, type WorkFeedResultCitation } from './bus-work-feed.js';
import { agentPendingAddressMatcher, agentRefAddressMatcher, readAgentRegistry, resolveAgent, type AgentIdentity } from './bus-identity.js';
import { scrubSecrets } from '../util/scrub.js';
import { claimKeysOverlap, parseClaimKey, repoSlugSchema, workResultBodySchema } from './bus-v2-schema.js';
import type { Participant, WorkDispatch, WorkJob, WorkResultOutcome } from './bus-v2-schema.js';

/** One live coordination lease blocking a job's declared claim key. */
export interface BusWorkFeedHold {
  jobId: string;
  claimKey: string;
  owner: string;
  leaseUntil: number;
  origin: CoordinationOrigin | 'queue';
  sourceId: string;
}

export interface BusWorkFeedClaims {
  /** missing: verified empty table; unavailable: holds are unknown, not free. */
  source: 'missing' | 'available' | 'unavailable';
  holds: BusWorkFeedHold[];
  /** True when the hold list hit its bound; later holds are not shown. */
  truncated: boolean;
}

export interface BusWorkFeedReadOptions {
  root?: string;
  now?: () => number;
  claims?: boolean;
  /** Explicit participant metadata; consulted before the provider fallback. */
  participants?: readonly Participant[];
  /** Provider fallback for sender labels; defaults to the identity registry's newest runtime. */
  providerFor?: WorkFeedProviderFor;
  /** Owner-key fallback for sender labels; defaults to the identity registry's stable id. */
  ownerKeyFor?: WorkFeedOwnerKeyFor;
}

/** A feed job plus the wire ids of the retained envelopes its state cites. */
export interface BusWorkFeedJob extends WorkJob {
  /** Wire id of the `work.post` receipt that announced the job — `agents bus show <postId>` reads it. */
  postId: string;
  /** Wire id of the newest accepted `work.status` receipt; null while no status has moved the job. */
  statusId: string | null;
  /** Newest `work.result` receipt citing the job — the outcome a worker/peer
   * reported (receipt id, reporter label, outcome, optional reason, receipt
   * time). Evidence only: it never moved the job's status. */
  result?: WorkFeedResultCitation;
  /** Present only on open-status jobs (`BUS_FEED_OPEN_STATUSES`) when the read joined claims: declared claim keys with no shown live hold — null unless hold coverage is complete. */
  freeKeys?: string[] | null;
  /** Present only on open-status jobs when the read joined claims: declared claim keys with at least one shown live hold — null when the hold set itself is unknown. */
  heldKeys?: string[] | null;
  /** Present only on open-status jobs when the read joined claims: true — a declared key is provably free; false — every declared key is provably held; null — coverage cannot prove either way. */
  claimable?: boolean | null;
}

/** How completely the coordination holds behind a feed read are known. */
export type BusWorkFeedHoldCoverage = 'complete' | 'truncated' | 'unknown';

/** The per-key hold coverage one job's declared claim keys carry — the same tri-state `work mine` reports. */
export interface BusWorkFeedJobHold {
  /** Declared keys with no shown live hold — null unless hold coverage is complete. */
  freeKeys: string[] | null;
  /** Declared keys with at least one shown live hold — null when the hold set itself is unknown. */
  heldKeys: string[] | null;
  /** true: a declared key is provably free; false: every declared key is provably held; null: coverage incomplete. */
  claimable: boolean | null;
}

/**
 * The hold-coverage rule every "is this job claimable" surface shares:
 * `complete` means every live hold is shown, so an unheld declared key is
 * provably free; `truncated` means shown holds are real but later ones are
 * not, so a key with no shown hold might still be held; `unknown` means the
 * hold set could not be read at all. `claimable` is true only on a provably
 * free key, false only when every declared key is provably held.
 */
export function busWorkFeedJobHold(
  job: Pick<BusWorkFeedJob, 'claimKeys'>, held: ReadonlySet<string> | undefined, coverage: BusWorkFeedHoldCoverage,
): BusWorkFeedJobHold {
  const heldKeys = coverage === 'unknown' ? null : job.claimKeys.filter(key => held?.has(key));
  const freeKeys = coverage === 'complete' ? job.claimKeys.filter(key => !held?.has(key)) : null;
  const claimable = coverage === 'unknown' ? null
    : coverage === 'complete' ? job.claimKeys.some(key => !held?.has(key))
    : heldKeys !== null && heldKeys.length === job.claimKeys.length ? false : null;
  return { freeKeys, heldKeys, claimable };
}

/** Feed statuses that end a job's open life — `done`, `failed` or
 * `terminated`. A job already in one has reconciled whatever its newest
 * `work.result` reported, so no divergence can be pending. */
const BUS_FEED_TERMINAL_STATUSES: ReadonlySet<WorkJob['status']> = new Set(['done', 'failed', 'terminated']);

/** `work.result` outcomes reporting the dispatch ended. `reserved`/`admitted`
 * are in-flight evidence — the peer pipeline still owns the outcome — and
 * never diverge from an open status. */
const BUS_FEED_RESULT_TERMINAL: ReadonlySet<WorkResultOutcome> = new Set(['complete', 'failed']);

/**
 * The newest retained `work.result` citation when it reports a terminal
 * dispatch outcome (`complete`/`failed`) NEWER than the job's last status
 * move — the divergence `work feed --result` exists to surface: reported
 * evidence the announcer never turned into a status, so the job still reads
 * open while its dispatch already answered and only the announcer can post
 * the `work.status` that reconciles it. A result at or before `updatedAt`
 * is already reflected in — or older than — the status the owner last
 * chose, and a job already terminal has reconciled, so neither flags.
 * `receivedAt` is receipt-clock evidence, not cursor order, and the verdict
 * moves no status and grants no authority: it names the receipt a reader
 * should check before treating the open job as fresh claimable work.
 */
export function busWorkJobDivergedResult(job: BusWorkFeedJob): WorkFeedResultCitation | undefined {
  return busWorkDivergedResult(job.result, job.status, job.updatedAt) ? job.result : undefined;
}

/**
 * The same divergence verdict `busWorkJobDivergedResult` reports, factored
 * over the three fields it reads so a surface holding a reported result
 * citation and a recorded status — the durable work-status registry rows
 * `agents bus work statuses` lists after the feed's retained receipts roll
 * off — can ask it without a feed job. `status` is the recorded status
 * string; the terminal set membership is the same `BUS_FEED_TERMINAL_STATUSES`
 * check, so a status outside the `WORK_STATUSES` union simply never matches
 * it. The verdict names evidence only: it moves no status and grants no
 * authority.
 */
export function busWorkDivergedResult(
  result: WorkFeedResultCitation | undefined, status: string, updatedAt: number,
): boolean {
  return result !== undefined && BUS_FEED_RESULT_TERMINAL.has(result.outcome) &&
    !BUS_FEED_TERMINAL_STATUSES.has(status as WorkJob['status']) && result.receivedAt > updatedAt;
}

/**
 * The newest retained `work.result` citation per job id, indexed from a
 * cursor-ordered `scanBusInbox` read — the same citation
 * `projectBusWorkFeed` records on a feed job's `result` field, rebuilt
 * here so a surface holding durable per-job records the feed no longer
 * projects — the coordination `statuses` registry rows
 * `agents bus work statuses` and `work mine`'s statuses section list —
 * can ask the outcome and divergence questions of jobs whose own
 * post/status receipts already rolled off. Unlike the feed projection,
 * which ignores a result citing no announced job, this index records
 * every schema-valid `work.result` body: an orphan result is exactly the
 * evidence a feed-forgotten registry row needs. Only schema-valid
 * `work.result` bodies index; anything else — a malformed body, another
 * kind — is ignored exactly like the feed's projection ignores it. Rows
 * arrive cursor-ordered and the newest cursor wins, matching the feed's
 * own cursor-not-clock rule; the guard keeps the largest cursor seen so
 * an out-of-order row can never displace a newer citation.
 */
export function busWorkResultCitationIndex(rows: readonly BusInboxReceipt[]): Map<string, WorkFeedResultCitation> {
  const citations = new Map<string, { cursor: number; citation: WorkFeedResultCitation }>();
  for (const row of rows) {
    const body: unknown = row.envelope.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body) ||
        (body as { kind?: unknown }).kind !== 'work.result') continue;
    const parsed = workResultBodySchema.safeParse(body);
    if (!parsed.success) continue;
    const outcome: WorkResultOutcome = parsed.data.outcome;
    const previous = citations.get(parsed.data.jobId);
    if (previous !== undefined && previous.cursor >= row.cursor) continue;
    citations.set(parsed.data.jobId, { cursor: row.cursor, citation: {
      id: row.envelope.id, from: row.envelope.from, outcome,
      ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
      receivedAt: row.receivedAt } });
  }
  return new Map([...citations].map(([jobId, entry]) => [jobId, entry.citation]));
}

/**
 * The live-claim overlap index one coordination read backs: claim keys bucket
 * by the scope a row can conflict with — team claims by their recorded repo
 * target, `queue:` claims by their exact key, every other parsed key by its
 * repo — so each distinct claim key scans only rows that could overlap it
 * instead of the whole table. `coordinationRowBlocks` stays the per-candidate
 * oracle: a row lands in a bucket only when it shares the claim key's repo or,
 * for a queue key, its exact key — conditions overlap provably requires — so
 * every skipped row could never have blocked and the emitted verdicts are
 * identical to the naive row walk. Dead rows are filtered by the caller
 * before indexing because overlapRows already answers false for them. The
 * per-key verdicts memoize in first-use order, so a caller that stops early
 * never pays for keys it never reached.
 */
export function busWorkFeedClaimOverlapIndex(live: readonly CoordinationView[]):
  (claimKey: string) => readonly CoordinationView[] {
  const byRepo = new Map<string, CoordinationView[]>();
  const byQueueKey = new Map<string, CoordinationView[]>();
  for (const row of live) {
    if (row.origin === 'team') {
      const repo = row.repo?.toLowerCase();
      if (repo !== undefined && repo !== '') {
        const bucket = byRepo.get(repo) ?? [];
        bucket.push(row);
        byRepo.set(repo, bucket);
      }
      continue;
    }
    const parsed = parseClaimKey(row.key);
    if (parsed === undefined) continue;
    if (parsed.kind === 'queue') {
      const bucket = byQueueKey.get(row.key) ?? [];
      bucket.push(row);
      byQueueKey.set(row.key, bucket);
    } else {
      const bucket = byRepo.get(parsed.repo) ?? [];
      bucket.push(row);
      byRepo.set(parsed.repo, bucket);
    }
  }
  const blockers = new Map<string, CoordinationView[]>();
  return (claimKey: string): readonly CoordinationView[] => {
    const cached = blockers.get(claimKey);
    if (cached !== undefined) return cached;
    const parsed = parseClaimKey(claimKey);
    const candidates = parsed === undefined ? live
      : parsed.kind === 'queue' ? byQueueKey.get(claimKey) ?? []
      : byRepo.get(parsed.repo) ?? [];
    const rows = candidates.filter(row => coordinationRowBlocks(row, claimKey));
    blockers.set(claimKey, rows);
    return rows;
  };
}

/**
 * The hold evidence behind one claims join, shared by the feed annotation
 * and the `work mine` digest: the coverage state, the shown held keys grouped
 * by job id (`heldByJob`) and the shown hold rows themselves grouped the same
 * way (`holdsByJob`) so a per-job read can name who holds each blocked key.
 * `unknown` means the coordination table could not be read; `truncated` means
 * shown holds are real but later ones are unseen — both maps are then
 * lower bounds, never the full hold set.
 */
export function busWorkFeedHoldIndex(claims: BusWorkFeedClaims | undefined): {
  coverage: BusWorkFeedHoldCoverage;
  heldByJob: ReadonlyMap<string, ReadonlySet<string>>;
  holdsByJob: ReadonlyMap<string, readonly BusWorkFeedHold[]>;
} {
  const coverage: BusWorkFeedHoldCoverage =
    claims === undefined || claims.source === 'unavailable' ? 'unknown'
    : claims.truncated ? 'truncated' : 'complete';
  const heldByJob = new Map<string, Set<string>>();
  const holdsByJob = new Map<string, BusWorkFeedHold[]>();
  for (const hold of claims?.holds ?? []) {
    const set = heldByJob.get(hold.jobId) ?? new Set<string>();
    set.add(hold.claimKey);
    heldByJob.set(hold.jobId, set);
    const rows = holdsByJob.get(hold.jobId) ?? [];
    rows.push(hold);
    holdsByJob.set(hold.jobId, rows);
  }
  return { coverage, heldByJob, holdsByJob };
}

/**
 * The ids of the feed jobs one held claim key provably overlaps — the same
 * `claimKeysOverlap` verdict `claim list --jobs`/`--job` joins full
 * coordination rows through (`coordinationRowBlocks` reduces to exactly this
 * rule for every non-team origin), decided on claim-key text alone. A ref
 * that parses to no claim kind — a `team:` or `board:` row whose scope lives
 * in target fields a handoff record does not carry — cites nothing rather
 * than a guessed job, and an empty job list cites nothing.
 */
export function busWorkFeedJobIdsBlockedByKey(
  jobs: readonly Pick<BusWorkFeedJob, 'id' | 'claimKeys'>[], claimKey: string,
): string[] {
  return jobs.filter(job => job.claimKeys.some(key => claimKeysOverlap(claimKey, key))).map(job => job.id);
}

/**
 * The ids of the feed jobs scoped to one repo — the normalized lowercase
 * `owner/name` key `busWorkFeedRepoKey` returns, compared exactly the way
 * the feed's own `--repo` filter and `busClaimRepoMatch` compare
 * (`job.repo.toLowerCase() === repo`). A `work mine` section joins this
 * set to prove a session-handoff checkpoint's or peer journal record's
 * repo-scoped job names this repo without re-reading the feed.
 */
export function busWorkFeedJobIdsInRepo(
  jobs: readonly Pick<BusWorkFeedJob, 'id' | 'repo'>[], repo: string,
): Set<string> {
  return new Set(jobs.filter(job => job.repo.toLowerCase() === repo).map(job => job.id));
}

export type BusWorkFeedReadResult =
  | { status: 'ok'; jobs: BusWorkFeedJob[]; receipts: number;
      /** Damaged retained rows the tolerant scan skipped — the verified count, 0 on a clean or verified-missing store, so a partial feed never passes as complete. */
      skipped: number; asOf: string; claims?: BusWorkFeedClaims }
  | { status: 'refused'; reason: Extract<WorkFeedResult, { status: 'refused' }>['reason']; receipts: number;
      /** The same damaged-row coverage the ok variant reports — the scan ran before the projection refused. */
      skipped: number; asOf: string;
      /** The retained receipt the projection blamed, when it named one. */
      receipt?: WorkFeedRefusalReceipt }
  | { status: 'unavailable' | 'retryable' | 'invalid'; asOf: string };

/** The bound one claims join's hold list reports before `truncated` marks the cut — shared by every read that joins live coordination holds (`work feed --claims`, `work statuses --claims`). */
export const BUS_WORK_HOLDS_MAX = 1024;

/** Feed statuses that still mean "open for a worker": queued or rescheduled. Progress reports and terminal states are not claimable. */
export const BUS_FEED_OPEN_STATUSES: ReadonlySet<WorkJob['status']> = new Set(['queued', 'rescheduled']);

/** Longest `--contains` needle the work-feed view accepts; the job text it matches is already bounded far shorter. */
export const BUS_WORK_FEED_CONTAINS_MAX = 512;

/** Largest `limit` page the feed surfaces accept — the same item bound `fleet_comms_inbox` applies. */
export const BUS_WORK_FEED_LIMIT_MAX = 200;

/**
 * The ok feed view after a `limit` page: `matched` counts every job the
 * filters kept before the slice and `omitted` the jobs beyond the shown
 * page — the same honest-truncation pair the other bounded fleet reads
 * report. `jobs` stays newest-first (the view already sorts), and claims
 * holds regroup under the shown jobs only, so a hold never names a hidden
 * job. Non-ok results pass through untouched: a refused or unavailable feed
 * fabricates no page and no counts. `limit` must be an integer in
 * 1..BUS_WORK_FEED_LIMIT_MAX; every caller validates before slicing.
 */
export type BusWorkFeedPaged = Extract<BusWorkFeedReadResult, { status: 'ok' }> & {
  /** Jobs the filters kept before the page slice. */
  matched: number;
  /** Matched jobs beyond the shown page. */
  omitted: number;
};

export function sliceBusWorkFeedView(result: BusWorkFeedReadResult, limit: number): BusWorkFeedReadResult | BusWorkFeedPaged {
  if (result.status !== 'ok') return result;
  const matched = result.jobs.length;
  const jobs = result.jobs.slice(0, limit);
  const shown = new Set(jobs.map(job => job.id));
  const view: BusWorkFeedPaged = { ...result, jobs, matched, omitted: matched - jobs.length };
  if (result.claims !== undefined) {
    view.claims = { ...result.claims, holds: result.claims.holds.filter(hold => shown.has(hold.jobId)) };
  }
  return view;
}

/** Provider of the identity's most recently seen runtime; undefined when it has none. */
export function runtimeProvider(identity: AgentIdentity): Participant['provider'] | undefined {
  let provider: Participant['provider'] | undefined;
  let seen = -1;
  for (const runtime of identity.runtimes) {
    if (runtime.lastSeenAt > seen) { seen = runtime.lastSeenAt; provider = runtime.provider; }
  }
  return provider;
}

interface RegistryHints {
  providerFor: WorkFeedProviderFor;
  ownerKeyFor: WorkFeedOwnerKeyFor;
}

/**
 * Sender-label hints from the identity registry beside the bus store: a label
 * that resolves to a registered identity takes that identity's newest runtime
 * provider and its stable id as the owner key, so one agent's handle, address
 * and aliases count as the same job owner. An absent or unreadable registry
 * hints nothing, so provider stays unknown and owner matching stays strict —
 * the projection still refuses rather than guessing.
 */
function registryHints(root: string | undefined): RegistryHints | undefined {
  const read = readAgentRegistry({ root });
  if (read.status !== 'ok') return undefined;
  const registry = read.registry;
  const providers = new Map<string, Participant['provider'] | undefined>();
  const owners = new Map<string, string | undefined>();
  return {
    providerFor: (from) => {
      if (!providers.has(from)) {
        const identity = resolveAgent(registry, from);
        providers.set(from, identity ? runtimeProvider(identity) : undefined);
      }
      return providers.get(from);
    },
    ownerKeyFor: (from) => {
      if (!owners.has(from)) {
        const identity = resolveAgent(registry, from);
        owners.set(from, identity?.id);
      }
      return owners.get(from);
    },
  };
}

/** No writes, network, claims or dispatch. Freeze the clock across the scan. */
export function readBusWorkFeed(options: BusWorkFeedReadOptions = {}): BusWorkFeedReadResult {
  const now = (options.now ?? Date.now)();
  const asOf = new Date(now).toISOString();
  // One tolerant snapshot scan replaces the strict page walk: it keeps every
  // live retained receipt in cursor order with the stored TTL unrewritten —
  // the original envelope the projection always preferred — skips and counts
  // damaged rows instead of letting one bad row hide every announced job the
  // way the paged read did, and applies the same TTL liveness rule. A damaged
  // file header, unsafe path or invalid clock still answers unavailable; a
  // verified-missing store scans to the same empty feed the page walk gave.
  const scan = scanBusInbox({ root: options.root, now: () => now });
  if (scan.source === 'unavailable') return { status: 'unavailable', asOf };
  const receipts = scan.rows;
  const hints = registryHints(options.root);
  const result = projectBusWorkFeed(receipts, options.participants ?? [],
    options.providerFor ?? hints?.providerFor, options.ownerKeyFor ?? hints?.ownerKeyFor);
  if (result.status !== 'ok') return { ...result, receipts: receipts.length, skipped: scan.skipped, asOf };
  const ok: BusWorkFeedReadResult = { status: 'ok', skipped: scan.skipped,
    jobs: result.feed.jobs.map(job => {
      // The projection records a citation for every job it emits.
      const citation = result.citations.get(job.id)!;
      return { ...job, postId: citation.post, statusId: citation.status,
        ...(citation.result === undefined ? {} : { result: citation.result }) };
    }),
    receipts: receipts.length, asOf };
  if (!options.claims) return ok;
  const listed = listCoordination(options.root, now);
  const holds: BusWorkFeedHold[] = [];
  let truncated = false;
  if (listed.source === 'available') {
    // This join runs on every claims-joined feed read — `work feed --claims`,
    // the `work mine` digest, `claim-next`'s candidate scan and the MCP feed
    // tool — where the naive job × key × row walk costs up to ~16M overlap
    // checks on a full store, so the shared index buckets live rows once and
    // memoizes each distinct claim key's blocking rows. `coordinationRowBlocks`
    // stays the per-candidate oracle inside the index.
    const blockingRows = busWorkFeedClaimOverlapIndex(listed.claims.filter(row => row.live));
    outer: for (const job of result.feed.jobs) {
      for (const claimKey of job.claimKeys) {
        for (const row of blockingRows(claimKey)) {
          if (holds.length >= BUS_WORK_HOLDS_MAX) { truncated = true; break outer; }
          holds.push({ jobId: job.id, claimKey, owner: row.owner, leaseUntil: row.leaseUntil,
            origin: row.origin, sourceId: row.sourceId });
        }
      }
    }
  }
  const claims: BusWorkFeedClaims = { source: listed.source, holds, truncated };
  // Open jobs carry the same per-key hold coverage `work mine` reports, so a
  // feed read answers "which of these can I claim" without a second join;
  // non-open jobs keep only the raw holds — claimable has no meaning there.
  const { coverage, heldByJob } = busWorkFeedHoldIndex(claims);
  return { ...ok, jobs: ok.jobs.map(job => BUS_FEED_OPEN_STATUSES.has(job.status)
      ? { ...job, ...busWorkFeedJobHold(job, heldByJob.get(job.id), coverage) } : job),
    claims };
}

/**
 * Match a routing label against a ref under every label of one agent identity —
 * the same contract `bus next`, `bus-follow`, handoff receive and claim
 * `--owner` use: the literal label always matches, and any label resolving to
 * the ref's identity key matches too. A ref that resolves to no identity, and
 * an unreadable registry, keep exact-label matching, so unknown identity state
 * never widens the filter.
 */
function feedLabelMatcher(ref: string, options: { root?: string }): (label: string) => boolean {
  const read = readAgentRegistry({ root: options.root });
  return agentRefAddressMatcher(ref, read.status === 'ok' ? read.registry : undefined);
}

/** Announcer matcher for a job's `owner` label — the same identity contract the addressed surfaces share. */
export function busWorkFeedOwnerMatcher(owner: string, options: { root?: string } = {}): (label: string) => boolean {
  return feedLabelMatcher(owner, options);
}

/**
 * Claim-holder matcher for the feed `--holder`/`holder` filter — the same
 * identity-label contract `busWorkFeedOwnerMatcher` applies to announcers,
 * decided over each live hold's recorded `owner` label instead of the job's:
 * a handle, `agent:<handle>`, stable id or alias matches every label of that
 * identity, and an unresolvable ref or unreadable registry keeps
 * exact-label matching, so unknown identity state never widens the filter.
 */
export function busWorkFeedHolderMatcher(holder: string, options: { root?: string } = {}): (owner: string) => boolean {
  return feedLabelMatcher(holder, options);
}

/**
 * The feed `--to` filter's addressed-to-agent matcher under the pending-work
 * rule every other addressed surface shares — `bus next`, the `work mine`
 * digest's jobs/next/handoffs/wakes/inbox sections and `agents bus inbox`:
 * the literal label, every label of the identity it resolves to, and
 * `group:<channel>:<topic>` addresses of registry channels that identity
 * belongs to, minus channel posts the identity sent itself (`owner` is the
 * announcement's sender label). A `to` ref that resolves to no identity, or
 * an unreadable registry, keeps exact-label matching, so unknown identity
 * state never widens the filter. The returned predicate takes a job's `to`
 * address and its `owner` (the announcement sender) label.
 */
export function busWorkFeedPendingToMatcher(to: string, options: { root?: string } = {}): (address: string, owner: string) => boolean {
  const read = readAgentRegistry({ root: options.root });
  return agentPendingAddressMatcher(to, read.status === 'ok' ? read.registry : undefined);
}

/**
 * The pairwise exchange matcher the feed `--with` filter shares with every
 * bus read's `--with`: the announcement's `to` address and `owner` label
 * (the work.post sender) must pair one agent identity's labels with the
 * peer's, in either direction — the same symmetric rule `work mine --with`
 * applies to these same feed jobs and the reply-thread and dead-letters
 * reads apply to envelopes. Both refs resolve through the one registry
 * read under the same `agentRefAddressMatcher` identity-label contract the
 * other matchers keep, so an unresolvable ref or unreadable registry keeps
 * exact-label matching and never widens, and a job announced into a
 * `group:` room (a `to` that is no agent label) or by a third party never
 * pairs. The returned predicate takes a job's `to` address and its `owner`
 * (the announcement sender) label.
 */
export function busWorkFeedExchangeMatcher(agent: string, peer: string, options: { root?: string } = {}): (to: string, owner: string) => boolean {
  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const agentAddress = agentRefAddressMatcher(agent, registry);
  const peerMatch = agentRefAddressMatcher(peer, registry);
  return (to, owner) => (agentAddress(to) && peerMatch(owner)) || (peerMatch(to) && agentAddress(owner));
}

/**
 * Normalize a `--repo` feed filter to the lowercase `owner/name` key claim
 * keys compare under — the same repo-slug shape `work.post`/`workJob` enforce;
 * undefined when the value is not a repo slug, so a bad filter is a usage
 * error rather than a silent empty view.
 */
export function busWorkFeedRepoKey(repo: string): string | undefined {
  return repoSlugSchema.safeParse(repo).success ? repo.toLowerCase() : undefined;
}

/** Client-side feed filters shared by the feed CLIs; every field narrows, none fabricates. */
export interface BusWorkFeedViewFilters {
  /** Keep only jobs in this feed status. */
  status?: WorkJob['status'];
  /** Keep only the job with this exact id. */
  jobId?: string;
  /** Keep only jobs announced for this repo — the lowercase owner/name key `busWorkFeedRepoKey` returns. */
  repo?: string;
  /** Keep only jobs announced for this provider. */
  provider?: Participant['provider'];
  /**
   * Keep only jobs whose work.post announcement envelope carried this exact
   * P0..P3 band — the same `envelope.priority` equality every other bus
   * read's `--priority` filter applies, now answered on the feed's own job
   * field. A job record carrying no priority (one a surface synthesized
   * without the retained announcement) never matches a positive filter —
   * unknown stays out, never counted as any band.
   */
  priority?: BusPriority;
  /** Keep only jobs whose announcement declared this dispatch tier; a job with no dispatch spec declares none and never matches. */
  tier?: WorkDispatch['tier'];
  /** Keep only open jobs whose declared claim keys provably include a free key; needs the claims join to mean anything. */
  claimable?: true;
  /** Open-status candidates with declared keys; incomplete hold coverage keeps candidates visible. */
  open?: true;
  /**
   * Keep only jobs whose last activity is at or after this epoch-ms cutoff —
   * `job.updatedAt`, the receipt time of the newest accepted `work.status`,
   * or the `work.post` receipt time while no status has moved the job. The
   * same inclusive `>=` rule every `--since` bus read applies.
   */
  since?: number;
  /**
   * Keep only jobs whose last activity is strictly before this epoch-ms
   * cutoff — the same `job.updatedAt` field `since` bounds inclusively
   * below, so `since`/`before` read one closed [since, before) window and
   * adjacent windows never double-count a boundary job. It is also the
   * paging bound: the view sorts newest-first under a `--limit` cap, so
   * `--before` at the oldest shown job's `updatedAt` reaches the jobs an
   * unbounded newest page can never show once more than the cap match.
   */
  before?: number;
  /** Announcement-address predicate from `busWorkFeedPendingToMatcher`; called with the job's `to` address and `owner` (announcement sender) label. */
  toMatch?: (to: string, owner: string) => boolean;
  /**
   * The pairwise exchange predicate `busWorkFeedExchangeMatcher` builds for
   * `--with` + `--to`: a job lists only when its announcement `to`/`owner`
   * endpoints pair the `--to` agent's labels with the peer's, in either
   * direction — the same symmetric rule `work mine --with` applies to these
   * same jobs. When present it replaces `toMatch` the way the reply-thread
   * and dead-letters reads swap their addressed-to predicate, so both legs
   * of the exchange list; a room-addressed or third-party announcement
   * never pairs.
   */
  withMatch?: (to: string, owner: string) => boolean;
  /** Announcer predicate over `job.owner` from `busWorkFeedOwnerMatcher`. */
  ownerMatch?: (owner: string) => boolean;
  /**
   * Announcer exclusion predicate over `job.owner` from
   * `busWorkFeedOwnerMatcher`, applied inverted — the `--exclude-owner`
   * counterpart of `ownerMatch`: a job whose announcing owner satisfies it
   * drops out, so "the feed minus one announcer's jobs" is one filtered read
   * under the same identity-label rule `--owner` applies. The pair composes
   * include-then-exclude like every other include/exclude filter pair: a job
   * announced by a ref both name matches nothing.
   */
  excludeOwnerMatch?: (owner: string) => boolean;
  /**
   * Claim-holder predicate over each live hold's recorded `owner` label —
   * the `busWorkFeedHolderMatcher` the feed `--holder`/`holder` filter builds,
   * the holder-side counterpart of `ownerMatch`: a job lists only when at
   * least one live hold on its declared claim keys names an owner label this
   * predicate accepts, so "which announced jobs is this agent or seat holding"
   * is one filtered read under the same identity-label rule `--owner` applies
   * to announcers. The match reads the claims join's bounded hold set — a
   * read without it, or one whose hold scan truncated, lists only the holds
   * it provably saw and never a fabricated holder; `claims.source`/
   * `claims.truncated` report the same coverage the `--claims` join already
   * carries, so a partial hold window never passes a subset off as the whole.
   */
  holderMatch?: (owner: string) => boolean;
  /**
   * Keep only jobs whose descriptive text carries the needle as a
   * case-insensitive substring — the announcement title, the newest status
   * detail, the declared dispatch scope/acceptance and the newest
   * `work.result` citation's reason code, each scrubbed, single-lined and
   * clipped at the same bounds `formatBusWorkFeedJob` renders, with
   * whitespace collapsed on both sides: the same `--contains` rule every
   * other bus read applies, so "which announced jobs mention X" and "which
   * jobs reported a result for reason X" are each one filtered read and a
   * secret-shaped value stays unfindable. Ids, claim keys, statuses, result
   * outcomes and routing labels are structured fields with their own
   * filters, never search text.
   */
  contains?: string;
  /**
   * Keep only jobs whose announcement `to` carries `group:<channel>:` — the
   * room's whole traffic under every topic, the same address prefix
   * `phm messages --channel`, `agents bus inbox --channel` and `channel read`
   * match. The value is the strict channel-name grammar; matching is a raw
   * prefix on the routing label, so it needs no registry and never widens on
   * unknown state.
   */
  channel?: string;
  /**
   * Keep only jobs whose announcement `to` is a well-formed
   * `group:<room>:<topic>` address carrying this exact topic component —
   * the same topic match `phm agents bus work next --topic` and
   * `phm comms bus next --topic` apply, decided by the shared
   * `groupAddressTopicOf` parse on the raw routing label: it needs no
   * registry, answers across every room (compose with `channel` for one
   * room AND one topic), and a `to` that is no well-formed group address —
   * an agent address, a bare label, a `group:<room>` without a topic —
   * never matches. The value takes the strict channel-name grammar the
   * query parsers enforce; a value nothing on the feed cites is an honest
   * empty match, never a widened one.
   */
  topic?: string;
  /**
   * Keep only jobs whose newest retained `work.result` citation carries this
   * outcome — the same `WORK_RESULT_OUTCOMES` codes the result body reports
   * (`reserved`, `admitted`, `complete`, `failed`). The citation is reported
   * evidence only: it never moved the job's status, so a `complete` result on
   * a still-`running` job is exactly the divergence this filter surfaces. A
   * job with no retained result never matches — unknown stays out of a
   * positive filter, never counted as any outcome.
   */
  result?: WorkResultOutcome;
  /**
   * Keep only jobs whose newest retained `work.result` citation diverges
   * from the job's last status move — the `busWorkJobDivergedResult`
   * verdict the unified inbox's reconciliation items and this filter share:
   * a terminal outcome (`complete`/`failed`) reported NEWER than the job's
   * `updatedAt` while the job still reads open, so the dispatch already
   * answered and only the announcer can post the `work.status` that
   * reconciles it. A result the last status already reflects or predates,
   * an in-flight `reserved`/`admitted` outcome and a job already terminal
   * never match — the same rule every surface applies, so "which announced
   * jobs are reported-done but unreconciled" is one filtered read instead
   * of cross-checking `--result` hits against status times by hand. Needs
   * no claims join: the verdict reads the job's own citations.
   */
  diverged?: true;
  /**
   * Keep only jobs whose retained envelope citations include this wire id —
   * the `work.post` announcement (`postId`), the newest `work.status`
   * receipt (`statusId`) or the newest `work.result` receipt (`result.id`)
   * the job's state cites, the same ids the job line prints as
   * `post=`/`status=`/`receipt=`. The match is the exact wire-id equality
   * `busWorkFeedJobCitesEnvelope` applies — never a substring or a body
   * citation — so "which feed job does envelope X belong to" is one
   * filtered read instead of paging the feed and eyeballing citations. A
   * job citing none of the three (no status or result yet) can still match
   * on its `postId`; an id nothing on the feed cites is an honest empty
   * match, never a fabricated job.
   */
  id?: string;
  /**
   * Keep only jobs declaring a claim key overlapping this v2 claim key
   * under `claimKeysOverlap` — the same overlap verdict `claim list --key`,
   * `work statuses --key`, `work claim-next --key` and `claim acquire`
   * apply: a `repo:` query matches `repo:`/`path:` declarations in that
   * repo, a `path:` query matches overlapping path globs in that repo plus
   * the covering whole-repo `repo:` claim, and `queue:`/`pr:` queries match
   * same-kind keys only — other kinds never cross. The match reads each
   * job's announced `claimKeys`, never live holds, so it needs no claims
   * join: "which announced jobs declare claim scope colliding with mine"
   * is one filtered read of the live feed — the feed-side answer
   * `work statuses --key` gives on the durable registry after the
   * receipts roll off. The value is a validated claim key — every query
   * parser rejects what `parseClaimKey` cannot parse before this filter
   * ever runs — and a well-formed key nothing overlaps is an honest empty
   * match, never a widened one; a job declaring no keys never matches.
   */
  claimKey?: string;
}

/**
 * True when the feed job's retained envelope citations include the wire
 * id — the `work.post` announcement, newest `work.status` receipt or newest
 * `work.result` receipt the job's state cites, the same ids the job lines
 * print as `post=`/`status=`/`receipt=`. The feed `--id` filter and the
 * `work mine` digest's jobs/announced sections share this one rule, so
 * "which job does envelope X belong to" answers identically on every
 * surface.
 */
export function busWorkFeedJobCitesEnvelope(job: BusWorkFeedJob, id: string): boolean {
  return job.postId === id || job.statusId === id || job.result?.id === id;
}

/**
 * Client-side `--status`/`--job`/`--repo`/`--provider`/`--priority`/`--tier`/`--claimable`/`--since`/`--before`/
 * `--to`/`--with`/`--owner`/`--exclude-owner`/`--holder`/`--contains`/`--channel`/`--topic`/`--result`/`--diverged`/`--id`/`--key` filters and newest-first ordering shared by
 * the feed CLIs;
 * the matchers are the `busWorkFeedPendingToMatcher`/`busWorkFeedOwnerMatcher`/
 * `busWorkFeedHolderMatcher`
 * predicates. `since` keeps jobs whose `updatedAt` — the newest status
 * receipt time, or the announcement's while no status has moved the job —
 * reaches the cutoff, so "which jobs moved lately" is one filtered read
 * instead of paging terminal jobs that have sat unchanged; `before` is the
 * exclusive upper bound on the same field, so the pair reads one
 * [since, before) window and older pages stay reachable past the
 * newest-first `--limit` cap.
 * With claims, holds regroup under the jobs still shown so a filtered view
 * never lists a hold for a hidden job. `--claimable` keeps only jobs whose
 * tri-state `claimable` is provably true — unknown coverage never counts as
 * claimable, and a read without the claims join has no field to match, so it
 * answers an honest empty view. `--open` keeps queued/rescheduled candidates
 * with declared keys; only complete holds can exclude a fully held job.
 * `--holder` keeps only jobs carrying a live hold whose recorded owner label
 * satisfies the holder predicate — the claims-join counterpart of
 * `--owner`/`--exclude-owner`, decided over the same bounded hold set.
 * Non-ok results pass through untouched;
 * nothing is fabricated for a refused or unavailable read.
 */
export function projectBusWorkFeedView(result: BusWorkFeedReadResult, filters: BusWorkFeedViewFilters = {}): BusWorkFeedReadResult {
  if (result.status !== 'ok') return result;
  const { coverage, heldByJob } = busWorkFeedHoldIndex(result.claims);
  // The needle normalizes once — lowercase, whitespace collapsed, trimmed —
  // so a phrase typed with stray spacing still finds its job; a blank
  // needle is the empty substring and narrows nothing.
  const containsNeedle = filters.contains === undefined ? undefined
    : filters.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  // A holder filter narrows to the jobs carrying at least one live hold whose
  // recorded owner label satisfies the predicate — decided once over the same
  // bounded claims join `--claims`/`--claimable` consume. A read without the
  // join (or one whose hold scan found nothing) yields the empty set, so the
  // filter answers an honest empty view rather than matching every job.
  const holderJobs = filters.holderMatch === undefined ? undefined
    : new Set((result.claims?.holds ?? [])
        .filter(hold => filters.holderMatch!(hold.owner)).map(hold => hold.jobId));
  const jobs = result.jobs
    .filter(job => (filters.status === undefined || job.status === filters.status)
      && (filters.jobId === undefined || job.id === filters.jobId)
      && (filters.repo === undefined || job.repo.toLowerCase() === filters.repo)
      && (filters.provider === undefined || job.provider === filters.provider)
      && (filters.priority === undefined || job.priority === filters.priority)
      && (filters.tier === undefined || job.dispatch?.tier === filters.tier)
      && (filters.claimable !== true || job.claimable === true)
      && (filters.open !== true || (BUS_FEED_OPEN_STATUSES.has(job.status) && job.claimKeys.length > 0
        && (coverage !== 'complete' || job.claimKeys.some(key => !heldByJob.get(job.id)?.has(key)))))
      && (filters.since === undefined || job.updatedAt >= filters.since)
      && (filters.before === undefined || job.updatedAt < filters.before)
      && (filters.withMatch !== undefined ? filters.withMatch(job.to, job.owner)
        : filters.toMatch === undefined || filters.toMatch(job.to, job.owner))
      && (filters.ownerMatch === undefined || filters.ownerMatch(job.owner))
      && (filters.excludeOwnerMatch === undefined || !filters.excludeOwnerMatch(job.owner))
      && (holderJobs === undefined || holderJobs.has(job.id))
      && (filters.channel === undefined || job.to.startsWith(`group:${filters.channel}:`))
      && (filters.topic === undefined || groupAddressTopicOf(job.to) === filters.topic)
      && (filters.result === undefined || job.result?.outcome === filters.result)
      && (filters.diverged !== true || busWorkJobDivergedResult(job) !== undefined)
      && (filters.id === undefined || busWorkFeedJobCitesEnvelope(job, filters.id))
      && (filters.claimKey === undefined || job.claimKeys.some(declared => claimKeysOverlap(filters.claimKey!, declared)))
      && (containsNeedle === undefined || busWorkFeedJobSearchText(job).includes(containsNeedle)))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const view: Extract<BusWorkFeedReadResult, { status: 'ok' }> = { ...result, jobs };
  if (result.claims !== undefined) {
    const byJob = new Map<string, BusWorkFeedHold[]>();
    for (const hold of result.claims.holds) {
      const list = byJob.get(hold.jobId) ?? [];
      list.push(hold);
      byJob.set(hold.jobId, list);
    }
    view.claims = { ...result.claims, holds: jobs.flatMap(job => byJob.get(job.id) ?? []) };
  }
  return view;
}

const FEED_TITLE_MAX = 160;
const FEED_DETAIL_MAX = 200;
const FEED_KEYS_MAX = 480;
const DISPATCH_SCOPE_MAX = 200;
const DISPATCH_ACCEPTANCE_MAX = 160;

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function feedField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The descriptive text a feed job's `--contains` filter searches: the
 * announcement title, the newest status detail, the declared dispatch
 * scope/acceptance and the newest `work.result` citation's reason code —
 * each through the same `feedField` scrub, single-line and display clip
 * the job line renders (the reason at the 64-char bound
 * `busWorkJobResultSuffix` applies), joined and normalized like every
 * other `--contains` haystack. A match is therefore always visible in the
 * row it selects — "which jobs reported a `tests-red` result" finds the
 * job whose line prints `reason=tests-red` — and a secret-shaped value is
 * scrubbed before the match even though the stored envelope keeps it.
 */
export function busWorkFeedJobSearchText(job: BusWorkFeedJob): string {
  return [
    feedField(job.title, FEED_TITLE_MAX),
    job.detail === undefined ? '' : feedField(job.detail, FEED_DETAIL_MAX),
    job.dispatch === undefined ? '' : feedField(job.dispatch.scope, DISPATCH_SCOPE_MAX),
    job.dispatch === undefined ? '' : feedField(job.dispatch.acceptance, DISPATCH_ACCEPTANCE_MAX),
    job.result?.reason === undefined ? '' : feedField(job.result.reason, 64),
  ].join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The `dispatch` spec a `work.post` declared, rendered for the job line as
 * ` tier=<t> scope="<clipped>" acceptance="<clipped>"` — the tier verbatim,
 * scope and acceptance scrubbed, single-lined and display-clipped like every
 * other feed field (JSON keeps the full values; `agents bus show <postId>`
 * reads the untruncated body). '' when the job carries no dispatch, so
 * callers append the result unconditionally.
 */
export function busWorkJobDispatch(dispatch: WorkDispatch | undefined): string {
  if (dispatch === undefined) return '';
  const scope = feedField(dispatch.scope, DISPATCH_SCOPE_MAX);
  const acceptance = feedField(dispatch.acceptance, DISPATCH_ACCEPTANCE_MAX);
  return ` tier=${dispatch.tier}` +
    `${scope === '' ? '' : ` scope="${scope}"`}` +
    `${acceptance === '' ? '' : ` acceptance="${acceptance}"`}`;
}

/**
 * ` result=<outcome> [reason=<r>] by=<from> at=<iso> receipt=<id>` — the
 * newest `work.result` evidence a feed job carries, display-clipped like
 * every other feed field; '' when no result is retained. Shared by the feed
 * job line and `work mine`'s jobs/announced lines so every surface renders
 * the report identically. An out-of-range receipt time stays `unknown`,
 * never an invalid timestamp.
 */
export function busWorkJobResultSuffix(job: Pick<BusWorkFeedJob, 'result'>): string {
  const result = job.result;
  if (result === undefined) return '';
  const reason = result.reason === undefined ? '' : ` reason=${feedField(result.reason, 64)}`;
  const from = feedField(result.from, 96);
  const at = Number.isSafeInteger(result.receivedAt) && Math.abs(result.receivedAt) <= 8_640_000_000_000_000
    ? new Date(result.receivedAt).toISOString() : 'unknown';
  return ` result=${result.outcome}${reason} by=${from === '' ? '-' : from} at=${at} receipt=${result.id}`;
}

/** One human line for a single feed job: the announcement's own title, the
 * newest status's detail when it carries one, the declared dispatch spec when
 * the post carried one, claim keys — display-clipped
 * (JSON keeps the full values) — the newest `work.result` report when one is
 * retained, and the wire ids of the retained envelopes the job cites. A job
 * whose newest retained result diverges from its last status move — the same
 * `busWorkJobDivergedResult` verdict `--diverged` filters on and `work mine`'s
 * jobs/announced lines mark — ends the line with a trailing ` diverged`, the
 * same marker convention those sections keep, so a feed row, a `bus show` job
 * line and a `bus thread` job line all name the reconciliation the announcer
 * still owes without a second filtered read. Shared by the feed list and
 * `agents bus show`'s job annotation so both render a job identically. */
export function formatBusWorkFeedJob(job: BusWorkFeedJob): string {
  const title = feedField(job.title, FEED_TITLE_MAX);
  const detail = job.detail === undefined ? '' : feedField(job.detail, FEED_DETAIL_MAX);
  const keys = job.claimKeys.length === 0 ? 'none' : feedField(job.claimKeys.join(','), FEED_KEYS_MAX);
  const claimable = job.claimable === undefined ? ''
    : ` claimable=${job.claimable === null ? 'unknown' : job.claimable ? 'yes' : 'no'}`;
  return `${job.id} ${job.status}${title === '' ? '' : ` "${title}"`}` +
    `${detail === '' ? '' : ` detail="${detail}"`}` +
    ` owner=${job.owner} to=${job.to} provider=${job.provider} repo=${job.repo}` +
    `${job.priority === undefined ? '' : ` priority=${job.priority}`}${busWorkJobDispatch(job.dispatch)} keys=${keys}${claimable} ` +
    `updated=${new Date(job.updatedAt).toISOString()} post=${job.postId}` +
    `${job.statusId === null ? '' : ` status=${job.statusId}`}${busWorkJobResultSuffix(job)}` +
    `${busWorkJobDivergedResult(job) === undefined ? '' : ' diverged'}`;
}

/** Human-readable feed lines shared by `fleet work-feed` and `agents bus work feed`. */
export function formatBusWorkFeed(result: BusWorkFeedReadResult | BusWorkFeedPaged): string[] {
  const lines: string[] = [];
  if (result.status === 'ok') {
    for (const job of result.jobs) {
      lines.push(formatBusWorkFeedJob(job));
    }
    if (result.claims) {
      for (const hold of result.claims.holds) {
        lines.push(`held ${hold.jobId} ${hold.claimKey} owner=${hold.owner} until=${new Date(hold.leaseUntil).toISOString()} origin=${hold.origin}`);
      }
    }
  }
  const feed = result.status === 'refused' ? `refused:${result.reason}` : result.status;
  const claimsNote = result.status === 'ok' && result.claims
    ? ` claims=${result.claims.source}${result.claims.truncated ? ':truncated' : ''}` : '';
  const receiptNote = result.status === 'refused' && result.receipt !== undefined ? ` receipt=${result.receipt.id}` : '';
  const pageNote = result.status === 'ok' && 'matched' in result ? ` matched=${result.matched} omitted=${result.omitted}` : '';
  // skipped qualifies the store coverage behind the feed: nonzero means the
  // tolerant scan dropped damaged retained rows, so the job list — and any
  // matched/omitted page built on it — covers only the rows it verified.
  const skippedNote = 'skipped' in result && result.skipped > 0 ? ` skipped=${result.skipped}` : '';
  lines.push(`jobs=${result.status === 'ok' ? result.jobs.length : 'unknown'} receipts=${'receipts' in result ? result.receipts : 'unknown'} feed=${feed}${receiptNote} as-of=${result.asOf}${claimsNote}${pageNote}${skippedNote}`);
  return lines;
}
