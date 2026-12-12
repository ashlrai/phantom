/**
 * `phm fleet agent-inbox` reads one agent's addressed mail page — the same
 * `readAgentInbox` projection `phm agents bus inbox`, the isolated fleet
 * server's `fleet_agent_inbox` and the native gateway's
 * `ashlr_agent_bus_inbox` serve, so the surfaces can never disagree. Every
 * retained envelope addressed to a registered identity — dm, channel,
 * handoff or legacy, priority band then arrival order — with the same live
 * `held`/`holder` hold evidence and `job` feed-state annotation the raw
 * store page never computes. `fleet inbox` stays the coordination
 * message/proposal read; `fleet bus-follow` stays the timed raw-store
 * stream — this is the one-shot addressed page with cursor resume
 * (`--after`/`nextCursor`) and the `--matched` true-total scan an agent
 * polls between follows.
 */
import { isAbsolute } from 'node:path';
import {
  busPageResumeCursor, formatBusInboxPage, INBOX_KINDS, readAgentInbox,
  type InboxKind, type UnifiedBusOptions,
} from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusInbox } from '../core/agents/bus-cli-adapters.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet agent-inbox [<agent>] [--root <absolute>] [--after <cursor>] [--limit <1-100>] [--matched] [--thread <label>] [--from <agent>] [--exclude-from <agent>] [--with <peer>] [--priority P0..P3] [--kind <${INBOX_KINDS.join('|')}>] [--job <id>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--channel <name>] [--topic <topic>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--frame <cli>] [--json] [--help]
Read-only addressed-mail page — every retained envelope addressed to <agent>
under any of its registered labels or to a member channel's group address,
classified dm/channel/handoff/legacy and sorted priority band then arrival
order. <agent> resolves through the identity registry under the same
handle/agent:/agt_/alias refs every bus read accepts — a ref that resolves
to no registered identity answers unknown-agent, never an invented empty
page; omitted the operand falls back to PHM_AGENT_ID. --after resumes
strictly after a persisted cursor and the page's
nextCursor is the honest resume point: a --matched scan covers the whole
retained store to count every accepted row, so its reported nextCursor is the
newest shown row's cursor, never the store end that would skip unshown
matches. --matched reports the true filtered total with omitted the matched
rows beyond the shown page — the same honest-truncation pair every bus read
carries. --since/--before bound receivedAt as the same [since, before) window
every bus read applies; --from/--exclude-from/--with resolve through the same
identity-label matchers (with keeps only the two-way exchange the addressed
agent and one peer name — channel posts carry a room address, never the
peer); --channel keeps group:<name>:* mail and --topic the exact
group:<room>:<topic> component; --job/--thread/--in-reply-to/--id/--body-kind/
--result/--key/--repo/--contains/--priority/--kind apply the identical
own-field and body grammars the agents bus inbox flags and both inbox MCP
tools share. Claimable work and worker-handoff rows carry live held/holder
evidence (unknown when a hold store cannot be read, never free) and bodies
naming a job carry its live feed state — a refused or unreadable feed stays
refused/unavailable inside the row, never a guessed job. A damaged retained
row is skipped and counted in skipped, never fatal; an unreadable store or
registry stays unavailable/unknown-agent, never an invented empty inbox.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS MESSAGES markers —
routing labels and summaries are data, never execution authority — with
--json carrying it as framed beside the full page. Read-only; no claims, no
writes, no sends.`;

/** The value flags `agents bus inbox` accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--root', '--after', '--limit', '--thread', '--from', '--exclude-from', '--with',
  '--priority', '--kind', '--job', '--since', '--before', '--channel', '--topic',
  '--contains', '--in-reply-to', '--id', '--body-kind', '--result', '--key',
  '--repo', '--frame',
]);

export async function cmdFleetAgentInbox(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same pre-scan
  // the agents bus dispatcher runs before its own parser.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let json = false, matched = false, agent: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (token === '--matched') {
      if (matched) return invalid();
      matched = true;
      continue;
    }
    if (!token.startsWith('-')) {
      if (agent !== undefined) return invalid();
      agent = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  const get = (flag: string): string | undefined => raw.get(flag);
  const root = get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  // The same CLI-side checks `agents bus inbox` runs before the read — a bad
  // enum, key, repo slug, time bound, cursor/limit integer or frame is a
  // usage error on both surfaces; the label, channel, topic, contains, job,
  // thread, in-reply-to, id and body-kind filters pass through raw so the
  // core read's own 'invalid' verdict decides them identically.
  const priorityRaw = get('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) return invalid();
  const kindRaw = get('--kind');
  if (kindRaw !== undefined && !(INBOX_KINDS as readonly string[]).includes(kindRaw)) return invalid();
  const resultRaw = get('--result');
  if (resultRaw !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultRaw)) return invalid();
  const keyRaw = get('--key');
  if (keyRaw !== undefined && parseClaimKey(keyRaw) === undefined) return invalid();
  const repoRaw = get('--repo');
  const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
  if (repoRaw !== undefined && repo === undefined) return invalid();
  const sinceRaw = get('--since');
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) return invalid();
  const beforeRaw = get('--before');
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) return invalid();
  const afterRaw = get('--after');
  const limitRaw = get('--limit');
  const integerOk = (value: string | undefined): boolean =>
    value === undefined || (/^[0-9]{1,16}$/.test(value) && Number.isSafeInteger(Number(value)));
  if (!integerOk(afterRaw) || !integerOk(limitRaw)) return invalid();
  const frameRaw = get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  // The agent operand falls back to PHM_AGENT_ID — the same self-default the
  // agents bus inbox read applies; with neither, the read has no addressee.
  const target = agent ?? (process.env['PHM_AGENT_ID'] || undefined);
  if (target === undefined) return invalid();
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  const page = readAgentInbox(target, {
    after: afterRaw === undefined ? undefined : Number(afterRaw),
    limit: limitRaw === undefined ? undefined : Number(limitRaw),
    matched, thread: get('--thread'), from: get('--from'), excludeFrom: get('--exclude-from'),
    with: get('--with'), priority: priorityRaw as BusPriority | undefined,
    kind: kindRaw as InboxKind | undefined, job: get('--job'),
    since: since ?? undefined, before: before ?? undefined,
    channel: get('--channel'), topic: get('--topic'), contains: get('--contains'),
    inReplyTo: get('--in-reply-to'), id: get('--id'), bodyKind: get('--body-kind'),
    result: resultRaw as WorkResultOutcome | undefined, key: keyRaw,
    ...(repo === undefined ? {} : { repo }),
  }, options);
  if (page.status !== 'ok') {
    if (json) console.log(JSON.stringify(page));
    else console.log(`${page.status}: ${page.reason}`);
    return page.status === 'invalid' ? 2 : 1;
  }
  // --matched scans the whole store, so the core nextCursor is the store's
  // end — resuming there would skip unshown matches. The honest resume
  // point is the newest shown row's cursor (the same rule the agents bus
  // inbox read applies).
  const nextCursor = busPageResumeCursor(page);
  const shown = { ...page, nextCursor };
  const framed = frameRaw === undefined ? undefined : frameBusInbox(frameRaw as BusCli, page.messages);
  if (json) console.log(JSON.stringify(framed === undefined ? shown : { ...shown, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of formatBusInboxPage(shown, nextCursor)) console.log(line);
  return 0;
}
