/** Read-only durable per-envelope work-claim journal; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_READ_CONTAINS_MAX } from '../core/agents/bus-unified.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusWorkClaims } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { BUS_WORK_CLAIM_STATES, BUS_WORK_CLAIMS_LIMIT_MAX, formatBusWorkClaims, listBusWorkClaims } from '../core/agents/bus-work-claims-list.js';
import { parseClaimKey, PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet work-claims [--root <absolute>] [--state <${BUS_WORK_CLAIM_STATES.join('|')}>] [--id <envelope-id>] [--owner <agent>] [--exclude-owner <agent>] [--job <id>] [--key <claimKey>] [--body-kind <kind>] [--repo <owner/name>] [--from <agent>] [--exclude-from <agent>] [--to <agent>] [--with <peer>] [--channel <name>] [--topic <topic>] [--priority P0..P3] [--thread <t>] [--in-reply-to <id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--provider <${PROVIDERS.join('|')}>] [--status <${WORK_STATUSES.join('|')}>] [--tier <${WORK_TIERS.join('|')}>] [--announcer <agent>] [--exclude-announcer <agent>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1-${BUS_WORK_CLAIMS_LIMIT_MAX}>] [--frame <cli>] [--json] [--help]
Read-only durable per-envelope work-claim journal — the same listBusWorkClaims projection phm agents bus work claims, fleet_work_claims and ashlr_agent_bus_work_claims serve, so the surfaces can never disagree: the bus-work-claims journal keeps one retained row per claimed bus receipt — cursor, arrival stamp, claim owner, lease deadline and completion stamp — holding completedAt tombstones and lapsed leases under the exact <id>:<cursor>:<receivedAt> receipt coordinates until the receipt TTL sweeps them, the settled claim history the live coordination table claim list reads drops the moment release or complete splices it. Every row also resolves the live envelope its claim leased over the read's one bus scan, so "which envelopes did I claim, and did I finish them" answers what each claim covered in the same read. --state keeps one lifecycle state (live lease held, completed settled, expired lapsed unsettled), --owner/--exclude-owner match the claim owner through the identity registry under the same label rule claim list applies (exact-label fallback when unresolvable), --id one exact envelope id, --job rows whose leased body cites that job, --key rows whose leased body declares a claim key overlapping that v2 claim key under claimKeysOverlap, --body-kind the leased body's exact kind discriminator, --repo the leased body's own repo scope under busBodyRepoMatch, --from/--exclude-from/--to/--with/--channel/--topic the leased envelope's own routing dims (with requires to and replaces the to predicate for the pairwise exchange), --priority its P0..P3 band, --thread/--in-reply-to/--result its kind-scoped body citations, --diverged the shared feed-reconciliation verdict over the resolved job annotation, --provider/--status/--tier the cited feed job's closed-enum attributes, --announcer/--exclude-announcer the cited job's announcer owner, --since/--before the [since, before) window on receivedAt, --contains the shared case-insensitive row-text needle and --limit the honest first-N page with matched/omitted. --frame <cli> prints the same lines as one bounded untrusted block under the shared WORK CLAIMS markers and --json returns the projection verbatim with framed carried beside it; a missing journal is a verified-empty list, an unreadable one unavailable — never an invented empty or healthy page. Routing labels are data, never authenticated identity; the read writes nothing and grants no claim, post, send, dispatch or execution authority.`;

/** The printable routing-label bound envelope ids, job ids and the leased-envelope routing refs share. */
const ID_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The claim store's own owner-label bound owner/exclude-owner refs share. */
const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;

export async function cmdFleetWorkClaims(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-claims', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-claims --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, state: string | undefined, envelopeId: string | undefined,
    owner: string | undefined, excludeOwner: string | undefined, jobId: string | undefined,
    claimKey: string | undefined, bodyKind: string | undefined, repo: string | undefined,
    from: string | undefined, excludeFrom: string | undefined, to: string | undefined,
    withPeer: string | undefined, channel: string | undefined, topic: string | undefined,
    priority: BusPriority | undefined, thread: string | undefined, inReplyTo: string | undefined,
    resultOutcome: WorkResultOutcome | undefined, jobStatus: WorkJob['status'] | undefined,
    provider: WorkJob['provider'] | undefined, tier: WorkDispatch['tier'] | undefined,
    announcer: string | undefined, excludeAnnouncer: string | undefined,
    sinceRaw: string | undefined, beforeRaw: string | undefined, contains: string | undefined,
    limit: number | undefined, frame: BusCli | undefined,
    json = false, diverged = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--diverged' && !diverged) { diverged = true; continue; }
    if (!['--root', '--state', '--id', '--owner', '--exclude-owner', '--job', '--key',
      '--body-kind', '--repo', '--from', '--exclude-from', '--to', '--with', '--channel',
      '--topic', '--priority', '--thread', '--in-reply-to', '--result', '--provider',
      '--status', '--tier', '--announcer', '--exclude-announcer', '--since', '--before',
      '--contains', '--limit', '--frame'].includes(key)) {
      return invalid();
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--limit' && limit === undefined && /^[0-9]+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= BUS_WORK_CLAIMS_LIMIT_MAX) limit = parsed;
      else { return invalid(); }
      continue;
    }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--contains' && contains === undefined &&
      value.trim() !== '' && value.length <= BUS_READ_CONTAINS_MAX) contains = value;
    else if (key === '--state' && state === undefined &&
      (BUS_WORK_CLAIM_STATES as readonly string[]).includes(value)) state = value;
    else if (key === '--id' && envelopeId === undefined && ID_LABEL.test(value)) envelopeId = value;
    else if (key === '--owner' && owner === undefined && OWNER_LABEL.test(value)) owner = value;
    else if (key === '--exclude-owner' && excludeOwner === undefined && OWNER_LABEL.test(value)) excludeOwner = value;
    else if (key === '--job' && jobId === undefined && ID_LABEL.test(value)) jobId = value;
    else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--body-kind' && bodyKind === undefined && ID_LABEL.test(value)) bodyKind = value;
    else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--from' && from === undefined && ID_LABEL.test(value)) from = value;
    else if (key === '--exclude-from' && excludeFrom === undefined && ID_LABEL.test(value)) excludeFrom = value;
    else if (key === '--to' && to === undefined && ID_LABEL.test(value)) to = value;
    else if (key === '--with' && withPeer === undefined && ID_LABEL.test(value)) withPeer = value;
    else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--priority' && priority === undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (key === '--thread' && thread === undefined && ID_LABEL.test(value)) thread = value;
    else if (key === '--in-reply-to' && inReplyTo === undefined && ID_LABEL.test(value)) inReplyTo = value;
    else if (key === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) resultOutcome = value as WorkResultOutcome;
    else if (key === '--provider' && provider === undefined && providerSchema.safeParse(value).success) {
      provider = value as WorkJob['provider'];
    } else if (key === '--status' && jobStatus === undefined &&
      (WORK_STATUSES as readonly string[]).includes(value)) jobStatus = value as WorkJob['status'];
    else if (key === '--tier' && tier === undefined &&
      (WORK_TIERS as readonly string[]).includes(value)) tier = value as WorkDispatch['tier'];
    else if (key === '--announcer' && announcer === undefined && ID_LABEL.test(value)) announcer = value;
    else if (key === '--exclude-announcer' && excludeAnnouncer === undefined && ID_LABEL.test(value)) excludeAnnouncer = value;
    else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // `with`+`to` is the exchange read: with no addressed agent there is no
  // exchange for the peer to pair with — the same rule every bus `--with`
  // surface enforces before any store read.
  if (withPeer !== undefined && to === undefined) { return invalid(); }
  // The same --since/--before grammar every bus read takes — 15m, 2h, 1d,
  // epoch ms or an ISO time — resolved once at read start; --before is the
  // exclusive upper bound on the same receivedAt field.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { return invalid(); }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { return invalid(); }
  const result = listBusWorkClaims({ root, state, id: envelopeId, owner, excludeOwner, job: jobId,
    key: claimKey, bodyKind, repo, from, excludeFrom, to, with: withPeer, channel, topic,
    priority, thread, inReplyTo, result: resultOutcome, diverged: diverged || undefined,
    provider, status: jobStatus, tier, announcer, excludeAnnouncer,
    since: since ?? undefined, before: before ?? undefined, contains, limit });
  if (result.status === 'invalid') { return invalid(); }
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else for (const line of formatBusWorkClaims(result)) console.log(line);
    return 1;
  }
  const lines = formatBusWorkClaims(result);
  const framed = frame === undefined ? undefined : frameBusWorkClaims(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed === undefined) for (const line of lines) console.log(line);
  else console.log(framed);
  return 0;
}
