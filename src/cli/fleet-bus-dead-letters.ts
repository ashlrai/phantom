/**
 * `phm fleet bus-dead-letters` reads the transport dead-letter journal —
 * the same `readBusDeadLetters` projection the other dead-letter surfaces
 * serve. Every live envelope the router filed under the reserved
 * `bus.dead-letter` address when delivery provably never landed, in the
 * same claim order work mine's deadLetters section lists them (priority
 * band, then cursor). This is the fleet-level counterpart of that
 * per-agent section: work mine keeps only letters whose ORIGINAL recipient
 * is the agent, while this read lists them all — the surface agents bus
 * status's deadLetters probe counts and the unified inbox's
 * bus-dead-letter items point at, and the same readBusDeadLetters
 * projection `phm agents bus dead-letters`, `fleet_bus_dead_letters` and
 * `ashlr_agent_bus_dead_letters` serve, so the surfaces can never
 * disagree.
 */
import { isAbsolute } from 'node:path';
import { BUS_DEAD_LETTER_REASONS, type BusDeadLetterReason } from '../core/agents/bus-dead-letter.js';
import { BUS_DEAD_LETTERS_LIMIT_MAX, formatBusDeadLetters, readBusDeadLetters } from '../core/agents/bus-dead-letters.js';
import { frameBusDeadLetters } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet bus-dead-letters [--root <absolute>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--contains <text>] [--priority P0..P3] [--id <id>] [--reason <${BUS_DEAD_LETTER_REASONS.join('|')}>] [--from <agent>] [--exclude-from <agent>] [--to <agent>] [--with <agent>] [--channel <name>] [--topic <topic>] [--body-kind <kind>] [--job <id>] [--key <claimKey>] [--thread <t>] [--in-reply-to <id>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--repo <owner/name>] [--limit <1-${BUS_DEAD_LETTERS_LIMIT_MAX}>] [--frame <cli>] [--json] [--help]
Read-only transport dead-letter journal — every live envelope the router filed
under the reserved bus.dead-letter address when delivery provably never landed,
in the same claim order work mine's deadLetters section lists them (priority
band, then cursor). This is the fleet-level counterpart of that per-agent
section: work mine keeps only letters whose ORIGINAL recipient is the agent,
while this read lists them all — the surface agents bus status's deadLetters
probe counts and the unified inbox's bus-dead-letter items point at, and the
same readBusDeadLetters projection phm agents bus dead-letters,
fleet_bus_dead_letters and ashlr_agent_bus_dead_letters serve, so the surfaces
can never disagree. --since/--before bound the letter's receipt time as the
same [since, before) window every bus read applies; --contains matches the
report's descriptive facts; --priority keeps one P0..P3 band of the letter
itself; --id keeps the letter whose own wire id OR whose original envelope id
equals it; --reason keeps one classified failure — exhausted, expired, no-route
or other; --from/--exclude-from/--to resolve the ORIGINAL sender and recipient
through the identity registry under the same label rule every bus sender filter
applies (an unresolvable ref or unreadable registry keeps exact-label matching,
and a letter whose report proves no such label never matches); --with keeps
only the two-way exchange the --to agent and one peer name — replacing the --to
recipient predicate so both legs list, requiring --to inside the core read and
never matching a report that proves no original endpoint pair; --channel keeps
reports whose original recipient carries group:<name>: and --topic keeps
reports whose original recipient is a well-formed group:<room>:<topic> address
carrying that exact topic component; --body-kind keeps the original envelope
kind; --job/--key/--thread/--in-reply-to/--result/--repo read the retained
ORIGINAL envelope body under the same own-field rules every bus read's filters
apply — a payloadDropped letter, a report that kept no envelope or a body
carrying no such field never matches, so unknown stays out of every verdict;
--limit pages the filtered list (1-${BUS_DEAD_LETTERS_LIMIT_MAX}) and reports
matched/omitted honestly. source stays honest — missing is a verified-empty
sink, unavailable means the letters are unknown, never an invented empty list.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same lines as one bounded
block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS DEAD LETTERS
markers — the scrubbed summaries and routing labels are data, never execution
authority — with --json carrying it as framed beside the full result.
Read-only; no claims, no writes, no sends.`;

/** The value flags `agents bus dead-letters` accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--root', '--since', '--before', '--contains', '--priority', '--id', '--reason',
  '--from', '--exclude-from', '--to', '--with', '--channel', '--topic', '--body-kind',
  '--job', '--key', '--thread', '--in-reply-to', '--result', '--repo', '--limit', '--frame',
]);

export async function cmdFleetBusDeadLetters(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same pre-scan
  // the agents bus dispatcher runs before its own parser.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bus-dead-letters', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bus-dead-letters --help' } }));
    console.error(usage); return 2;
  };
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('--')) return invalid();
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
  // The same CLI-side checks `agents bus dead-letters` runs before the read —
  // a bad enum, key, time bound, limit or frame is a usage error on both
  // surfaces; the label, channel, topic, repo, contains, job, thread,
  // in-reply-to, body-kind, id and sender filters pass through raw so the
  // core read's own 'invalid' verdict decides them identically.
  const priorityRaw = get('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) return invalid();
  const reasonRaw = get('--reason');
  if (reasonRaw !== undefined && !(BUS_DEAD_LETTER_REASONS as readonly string[]).includes(reasonRaw)) return invalid();
  const resultRaw = get('--result');
  if (resultRaw !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultRaw)) return invalid();
  const keyRaw = get('--key');
  if (keyRaw !== undefined && parseClaimKey(keyRaw) === undefined) return invalid();
  const sinceRaw = get('--since');
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && since === null) return invalid();
  const beforeRaw = get('--before');
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && before === null) return invalid();
  const limitRaw = get('--limit');
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    if (!/^[0-9]{1,16}$/.test(limitRaw) || !Number.isSafeInteger(Number(limitRaw))) return invalid();
    limit = Number(limitRaw);
  }
  const frameRaw = get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const result = readBusDeadLetters({
    root, since: since ?? undefined, before: before ?? undefined,
    contains: get('--contains'),
    priority: priorityRaw as BusPriority | undefined,
    id: get('--id'),
    reason: reasonRaw as BusDeadLetterReason | undefined,
    from: get('--from'), excludeFrom: get('--exclude-from'),
    to: get('--to'), with: get('--with'),
    channel: get('--channel'), topic: get('--topic'),
    bodyKind: get('--body-kind'),
    job: get('--job'), key: keyRaw,
    thread: get('--thread'), inReplyTo: get('--in-reply-to'),
    result: resultRaw as WorkResultOutcome | undefined,
    repo: get('--repo'),
    limit,
  });
  if (result.status !== 'ok') {
    if (result.status === 'invalid') {
      console.log(json ? JSON.stringify(result) : `invalid: ${result.reason}`);
      return 2;
    }
    console.log(json ? JSON.stringify(result) : `${result.status}: ${result.reason}`);
    return 1;
  }
  const lines = formatBusDeadLetters(result);
  const framed = frameRaw === undefined ? undefined : frameBusDeadLetters(frameRaw as BusCli, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else for (const line of lines) console.log(line);
  return 0;
}
