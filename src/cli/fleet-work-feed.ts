/** Read-only bus v2 work feed; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { busWorkFeedExchangeMatcher, busWorkFeedHolderMatcher, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey, BUS_WORK_FEED_CONTAINS_MAX, BUS_WORK_FEED_LIMIT_MAX, formatBusWorkFeed, projectBusWorkFeedView, readBusWorkFeed, sliceBusWorkFeedView } from '../core/agents/bus-work-feed-read.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusWorkFeed } from '../core/agents/bus-cli-adapters.js';
import { parseClaimKey, PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS, type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet work-feed [--root <absolute>] [--status <${WORK_STATUSES.join('|')}>] [--job <id>] [--repo <owner/name>] [--provider <${PROVIDERS.join('|')}>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--to <label>] [--with <peer>] [--owner <agent>] [--exclude-owner <agent>] [--holder <agent>] [--channel <name>] [--topic <topic>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--id <envelope-id>] [--key <claimKey>] [--claims] [--open] [--claimable] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_WORK_FEED_LIMIT_MAX}>] [--frame <cli>] [--json] [--help]
Read-only bus v2 work feed; --open keeps open-status candidates with claim keys, including unknown holds, and implies --claims; --claims joins live coordination holds and --claimable keeps only open jobs whose declared claim keys provably include a free one (it implies the claims join). --repo keeps jobs announced for that owner/name repo (case-insensitive, the claim-key rule), --provider keeps jobs announced for that provider, --priority keeps only jobs whose work.post announcement envelope carried that exact P0..P3 band — the same envelope.priority equality every other bus read's --priority applies —, --tier keeps only jobs whose announcement declared that dispatch tier — a job carrying no dispatch spec declares none and never matches — --to keeps jobs whose announcement was addressed to that agent — the literal routing label, every label of one agent identity, and group:<channel>:<topic> addresses of registry channels the identity belongs to, minus that identity's own channel posts — and --with keeps only the two-way exchange the --to agent and one peer name, either direction on the announcement's to/owner labels and requiring --to like every bus --with read — while --owner keeps jobs announced by that agent, each under every label of one agent identity, while --exclude-owner drops jobs announced by that agent under the same identity-label rule, inverted — the pair composes include-then-exclude like every other sender filter — while --holder keeps only jobs carrying a live claim hold whose recorded owner label resolves to that agent under the same identity-label rule, the holder-side counterpart of --owner decided over the claims join's bounded hold set and implying it like --claimable/--open; --channel keeps only jobs announced to group:<channel>:* — the room's traffic under every topic, the same address prefix agents bus inbox --channel and channel read match — and --topic keeps only jobs announced to a well-formed group:<room>:<topic> address carrying that exact topic component — the same groupAddressTopicOf match work next --topic and comms bus next --topic apply, across every room and composing with --channel into one room AND one topic —; --job keeps one job id; --since keeps only jobs whose last activity — the newest accepted status receipt time, or the announcement's while no status has moved the job — reaches the cutoff (15m, 2h, 1d, epoch ms or an ISO time), and --before keeps only jobs whose last activity is strictly before its own cutoff on the same field, so the pair reads one [since, before) window and older pages stay reachable past the newest-first --limit cap; --contains keeps only jobs whose title, newest status detail, declared dispatch scope/acceptance or newest work.result reason code carries the needle as a case-insensitive substring, matched over the same scrubbed display-clipped text the job line renders; --result keeps only jobs whose newest retained work.result citation carries that outcome — reported evidence that never moved the job's status, so a complete result on a still-running job is the divergence it surfaces, and a job with no result never matches; --diverged keeps only jobs whose newest retained work.result citation reports a terminal outcome (complete/failed) newer than the job's last status move while the job still reads open — the same busWorkJobDivergedResult verdict the unified inbox's reconciliation items apply, so "which announced jobs are reported-done but unreconciled" is one filtered read needing no claims join; --id keeps only jobs whose retained envelope citations include that wire id — the work.post announcement, newest work.status receipt or newest work.result receipt the job cites, the same match work mine --id applies to its job sections, so "which feed job does envelope X belong to" is one filtered read; --key keeps only jobs declaring a claim key overlapping that v2 claim key under the same claimKeysOverlap verdict claim list --key, work statuses --key and claim acquire apply — the match reads each job's announced claimKeys, never live holds, so it needs no claims join — "which announced jobs declare claim scope colliding with mine" is one filtered read; --limit pages the filtered view newest-first and reports matched/omitted. --frame <cli> prints the same feed as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS WORK FEED markers — the same frame agents bus work feed --frame produces — and --json carries it as framed beside the projection. Unknown feed or hold state stays unknown.`;

const LABEL = /^[\x21-\x7e]{1,128}(?![\s\S])/;

export async function cmdFleetWorkFeed(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-feed', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-feed --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, status: WorkJob['status'] | undefined, to: string | undefined,
    withPeer: string | undefined, owner: string | undefined, excludeOwner: string | undefined, holder: string | undefined, jobId: string | undefined, repo: string | undefined, channel: string | undefined,
    topic: string | undefined,
    provider: WorkJob['provider'] | undefined, priority: BusPriority | undefined,
    tier: WorkDispatch['tier'] | undefined,
    resultOutcome: WorkResultOutcome | undefined, envelopeId: string | undefined, claimKey: string | undefined,
    sinceRaw: string | undefined, beforeRaw: string | undefined, contains: string | undefined, limit: number | undefined,
    frame: BusCli | undefined,
    json = false, claims = false, claimable = false, open = false, diverged = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--claims' && !claims) { claims = true; continue; }
    if (key === '--open' && !open) { open = true; continue; }
    if (key === '--claimable' && !claimable) { claimable = true; continue; }
    if (key === '--diverged' && !diverged) { diverged = true; continue; }
    if (!['--root', '--status', '--to', '--with', '--owner', '--exclude-owner', '--holder', '--job', '--repo', '--provider', '--priority', '--tier', '--channel', '--topic', '--result', '--id', '--key', '--since', '--before', '--contains', '--limit', '--frame'].includes(key)) { return invalid(); }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--limit' && limit === undefined && /^[0-9]+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= BUS_WORK_FEED_LIMIT_MAX) limit = parsed;
      else { return invalid(); }
      continue;
    }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--contains' && contains === undefined &&
      value.trim() !== '' && value.length <= BUS_WORK_FEED_CONTAINS_MAX) contains = value;
    else if (key === '--status' && status === undefined && WORK_STATUSES.some(item => item === value)) {
      status = value as WorkJob['status'];
    } else if (key === '--to' && to === undefined && LABEL.test(value)) {
      to = value;
    } else if (key === '--with' && withPeer === undefined && LABEL.test(value)) {
      withPeer = value;
    } else if (key === '--owner' && owner === undefined && LABEL.test(value)) {
      owner = value;
    } else if (key === '--exclude-owner' && excludeOwner === undefined && LABEL.test(value)) {
      excludeOwner = value;
    } else if (key === '--holder' && holder === undefined && LABEL.test(value)) {
      holder = value;
    } else if (key === '--job' && jobId === undefined && LABEL.test(value)) {
      jobId = value;
    } else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--provider' && provider === undefined && providerSchema.safeParse(value).success) {
      provider = value as WorkJob['provider'];
    } else if (key === '--priority' && priority === undefined && (BUS_PRIORITIES as readonly string[]).includes(value)) {
      priority = value as BusPriority;
    } else if (key === '--tier' && tier === undefined &&
      (WORK_TIERS as readonly string[]).includes(value)) {
      tier = value as WorkDispatch['tier'];
    } else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) {
      channel = value;
    } else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) {
      topic = value;
    } else if (key === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) {
      resultOutcome = value as WorkResultOutcome;
    } else if (key === '--id' && envelopeId === undefined && LABEL.test(value)) {
      envelopeId = value;
    } else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) {
      claimKey = value;
    } else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // `with`+`to` is the exchange read: with no addressed agent there is no
  // exchange for the peer to pair with — the same rule every bus `--with`
  // surface enforces before any store read.
  if (withPeer !== undefined && to === undefined) { return invalid(); }
  // The same --since/--before grammar agents bus inbox --since and phm messages
  // --since take — 15m, 2h, 1d, epoch ms or an ISO time — resolved once at read
  // start; --before is the exclusive upper bound on the same updatedAt field.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { return invalid(); }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { return invalid(); }
  const result = projectBusWorkFeedView(readBusWorkFeed({ root, claims: claims || claimable || open || holder !== undefined }), {
    status, jobId, repo, provider, priority, tier, open: open || undefined, claimable: claimable || undefined, since: since ?? undefined,
    before: before ?? undefined,
    contains, channel, topic, result: resultOutcome, diverged: diverged || undefined, id: envelopeId, claimKey,
    toMatch: to === undefined ? undefined : busWorkFeedPendingToMatcher(to, { root }),
    withMatch: withPeer === undefined || to === undefined ? undefined : busWorkFeedExchangeMatcher(to, withPeer, { root }),
    ownerMatch: owner === undefined ? undefined : busWorkFeedOwnerMatcher(owner, { root }),
    excludeOwnerMatch: excludeOwner === undefined ? undefined : busWorkFeedOwnerMatcher(excludeOwner, { root }),
    holderMatch: holder === undefined ? undefined : busWorkFeedHolderMatcher(holder, { root }),
  });
  const paged = limit === undefined ? result : sliceBusWorkFeedView(result, limit);
  const lines = formatBusWorkFeed(paged);
  const framed = frame === undefined ? undefined : frameBusWorkFeed(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? paged : { ...paged, framed }));
  else if (framed === undefined) for (const line of lines) console.log(line);
  else console.log(framed);
  return paged.status === 'ok' ? 0 : 1;
}
