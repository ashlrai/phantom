/** Claim the next claimable bus v2 work-feed job; claims coordinate scope only, never identity or authority. */
import { isAbsolute } from 'node:path';
import {
  claimNextBusWorkJob, waitClaimNextBusWorkJob,
  type BusWorkJobNextOptions, type BusWorkJobNextWaitResult,
} from '../core/agents/bus-claims.js';
import { frameBusWorkJobClaim } from '../core/agents/bus-cli-adapters.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { busWorkFeedRepoKey, BUS_WORK_FEED_CONTAINS_MAX } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey, PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet work-claim-next [<agent>] --lease-ms <1..3600000> [--wait-ms <1..300000>] [--owner <label>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--provider <${PROVIDERS.join('|')}>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--announcer <agent>] [--exclude-announcer <agent>] [--with <peer>] [--channel <name>] [--topic <topic>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--id <envelope-id>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--frame <cli>] [--root <absolute>] --json
The fleet spelling of \`phm agents bus work claim-next [<agent>]\` — the same claimNextBusWorkJob/waitClaimNextBusWorkJob calls under the identical filter grammar, so the surfaces can never disagree: the candidate set is one claims-joined feed read narrowed to open jobs with declared claim keys, each candidate then runs the same claimBusWorkJob path per key (queue:<jobId> preferred) so "give me work" never degrades into a work-feed read followed by a claim that can lose the race. [<agent>] is the addressed agent the pending-work rule narrows to — the literal routing label, every label of one agent identity and its registry channel addresses minus its own posts — defaulting to PHM_AGENT_ID like the agents bus positional; --owner is the lease owner label, defaulting to PHM_AGENT_ID then the agent. --job/--repo/--provider/--priority/--tier/--channel/--topic/--result/--diverged/--id/--since/--before/--contains apply the identical feed filter grammars, --announcer/--exclude-announcer the feed's owner/exclude-owner job-announcer filters under names that cannot collide with the lease --owner, --with the pairwise exchange filter bound to the addressed agent (requires it, the same missing-address rule every bus --with read gives), and --key the claim-key overlap filter that also picks the lease — only declared keys overlapping the query are tried, so the claim always lands inside the requested scope. --id here is the retained-envelope citation filter, never an operation id: each call mints its own. acquired returns the work claim shape plus attempted; empty reports the observed {candidates, held, attempted} totals — a proven dry well; capped is the honest attempt-budget early stop, never the dry well; --wait-ms <1..300000> turns the one-shot claim into the bounded wait — empty, capped and retryable keep polling until the deadline answers timeout or SIGINT/SIGTERM answers cancelled, every filter applied to each poll. skipped is the tolerant scan's verified damaged-row count on every outcome a scan produced — absent when coverage is unknown, never an invented 0. --frame <cli> (${BUS_CLIS.join(', ')}) marks the claimed job's announcement-authored fields under the shared JOB CLAIM markers, carried as framed beside the JSON result; only acquired carries a job, so empty, capped, timeout, cancelled and refused outcomes frame nothing. Local coordination only; claims never permit a merge, a push or spending. Exit 0 acquired/empty, 2 invalid or usage, 1 otherwise.`;

/** The printable-label grammar the claim-next routing filters share — the same bound the agents bus read applies. */
const LABEL = /^[\x21-\x7e]{1,128}$/;

export async function cmdFleetWorkClaimNext(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let root: string | undefined, agent: string | undefined, owner: string | undefined,
    leaseMs: number | undefined, waitMs: number | undefined, jobId: string | undefined,
    claimKey: string | undefined, repo: string | undefined, provider: WorkJob['provider'] | undefined,
    priority: BusPriority | undefined, tier: WorkDispatch['tier'] | undefined,
    announcer: string | undefined, excludeAnnouncer: string | undefined, withPeer: string | undefined,
    channel: string | undefined, topic: string | undefined, resultOutcome: WorkResultOutcome | undefined,
    envelopeId: string | undefined, sinceRaw: string | undefined, beforeRaw: string | undefined,
    contains: string | undefined, frame: BusCli | undefined,
    json = false, diverged = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--json' && !json) { json = true; continue; }
    if (flag === '--diverged' && !diverged) { diverged = true; continue; }
    if (!flag.startsWith('-')) {
      if (agent !== undefined) { console.error(usage); return 2; }
      agent = flag;
      continue;
    }
    if (!['--root', '--lease-ms', '--wait-ms', '--owner', '--job', '--key', '--repo', '--provider',
      '--priority', '--tier', '--announcer', '--exclude-announcer', '--with', '--channel', '--topic',
      '--result', '--id', '--since', '--before', '--contains', '--frame'].includes(flag)) {
      console.error(usage); return 2;
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { console.error(usage); return 2; }
    if (flag === '--root' && root === undefined) root = value;
    else if (flag === '--owner' && owner === undefined) owner = value;
    else if (flag === '--job' && jobId === undefined && LABEL.test(value)) jobId = value;
    else if (flag === '--announcer' && announcer === undefined && LABEL.test(value)) announcer = value;
    else if (flag === '--exclude-announcer' && excludeAnnouncer === undefined && LABEL.test(value)) excludeAnnouncer = value;
    else if (flag === '--with' && withPeer === undefined && LABEL.test(value)) withPeer = value;
    else if (flag === '--id' && envelopeId === undefined && LABEL.test(value)) envelopeId = value;
    else if (flag === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (flag === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { console.error(usage); return 2; }
      repo = normalized;
    } else if (flag === '--provider' && provider === undefined && providerSchema.safeParse(value).success) {
      provider = value as WorkJob['provider'];
    } else if (flag === '--priority' && priority === undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (flag === '--tier' && tier === undefined && (WORK_TIERS as readonly string[]).includes(value)) {
      tier = value as WorkDispatch['tier'];
    } else if (flag === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) {
      channel = value;
    } else if (flag === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) {
      topic = value;
    } else if (flag === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) resultOutcome = value as WorkResultOutcome;
    else if (flag === '--contains' && contains === undefined) contains = value;
    else if (flag === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (flag === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (flag === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else if (flag === '--lease-ms' && leaseMs === undefined && /^\d+$/.test(value)) leaseMs = Number(value);
    else if (flag === '--wait-ms' && waitMs === undefined && /^\d+$/.test(value)) waitMs = Number(value);
    else { console.error(usage); return 2; }
  }
  const self = process.env['PHM_AGENT_ID'] || undefined;
  const to = agent ?? self;
  if (!json || leaseMs === undefined || to === undefined ||
    (root !== undefined && (!isAbsolute(root) || root.includes('\0')))) {
    console.error(usage); return 2;
  }
  // --owner defaults to PHM_AGENT_ID then the addressed agent — the same
  // owner chain `agents bus work claim-next` applies.
  const leaseOwner = owner ?? self ?? to;
  // The same --since/--before grammar every bus read takes — 15m, 2h, 1d,
  // epoch ms or an ISO time — resolved once at read start; a value outside
  // the grammar is a usage error here and an 'invalid' result inside the
  // core read, the split the agents bus spelling keeps.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { console.error(usage); return 2; }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { console.error(usage); return 2; }
  if (contains !== undefined && (contains.trim() === '' || contains.length > BUS_WORK_FEED_CONTAINS_MAX)) {
    console.error(usage); return 2;
  }
  const claim: BusWorkJobNextOptions = {
    owner: leaseOwner, leaseMs, to,
    ...(root === undefined ? {} : { root }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(claimKey === undefined ? {} : { claimKey }),
    ...(repo === undefined ? {} : { repo }),
    ...(provider === undefined ? {} : { provider }),
    ...(priority === undefined ? {} : { priority }),
    ...(tier === undefined ? {} : { tier }),
    ...(announcer === undefined ? {} : { announcer }),
    ...(excludeAnnouncer === undefined ? {} : { excludeAnnouncer }),
    ...(withPeer === undefined ? {} : { with: withPeer }),
    ...(channel === undefined ? {} : { channel }),
    ...(topic === undefined ? {} : { topic }),
    ...(resultOutcome === undefined ? {} : { result: resultOutcome }),
    ...(diverged ? { diverged: true } : {}),
    ...(envelopeId === undefined ? {} : { id: envelopeId }),
    ...(since === null || since === undefined ? {} : { since }),
    ...(before === null || before === undefined ? {} : { before }),
    ...(contains === undefined ? {} : { contains }),
  };
  let result: BusWorkJobNextWaitResult;
  if (waitMs === undefined) {
    result = claimNextBusWorkJob(claim);
  } else {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
    try {
      result = await waitClaimNextBusWorkJob({ ...claim, waitMs }, controller.signal);
    } finally {
      process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    }
  }
  const framed = frame !== undefined && 'job' in result && result.job !== undefined
    ? frameBusWorkJobClaim(frame, result.job) : undefined;
  try { console.log(JSON.stringify(framed === undefined ? result : { ...result, framed })); }
  catch { return 1; }
  return result.status === 'acquired' || result.status === 'empty' ? 0 :
    result.status === 'invalid' ? 2 : 1;
}
