import { validateBusEnvelope, type BusPriority } from '../core/fleet/bus-envelope.js';
import { type BusInboxOptions, scanBusInbox } from '../core/fleet/bus-inbox.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { BUS_THREAD_READ_LIMIT_MAX, readBusThread, validBusThreadFilters, type BusThreadFilters } from '../core/fleet/bus-thread-context.js';
import type { WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusThread } from '../core/agents/bus-cli-adapters.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet bus-thread --id <id> [--json] [--frame <cli>] [--to <ref>] [--from <ref>] [--exclude-from <ref>] [--with <ref>] [--channel <name>] [--topic <topic>] [--job <id>] [--priority P0..P3] [--thread <t>] [--in-reply-to <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claim-key>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--limit <1..${BUS_THREAD_READ_LIMIT_MAX}>]`;
interface Dependencies {
  scan?: typeof scanBusInbox;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

/** The value flags the shared bus-read filter set adds beside --id/--json; each takes exactly one value. */
const FILTER_VALUE_FLAGS = new Set(['--to', '--from', '--exclude-from', '--with', '--channel', '--topic', '--job', '--priority',
  '--thread', '--in-reply-to', '--body-kind', '--result', '--key', '--repo', '--since', '--before', '--contains']);
/** The string-valued filters and the BusThreadFilters field each flag fills. */
const STRING_FILTERS = { '--to': 'to', '--from': 'from', '--exclude-from': 'excludeFrom', '--with': 'with', '--channel': 'channel',
  '--topic': 'topic', '--job': 'job', '--thread': 'thread', '--in-reply-to': 'inReplyTo', '--body-kind': 'bodyKind',
  '--key': 'key', '--repo': 'repo', '--contains': 'contains' } as const;

export async function cmdFleetBusThread(args: string[], options: BusInboxOptions = {}, deps: Dependencies = {}): Promise<number> {
  const output = deps.output ?? (text => console.log(text));
  const error = deps.error ?? (text => console.error(text));
  const invalid = (): number => { error(`Invalid arguments. ${usage}`); return 2; };
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    output(`${usage}\nReads retained live local context only; --json rows carry the same held/holder/job/fromAgent live evidence the unified bus reads annotate. The store is read through the same tolerant snapshot scan every sibling bus view uses: a damaged retained row is skipped and counted in skipped (absent when the store is unreadable), so one bad row never hides the whole chain. The filter flags are the shared bus-read set — they narrow the projected chain members, never the inReplyTo walk, so rootFound/total/complete still describe the whole chain — total is the unfiltered member count, printed as "M of N" when filters hid members. --with keeps only the two-way exchange the --to agent and one peer name — one endpoint an agent-identity label, the other the peer's, in either direction, so a channel-addressed member's group: to is a room, never the peer — the same pairwise rule phm messages --agent --with, agents conversations --with, work mine --with and the v1 claim scan's --with apply; it replaces the --to addressed-to narrowing so both legs of the dialogue list, and it requires --to: with no addressed agent there is no exchange for the peer to pair with. --key keeps only members whose body declares a claim key overlapping that v2 claim key — a work.post body's claimKeys entry or a work.claim/work.release/work.result body's own claimKey under the same busBodyClaimKeyMatch/claimKeysOverlap verdict every other bus read's --key applies, a body declaring no key never matching and a value parseClaimKey rejects a usage error. --repo keeps only members whose body provably scopes to that owner/name repo — a work.post body's own repo slug equal case-insensitively, or any claim key the body declares repo-scoped to it (a repo:, path: or pr: key; a queue: key names no repo) — under the same busBodyRepoMatch verdict and busWorkFeedRepoKey normalization every other bus read's --repo applies, a body naming no repo never matching and a value outside the repo-slug grammar a usage error. --limit <1..${BUS_THREAD_READ_LIMIT_MAX}> keeps the first rows of the filtered cursor order and reports matched (the filtered total before the slice) and omitted (the members beyond the shown page) beside them, the same honest-truncation pair agents bus claim list --limit applies, so a capped read never passes a truncated slice off as the whole chain; without it every member returns and no counts are invented. --frame <cli> prints the same chain — the verdict header and every retained envelope — as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS THREAD markers, the same scrub, flattening and 32 KiB clip bound the unified agents bus thread --frame applies, so a host can hand a whole exchange to a CLI's next turn as data in a single block; --json carries it as framed beside the full projection. Routing labels are not authenticated identities.`);
    return 0;
  }
  let id: string | undefined, json = false, frame: BusCli | undefined, limit: number | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if ((arg === '--id' || arg.startsWith('--id=')) && id === undefined) {
      id = arg === '--id' ? args[++i] : arg.slice(5);
      if (!id || (arg === '--id' && id.startsWith('--'))) return invalid();
    } else if ((arg === '--limit' || arg.startsWith('--limit=')) && limit === undefined) {
      const value = arg === '--limit' ? args[++i] : arg.slice(8);
      if (value === undefined || (arg === '--limit' && value.startsWith('--')) ||
        !/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) ||
        Number(value) < 1 || Number(value) > BUS_THREAD_READ_LIMIT_MAX) return invalid();
      limit = Number(value);
    } else if ((arg === '--frame' || arg.startsWith('--frame=')) && frame === undefined) {
      const value = arg === '--frame' ? args[++i] : arg.slice(8);
      // The same --frame rule every agents bus read applies: one of the five
      // session CLIs, never a flag-looking or missing value.
      if (value === undefined || (arg === '--frame' && value.startsWith('--')) ||
        !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
      frame = value as BusCli;
    } else {
      const equal = arg.indexOf('=');
      const flag = equal > 0 ? arg.slice(0, equal) : arg;
      if (!FILTER_VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || (equal < 0 && value.startsWith('--'))) return invalid();
      raw.set(flag, value);
    }
  }
  if (!id || !validateBusEnvelope({ id, from: 'x', to: 'x', priority: 'P3', ttl: 1, body: null }).ok) return invalid();
  const filters: BusThreadFilters = {};
  for (const [flag, key] of Object.entries(STRING_FILTERS)) {
    const value = raw.get(flag);
    if (value !== undefined) filters[key] = value;
  }
  const priority = raw.get('--priority');
  if (priority !== undefined) filters.priority = priority as BusPriority;
  const outcome = raw.get('--result');
  if (outcome !== undefined) filters.result = outcome as WorkResultOutcome;
  for (const [flag, key] of [['--since', 'since'], ['--before', 'before']] as const) {
    const value = raw.get(flag);
    if (value === undefined) continue;
    const ms = parseSince(value);
    if (ms === null) return invalid();
    filters[key] = ms;
  }
  if (!validBusThreadFilters(filters)) return invalid();
  const result = readBusThread(id, { ...options, liveEvidence: true, filters,
    ...(limit === undefined ? {} : { limit }) }, deps.scan);
  const safe = (value: unknown): string => JSON.stringify(sanitizePublicJson(value)).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  // `total` is the unfiltered chain size: "M of N" when filters hid members,
  // the plain count otherwise, so a filtered read never reads as a small
  // chain. Under --limit the matched/omitted page note names the filtered
  // total before the slice and the members beyond the shown page — the
  // same honest-truncation pair agents bus claim list --limit reports.
  const count = result.total > result.messages.length
    ? `${result.messages.length} of ${result.total} messages`
    : `${result.messages.length} messages`;
  const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
  const lines = [
    `Bus thread ${safe(id)}: ${result.complete ? result.rootFound ? `${count}${pageNote}` : 'not found' : 'incomplete (source failure)'}; scanned through ${result.scannedThrough}.`,
    ...result.messages.map(row => `${row.cursor} ${safe(row.envelope)}`),
    ...((result.skipped ?? 0) > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
  ];
  const framed = frame === undefined ? undefined : frameBusThread(frame, lines);
  if (json) output(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed === undefined) for (const line of lines) output(line);
  else output(framed);
  return result.complete && result.rootFound ? 0 : 1;
}
