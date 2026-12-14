/** Read-only per-agent pending-work digest; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { formatBusWorkMine, type BusWorkMineOptions } from '../core/agents/bus-work-mine.js';
import { readBusWorkMineWithSeats } from '../core/agents/bus-work-mine-seats.js';
import { frameBusWorkMine } from '../core/agents/bus-cli-adapters.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { PROVIDERS, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  parseClaimKey, type WorkDispatch, type WorkJob, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';

const usage = `Usage: ashlr fleet work-mine [<agent>] [--root <absolute>] [--job <id>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--priority P0..P3] [--channel <name>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <peer>] [--id <id>] [--in-reply-to <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--thread <label>] [--key <claimKey>] [--repo <owner/name>] [--status <${WORK_STATUSES.join('|')}>] [--provider <${PROVIDERS.join('|')}>] [--tier <${WORK_TIERS.join('|')}>] [--diverged] [--no-seats] [--frame <cli>] [--json] [--help]
Read-only per-agent pending-work digest — the same readBusWorkMineWithSeats projection phm agents bus work mine [<agent>] serves and the same digest fleet_agent_work/ashlr_agent_bus_work return over MCP, so the surfaces can never disagree. <agent> resolves through the identity registry under the same handle/agent:/agt_/alias refs every bus read accepts; omitted it falls back to PHM_AGENT_ID. The digest composes every pending-work section in one snapshot — held claims, open feed jobs with live hold coverage, announced jobs, per-job statuses, the bus-next preview, handoffs, dead letters, addressed inbox and mailbox, wakes, channels, send-gate, coordination, forum, peers, trail, agent sessions and the seat-handoff plan — each reporting its own read state, so an unreadable store stays unavailable/unknown inside its section, never an invented empty digest. --job/--contains/--since/--before/--priority/--channel/--topic/--from/--exclude-from/--with/--id/--in-reply-to/--body-kind/--result/--thread/--key/--repo/--status/--provider/--tier/--diverged apply the identical filter grammars the agents bus work mine flags and both MCP tools share; --no-seats leaves the seat-handoff section absent — the same shape the synchronous read returns — and skips the plan's roster and quota reads entirely. --frame <cli> renders the whole digest as one bounded untrusted block under the shared WORK DIGEST markers and --json returns the projection verbatim with framed carried beside it.`;

/** The printable-label grammar the work-mine sender/peer/id filters share — the same bound the agents bus read applies. */
const LABEL = /^[\x21-\x7e]{1,128}$/;

export async function cmdFleetWorkMine(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work-mine', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet work-mine --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, agent: string | undefined, jobId: string | undefined,
    contains: string | undefined, sinceRaw: string | undefined, beforeRaw: string | undefined,
    priority: BusPriority | undefined, channel: string | undefined, topic: string | undefined,
    from: string | undefined, excludeFrom: string | undefined, withPeer: string | undefined,
    envelopeId: string | undefined, inReplyTo: string | undefined, bodyKind: string | undefined,
    resultOutcome: WorkResultOutcome | undefined, thread: string | undefined,
    claimKey: string | undefined, repo: string | undefined,
    status: WorkJob['status'] | undefined, provider: WorkJob['provider'] | undefined,
    tier: WorkDispatch['tier'] | undefined, frame: BusCli | undefined,
    json = false, diverged = false, noSeats = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--diverged' && !diverged) { diverged = true; continue; }
    if (key === '--no-seats' && !noSeats) { noSeats = true; continue; }
    if (!key.startsWith('-')) {
      if (agent !== undefined) { return invalid(); }
      agent = key;
      continue;
    }
    if (!['--root', '--job', '--contains', '--since', '--before', '--priority', '--channel',
      '--topic', '--from', '--exclude-from', '--with', '--id', '--in-reply-to', '--body-kind',
      '--result', '--thread', '--key', '--repo', '--status', '--provider', '--tier',
      '--frame'].includes(key)) { return invalid(); }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--job' && jobId === undefined) jobId = value;
    else if (key === '--contains' && contains === undefined) contains = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--priority' && priority === undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--from' && from === undefined && LABEL.test(value)) from = value;
    else if (key === '--exclude-from' && excludeFrom === undefined && LABEL.test(value)) excludeFrom = value;
    else if (key === '--with' && withPeer === undefined && LABEL.test(value)) withPeer = value;
    else if (key === '--id' && envelopeId === undefined) envelopeId = value;
    else if (key === '--in-reply-to' && inReplyTo === undefined) inReplyTo = value;
    else if (key === '--body-kind' && bodyKind === undefined) bodyKind = value;
    else if (key === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) resultOutcome = value as WorkResultOutcome;
    else if (key === '--thread' && thread === undefined) thread = value;
    else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--status' && status === undefined &&
      (WORK_STATUSES as readonly string[]).includes(value)) status = value as WorkJob['status'];
    else if (key === '--provider' && provider === undefined && providerSchema.safeParse(value).success) {
      provider = value as WorkJob['provider'];
    } else if (key === '--tier' && tier === undefined &&
      (WORK_TIERS as readonly string[]).includes(value)) tier = value as WorkDispatch['tier'];
    else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // No operand and no PHM_AGENT_ID: the digest has no subject — the same
  // required-agent rule `agents bus work mine` enforces.
  const target = agent ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (target === undefined) { return invalid(); }
  // The same --since/--before grammar every bus read takes — 15m, 2h, 1d,
  // epoch ms or an ISO time — resolved once at read start to a non-negative
  // safe-integer epoch-ms bound, the rule the agents bus read applies; a
  // value outside the grammar is a usage error here and an 'invalid' result
  // inside the core read.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) { return invalid(); }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) { return invalid(); }
  const options: BusWorkMineOptions = {
    ...(root === undefined ? {} : { root }),
    ...(jobId === undefined ? {} : { job: jobId }),
    ...(contains === undefined ? {} : { contains }),
    ...(since === null || since === undefined ? {} : { since }),
    ...(before === null || before === undefined ? {} : { before }),
    ...(priority === undefined ? {} : { priority }),
    ...(channel === undefined ? {} : { channel }),
    ...(topic === undefined ? {} : { topic }),
    ...(from === undefined ? {} : { from }),
    ...(excludeFrom === undefined ? {} : { excludeFrom }),
    ...(withPeer === undefined ? {} : { with: withPeer }),
    ...(envelopeId === undefined ? {} : { id: envelopeId }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(bodyKind === undefined ? {} : { bodyKind }),
    ...(resultOutcome === undefined ? {} : { result: resultOutcome }),
    ...(thread === undefined ? {} : { thread }),
    ...(claimKey === undefined ? {} : { key: claimKey }),
    ...(repo === undefined ? {} : { repo }),
    ...(status === undefined ? {} : { status }),
    ...(provider === undefined ? {} : { provider }),
    ...(tier === undefined ? {} : { tier }),
    ...(diverged ? { diverged: true } : {}),
    ...(noSeats ? { includeSeats: false } : {}),
  };
  const result = await readBusWorkMineWithSeats(target, options);
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return 2;
  }
  const lines = formatBusWorkMine(result);
  const framed = frame === undefined ? undefined : frameBusWorkMine(frame, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  return 0;
}
