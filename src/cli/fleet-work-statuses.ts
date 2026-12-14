/** Read-only durable per-job work-status registry; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_READ_CONTAINS_MAX } from '../core/agents/bus-unified.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusWorkStatuses } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { BUS_WORK_STATUSES_LIMIT_MAX, formatBusWorkStatuses, listBusWorkStatuses } from '../core/agents/bus-statuses.js';
import { parseClaimKey, PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS, type WorkDispatch } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet work-statuses [--root <absolute>] [--job <id>] [--owner <agent>] [--exclude-owner <agent>] [--holder <agent>] [--status <${WORK_STATUSES.join('|')}>] [--provider <${PROVIDERS.join('|')}>] [--repo <owner/name>] [--key <claimKey>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--claims] [--open] [--claimable] [--to <agent>] [--with <peer>] [--priority P0..P3] [--tier <${WORK_TIERS.join('|')}>] [--channel <name>] [--topic <topic>] [--id <envelope-id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--diverged] [--limit <1-${BUS_WORK_STATUSES_LIMIT_MAX}>] [--frame <cli>] [--json] [--help]
Read-only durable per-job status registry — the coordination statuses table every accepted work.status post writes, one row per job id holding the last recorded status, announcer owner, provider, repo and declared claim keys. Unlike the feed's retained envelopes the registry survives feed retention, so "what status did job X last report" stays answerable after the receipts roll off; phm agents bus work statuses, fleet_work_statuses and ashlr_agent_bus_work_statuses serve the same listBusWorkStatuses projection under the same filter grammars, so the surfaces can never disagree. --job keeps one exact job id, --status one WORK_STATUSES member, --provider one PROVIDERS member, --repo the owner/name slug grammar (case-insensitive), --key keeps rows whose declared claim keys overlap that v2 claim key under the claimKeysOverlap verdict, --owner/--exclude-owner/--holder resolve through the identity registry under the same label rule claim list applies (an unresolvable ref or unreadable registry keeps exact-label matching, and the resolution reports on the summary line), --since/--before bound updatedAt as the same [since, before) window every bus read applies, and --contains searches the rendered row fields under the shared bus rule. --claims joins the live coordination holds the same store read already carries — open-status rows (queued/rescheduled) then report the feed's freeKeys/heldKeys/claimable per-key coverage — while --open keeps only open rows still declaring claim scope, --claimable only rows whose claimable verdict is provably true and --holder only rows one agent holds a live claim on, all implying the claims join. --to/--with/--priority/--tier/--channel/--topic/--id keep rows whose job's retained work.post announcement matches the same pending-to, two-way-exchange (with requires to), envelope-band, dispatch-tier, group-address or envelope-citation rules the feed's own filters apply — a row whose job the retained store no longer projects never matches, and the result reports feed:{skipped} coverage. --result keeps rows whose newest retained work.result citation carries that one WORK_RESULT_OUTCOMES outcome and --diverged keeps rows whose newest retained terminal result postdates the last status move while the row still reads non-terminal — both imply the retained-citation join and report results:{source,skipped} coverage; the verdict is evidence only and moves no status. --limit pages the filtered list newest-first (1-${BUS_WORK_STATUSES_LIMIT_MAX}) and reports matched/omitted honestly. source stays honest — missing is a verified-empty table, unavailable means statuses are unknown, never an invented empty registry. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same rows as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS WORK STATUSES markers; --json carries it as framed beside the full result.`;

/** Printable routing-label bound job ids, addressed refs and envelope ids share. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The claim store's own owner-label bound owner/exclude-owner/holder refs share. */
const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;

export async function cmdFleetWorkStatuses(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-statuses', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-statuses --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, jobId: string | undefined, owner: string | undefined,
    excludeOwner: string | undefined, holder: string | undefined,
    status: string | undefined, provider: string | undefined, repo: string | undefined,
    claimKey: string | undefined, to: string | undefined, withPeer: string | undefined,
    priority: BusPriority | undefined, tier: WorkDispatch['tier'] | undefined,
    channel: string | undefined, topic: string | undefined, envelopeId: string | undefined,
    resultOutcome: string | undefined, sinceRaw: string | undefined, beforeRaw: string | undefined,
    contains: string | undefined, limit: number | undefined, frame: BusCli | undefined,
    json = false, claims = false, open = false, claimable = false, diverged = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--claims' && !claims) { claims = true; continue; }
    if (key === '--open' && !open) { open = true; continue; }
    if (key === '--claimable' && !claimable) { claimable = true; continue; }
    if (key === '--diverged' && !diverged) { diverged = true; continue; }
    if (!['--root', '--job', '--owner', '--exclude-owner', '--holder', '--status', '--provider', '--repo',
      '--key', '--since', '--before', '--contains', '--to', '--with', '--priority', '--tier',
      '--channel', '--topic', '--id', '--result', '--limit', '--frame'].includes(key)) {
      return invalid();
    }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--limit' && limit === undefined && /^[0-9]+$/.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= BUS_WORK_STATUSES_LIMIT_MAX) limit = parsed;
      else { return invalid(); }
      continue;
    }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--contains' && contains === undefined &&
      value.trim() !== '' && value.length <= BUS_READ_CONTAINS_MAX) contains = value;
    else if (key === '--job' && jobId === undefined && JOB_LABEL.test(value)) jobId = value;
    else if (key === '--owner' && owner === undefined && OWNER_LABEL.test(value)) owner = value;
    else if (key === '--exclude-owner' && excludeOwner === undefined && OWNER_LABEL.test(value)) excludeOwner = value;
    else if (key === '--holder' && holder === undefined && OWNER_LABEL.test(value)) holder = value;
    else if (key === '--status' && status === undefined && WORK_STATUSES.some(item => item === value)) status = value;
    else if (key === '--provider' && provider === undefined && providerSchema.safeParse(value).success) provider = value;
    else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--to' && to === undefined && JOB_LABEL.test(value)) to = value;
    else if (key === '--with' && withPeer === undefined && JOB_LABEL.test(value)) withPeer = value;
    else if (key === '--priority' && priority === undefined && (BUS_PRIORITIES as readonly string[]).includes(value)) {
      priority = value as BusPriority;
    } else if (key === '--tier' && tier === undefined && (WORK_TIERS as readonly string[]).includes(value)) {
      tier = value as WorkDispatch['tier'];
    } else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--id' && envelopeId === undefined && JOB_LABEL.test(value)) envelopeId = value;
    else if (key === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) resultOutcome = value;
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
  // exclusive upper bound on the same updatedAt field.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { return invalid(); }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { return invalid(); }
  const result = listBusWorkStatuses({ root, job: jobId, owner, excludeOwner, holder,
    status, provider, repo, claimKey, since: since ?? undefined, before: before ?? undefined, contains,
    claims, open: open || undefined, claimable: claimable || undefined,
    to, with: withPeer, priority, tier, channel, topic, id: envelopeId,
    result: resultOutcome, diverged: diverged || undefined, limit });
  if (result.status === 'invalid') { return invalid(); }
  const lines = formatBusWorkStatuses(result);
  const framed = frame === undefined ? undefined : frameBusWorkStatuses(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed === undefined) for (const line of lines) console.log(line);
  else console.log(framed);
  return result.status === 'ok' ? 0 : 1;
}
