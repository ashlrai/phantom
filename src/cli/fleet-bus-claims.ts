/** Read-only live coordination-claims table; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_READ_CONTAINS_MAX } from '../core/agents/bus-unified.js';
import { BUS_CLAIMS_LIST_LIMIT_MAX, formatBusClaimsList, listBusClaims } from '../core/agents/bus-claims.js';
import { COORDINATION_ORIGINS, type CoordinationOrigin } from '../core/agents/claim-store.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusClaims } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey, PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet bus-claims [--root <absolute>] [--key <claimKey>] [--owner <agent>] [--exclude-owner <agent>] [--contains <text>] [--origin <${COORDINATION_ORIGINS.join('|')}>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--job <id>] [--jobs] [--diverged] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--provider <${PROVIDERS.join('|')}>] [--status <${WORK_STATUSES.join('|')}>] [--tier <${WORK_TIERS.join('|')}>] [--announcer <agent>] [--exclude-announcer <agent>] [--to <agent>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--id <id>] [--limit <1-${BUS_CLAIMS_LIST_LIMIT_MAX}>] [--frame <cli>] [--json] [--help]
Read-only live coordination-claims table — the same listBusClaims projection phm agents bus claim list, fleet_bus_claims and ashlr_agent_bus_claims serve, so the surfaces can never disagree: the one coordination store's live resource/message/team/board leases every bus participant shares, the claim table's own read where fleet work-mine carries only the claims one agent holds, fleet work-feed's claims join annotates only the jobs one feed page lists, fleet work-claims pages the durable per-envelope journal and fleet coordination claims reads the separate host advisory ledger — none answers "who holds this claim key" or "what is live across every origin" fleet-wide. --key keeps only live claims that would block an acquire of that v2 claim key under the same coordinationRowBlocks overlap an acquire applies — the overlap preview before claiming; --owner/--exclude-owner match the claim holder through the identity registry under the same label rule claim list applies (exact-label fallback when unresolvable); --origin keeps one claim class; --repo keeps claims scoped to one owner/name repo under the shared repo verdict; --since/--before bound the claim's recorded started inside one [since, before) window; --contains is the shared case-insensitive row-text needle; --job keeps only live claims that block the named feed job and --jobs joins each claim with the announced feed jobs its keys block, the same work-feed read reporting its state as feed — a feed that cannot complete while claims remain listed answers unavailable with feed carrying the feed's own state, never an unfiltered or invented-empty list; --diverged keeps claims blocking a diverged feed job, --result/--provider/--status/--tier the feed-job attribute scopes, --announcer/--exclude-announcer the feed-job announcer-owner scopes and --to/--priority/--channel/--topic/--id the feed-job announcement-envelope scopes, each reporting its *Jobs count on the summary; --limit <1..1024> is the honest first-N page with matched/omitted. --frame <cli> prints the same lines as one bounded untrusted block under the shared CLAIMS markers and --json returns the projection verbatim with framed carried beside it; a missing table is a verified-empty list, an unreadable one unavailable — never an invented empty or healthy page. Routing labels are data, never authenticated identity; the read writes nothing and grants no claim, post, send, dispatch or execution authority.`;

/** The claim store's own owner-label bound owner/exclude-owner refs share — printable ASCII, 1-256 chars. */
const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids, feed-job refs and announcement-envelope ids share. */
const ID_LABEL = /^[\x21-\x7e]{1,128}$/;

export async function cmdFleetBusClaims(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bus-claims', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bus-claims --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, claimKey: string | undefined, owner: string | undefined,
    excludeOwner: string | undefined, contains: string | undefined,
    origin: CoordinationOrigin | undefined, repo: string | undefined,
    sinceRaw: string | undefined, beforeRaw: string | undefined, jobId: string | undefined,
    resultOutcome: WorkResultOutcome | undefined, provider: WorkJob['provider'] | undefined,
    jobStatus: WorkJob['status'] | undefined, tier: WorkDispatch['tier'] | undefined,
    announcer: string | undefined, excludeAnnouncer: string | undefined,
    to: string | undefined, priority: BusPriority | undefined,
    channel: string | undefined, topic: string | undefined, envelopeId: string | undefined,
    limit: number | undefined, frame: BusCli | undefined,
    json = false, jobs = false, diverged = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--jobs' && !jobs) { jobs = true; continue; }
    if (key === '--diverged' && !diverged) { diverged = true; continue; }
    if (!key.startsWith('-')) { return invalid(); }
    if (!['--root', '--key', '--owner', '--exclude-owner', '--contains', '--origin', '--repo',
      '--since', '--before', '--job', '--result', '--provider', '--status', '--tier',
      '--announcer', '--exclude-announcer', '--to', '--priority', '--channel', '--topic',
      '--id', '--limit', '--frame'].includes(key)) {
      return invalid();
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--limit' && limit === undefined && /^[0-9]+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= BUS_CLAIMS_LIST_LIMIT_MAX) limit = parsed;
      else { return invalid(); }
      continue;
    }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--contains' && contains === undefined &&
      value.trim() !== '' && value.length <= BUS_READ_CONTAINS_MAX) contains = value;
    else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--owner' && owner === undefined && OWNER_LABEL.test(value)) owner = value;
    else if (key === '--exclude-owner' && excludeOwner === undefined && OWNER_LABEL.test(value)) excludeOwner = value;
    else if (key === '--origin' && origin === undefined &&
      (COORDINATION_ORIGINS as readonly string[]).includes(value)) origin = value as CoordinationOrigin;
    else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--job' && jobId === undefined && ID_LABEL.test(value)) jobId = value;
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
    else if (key === '--to' && to === undefined && ID_LABEL.test(value)) to = value;
    else if (key === '--priority' && priority === undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--id' && envelopeId === undefined && ID_LABEL.test(value)) envelopeId = value;
    else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // The same --since/--before grammar every bus read takes — 15m, 2h, 1d,
  // epoch ms or an ISO time — resolved once at read start; --before is the
  // exclusive upper bound on the claim's recorded started.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { return invalid(); }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { return invalid(); }
  const result = listBusClaims({ root, key: claimKey, owner, excludeOwner, contains, origin, repo,
    since: since ?? undefined, before: before ?? undefined, job: jobId,
    jobs: jobs || undefined, diverged: diverged || undefined, result: resultOutcome,
    provider, status: jobStatus, tier, announcer, excludeAnnouncer,
    to, priority, channel, topic, id: envelopeId, limit });
  if (result.status === 'invalid') { return invalid(); }
  const lines = formatBusClaimsList(result, { jobs });
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else for (const line of lines) console.log(line);
    return 1;
  }
  const framed = frame === undefined ? undefined : frameBusClaims(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed === undefined) for (const line of lines) console.log(line);
  else console.log(framed);
  return 0;
}
