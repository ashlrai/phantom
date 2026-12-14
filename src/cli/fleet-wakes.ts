/** Read-only wake-hint queue read; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { BUS_READ_CONTAINS_MAX, formatBusWakes, readAgentWakes, readAllWakes, WAKE_REFERENT_STATES,
  type UnifiedBusOptions, type WakeReferentState } from '../core/agents/bus-unified.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusWakes } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet wakes [<agent>] [--all] [--root <absolute>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--job <id>] [--from <agent>] [--exclude-from <agent>] [--to <agent>] [--with <peer>] [--channel <name>] [--topic <topic>] [--contains <text>] [--priority P0..P3] [--id <hint-id>] [--thread <label>] [--in-reply-to <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--referent <${WAKE_REFERENT_STATES.join('|')}>] [--frame <cli>] [--json] [--help]
Read-only wake-hint read — the same readAgentWakes/readAllWakes projection phm agents bus wakes [<agent>] and phm agents bus wakes --all serve, and the same page fleet_agent_wakes/ashlr_agent_bus_wakes return over MCP, so the surfaces can never disagree. A wake hint is a routing hint to read the inbox — never a body, never authority. <agent> resolves through the identity registry under the same handle/agent:/agt_/alias refs every bus read accepts; omitted it falls back to PHM_AGENT_ID, and a ref that resolves to no identity but matches the printable-label rule keeps literal-to matching under scope 'label'. --all is the fleet-wide read — every hint in the bounded queue tail across all addressees under scope 'fleet', each row's own to naming its addressee — and takes no agent operand. --since/--before bound the hint's queue time as the same [since, before) window every bus read applies; --job/--from/--exclude-from/--to/--with/--channel/--topic/--contains/--priority/--id/--thread/--in-reply-to/--body-kind/--result/--key/--repo/--referent apply the identical filter grammars the agents bus wakes flags and both MCP tools share — --with pairs the addressed agent with one peer (under --all it can never prove an addressee, so the page is an honest empty match, never a widened one). Every ok page reports matched (hints the bounded tail accepted before its row cap, or the proven matches under a resolved-referent filter), truncated (the tail or cap cut matches beyond the shown slice) and skipped (the verified damaged-row count), and each hint resolves its referent — a bus.send hint the live message it points at, a wh-… claim-holder hint the terminal work.status receipt that woke the holder — so an unreadable store or registry stays unavailable/unknown-agent, never an invented empty page.`;

/** The printable-label grammar the wakes filters and the agent operand share — the same bound the MCP wakes parser applies. */
const LABEL = /^[\x21-\x7e]{1,128}$/;

export async function cmdFleetWakes(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'wakes', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet wakes --help' } }));
    console.error(usage); return 2;
  };
  let root: string | undefined, agent: string | undefined, sinceRaw: string | undefined,
    beforeRaw: string | undefined, jobId: string | undefined, from: string | undefined,
    excludeFrom: string | undefined, to: string | undefined, withPeer: string | undefined,
    channel: string | undefined, topic: string | undefined, contains: string | undefined,
    priority: BusPriority | undefined, envelopeId: string | undefined, thread: string | undefined,
    inReplyTo: string | undefined, bodyKind: string | undefined,
    resultOutcome: WorkResultOutcome | undefined, claimKey: string | undefined, repo: string | undefined,
    referent: WakeReferentState | undefined, frame: BusCli | undefined,
    json = false, all = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (key === '--json' && !json) { json = true; continue; }
    if (key === '--all' && !all) { all = true; continue; }
    if (!key.startsWith('-')) {
      if (agent !== undefined) { return invalid(); }
      agent = key;
      continue;
    }
    if (!['--root', '--since', '--before', '--job', '--from', '--exclude-from', '--to',
      '--with', '--channel', '--topic', '--contains', '--priority', '--id', '--thread',
      '--in-reply-to', '--body-kind', '--result', '--key', '--repo', '--referent',
      '--frame'].includes(key)) { return invalid(); }
    const value = args[++i];
    if (!value || value.startsWith('--')) { return invalid(); }
    if (key === '--root' && root === undefined) root = value;
    else if (key === '--since' && sinceRaw === undefined) sinceRaw = value;
    else if (key === '--before' && beforeRaw === undefined) beforeRaw = value;
    else if (key === '--contains' && contains === undefined &&
      value.trim() !== '' && value.length <= BUS_READ_CONTAINS_MAX) contains = value;
    else if (key === '--job' && jobId === undefined && LABEL.test(value)) jobId = value;
    else if (key === '--from' && from === undefined && LABEL.test(value)) from = value;
    else if (key === '--exclude-from' && excludeFrom === undefined && LABEL.test(value)) excludeFrom = value;
    else if (key === '--to' && to === undefined && LABEL.test(value)) to = value;
    else if (key === '--with' && withPeer === undefined && LABEL.test(value)) withPeer = value;
    else if (key === '--channel' && channel === undefined && agentChannelNameSchema.safeParse(value).success) channel = value;
    else if (key === '--topic' && topic === undefined && agentChannelNameSchema.safeParse(value).success) topic = value;
    else if (key === '--priority' && priority === undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) priority = value as BusPriority;
    else if (key === '--id' && envelopeId === undefined && LABEL.test(value)) envelopeId = value;
    else if (key === '--thread' && thread === undefined && LABEL.test(value)) thread = value;
    else if (key === '--in-reply-to' && inReplyTo === undefined && LABEL.test(value)) inReplyTo = value;
    else if (key === '--body-kind' && bodyKind === undefined && LABEL.test(value)) bodyKind = value;
    else if (key === '--result' && resultOutcome === undefined &&
      (WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) resultOutcome = value as WorkResultOutcome;
    else if (key === '--key' && claimKey === undefined && parseClaimKey(value) !== undefined) claimKey = value;
    else if (key === '--repo' && repo === undefined) {
      const normalized = busWorkFeedRepoKey(value);
      if (normalized === undefined) { return invalid(); }
      repo = normalized;
    } else if (key === '--referent' && referent === undefined &&
      (WAKE_REFERENT_STATES as readonly string[]).includes(value)) referent = value as WakeReferentState;
    else if (key === '--frame' && frame === undefined && (BUS_CLIS as readonly string[]).includes(value)) {
      frame = value as BusCli;
    } else { return invalid(); }
  }
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) { return invalid(); }
  // --all is the fleet-wide read: it names no addressee, so an agent operand
  // beside it is a usage error — the same rule `agents bus wakes --all`
  // enforces. Without --all the operand falls back to PHM_AGENT_ID, the
  // same self-default the agents bus wakes read applies.
  if (all && agent !== undefined) { return invalid(); }
  const target = agent ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (!all && target === undefined) { return invalid(); }
  // The same --since/--before grammar every bus read takes — 15m, 2h, 1d,
  // epoch ms or an ISO time — resolved once at read start to a non-negative
  // safe-integer epoch-ms bound, the rule the MCP wakes parser applies;
  // --before is the exclusive upper bound on the hint's own queue time.
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0)) {
    return invalid();
  }
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 0)) {
    return invalid();
  }
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  const filter = { job: jobId, from, excludeFrom, to, with: withPeer, channel, topic,
    contains, priority, before: before ?? undefined, id: envelopeId, thread, inReplyTo, bodyKind,
    result: resultOutcome, key: claimKey, repo, referent };
  const page = all ? readAllWakes(since ?? undefined, options, filter)
    : readAgentWakes(target!, since ?? undefined, options, filter);
  if (page.status !== 'ok') {
    if (json) console.log(JSON.stringify(page));
    else console.log(`${page.status}: ${page.reason}`);
    return page.status === 'invalid' ? 2 : 1;
  }
  const framed = frame === undefined ? undefined : frameBusWakes(frame, page.wakes);
  if (json) console.log(JSON.stringify(framed === undefined ? page : { ...page, framed }));
  else if (framed !== undefined) console.log(framed);
  else {
    const lines = formatBusWakes(page);
    if (lines.length === 0) console.log('No wakes.');
    else for (const line of lines) console.log(line);
  }
  return 0;
}
