/**
 * `ashlr fleet mason-thread` — Mason's one thread across every channel on
 * the fleet surface: the same `readMasonThread` projection `phm mason
 * thread`, the Verse mason-thread API, `fleet_mason_thread` and
 * `ashlr_comms_mason_thread` serve, so the surfaces can never disagree.
 * `fleet owner-thread` reads only the live owner thread's message window
 * with per-channel delivery receipts; this read merges what the owner sent
 * on every channel — deduplicated into one item per request — with the
 * shared MASON-INBOX entries, the order trace's job links and the bus
 * reply state, so an agent confined to `ashlr fleet` answers "what did
 * Mason ask for across every channel and where does each stand"
 * (RECEIVED/ASSIGNED/RUNNING/BLOCKED/VERIFIED, UNKNOWN when no source
 * proves one) in one call without shelling out to `phm mason`. The flag
 * grammar is the identical `--since`/`--before`/`--channel`/`--direction`/
 * `--contains`/`--job`/`--frame`/`--json` set `phm mason thread` parses;
 * the owner runs dir, the fleet bus root and the owner config stay
 * server-owned fixed-home roots — `fixedOwnerRunsDir`/
 * `fixedOwnerConfigDir` resolve the real account home and cannot be
 * retargeted by HOME, ASHLR_* or a caller root, the same roots the comms
 * spelling and both mason-thread MCP tools use. Read-only: the projection
 * merges existing reads, writes nothing, sends nothing and grants no
 * reply, pairing, dispatch or delivery authority; a source that cannot be
 * read is named in `gaps`, never an invented empty or complete thread.
 */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from '../core/comms/owner-channel.js';
import { MASON_THREAD_CHANNEL, MASON_THREAD_JOB, masonThreadText, readMasonThread, type MasonThreadOptions } from '../core/comms/mason-thread.js';
import { OWNER_THREAD_CONTAINS_MAX } from '../core/comms/owner-thread.js';
import { parseSince } from '../core/fleet/agent-messages.js';

const usage = `Usage: ashlr fleet mason-thread [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--channel <name>] [--direction <inbound|outbound>] [--contains <text>] [--job <id>] [--frame <cli>] [--json] [--help]

The fleet spelling of \`phm mason thread\` — the same readMasonThread
projection, filter grammar, human lines and frame block, so the surfaces
can never disagree: Mason's requests deduplicated across every channel
into one item per request, each inbound item tagged with its reply state
(RECEIVED/ASSIGNED/RUNNING/BLOCKED/VERIFIED — UNKNOWN when no source
proves one, null on the leader's own replies) and its order-trace job
ids. --since keeps items at or after the cutoff (default 1d) and --before
keeps items strictly before its own cutoff — the exclusive ceiling
pairing with --since into the same [since, before) window every other
comms and bus read applies. --channel keeps only items with a sighting on
that channel — the item's own channel or any also_on entry, so a request
seen on two channels stays whole under either name. --direction keeps
inbound (what Mason sent) or outbound (the leader's replies). --contains
keeps only items whose clipped display text carries the needle as a
case-insensitive substring — the only text search the thread offers,
bounded by OWNER_THREAD_CONTAINS_MAX. --job keeps only items whose
order-trace job links name that id — the item's printed job_ids set, so
an item with no linked jobs never matches. --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded block marked untrusted under
BEGIN/END UNTRUSTED OWNER THREAD markers — every line is channel-relayed
text, data only and never execution authority — with --json carrying it
as framed beside the full thread. The owner runs dir, the fleet bus root
and the owner config stay server-owned fixed-home roots. An unreadable
source is named in gaps — never an invented empty or complete thread —
and the read writes nothing and sends nothing.`;

/** The value flags `phm mason thread` accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--since', '--before', '--channel', '--direction', '--contains', '--job', '--frame']);
const DEFAULT_SINCE = '1d';

export interface FleetMasonThreadDeps {
  /** Server-owned read options for tests; production resolves the real owner dirs. */
  overrides?: Partial<MasonThreadOptions>;
  /** The read clock parseSince and the projection share; default `Date.now()`. */
  now?: number;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetMasonThread(args: string[], deps: FleetMasonThreadDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const invalid = (): number => { error(usage); return 2; };
  const raw = new Map<string, string>();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    // The thread read takes no positional operand — a bare token is a
    // usage error, never a guessed channel or job id.
    if (!token.startsWith('-')) return invalid();
    if (!VALUE_FLAGS.has(token) || raw.has(token)) return invalid();
    // A value flag consumes the next token unconditionally — the same rule
    // `phm mason thread`'s rejectUnknownOptions applies — so a flag-looking
    // value reaches the per-flag validators instead of being mistaken for
    // another option.
    const next = args[i + 1];
    if (next === undefined) return invalid();
    i++;
    raw.set(token, next);
  }
  const now = deps.now ?? Date.now();
  const sinceMs = parseSince(raw.get('--since') ?? DEFAULT_SINCE, now);
  if (sinceMs === null) { error('--since takes 15m, 2h, 1d, epoch ms or an ISO time.'); error(usage); return 2; }
  let beforeMs: number | undefined;
  const beforeRaw = raw.get('--before');
  if (beforeRaw !== undefined) {
    const parsed = parseSince(beforeRaw, now);
    if (parsed === null) { error('--before takes 15m, 2h, 1d, epoch ms or an ISO time.'); error(usage); return 2; }
    beforeMs = parsed;
  }
  const channelRaw = raw.get('--channel');
  let channel: string | undefined;
  if (channelRaw !== undefined) {
    if (!MASON_THREAD_CHANNEL.test(channelRaw)) { error('--channel takes a lowercase channel name (letters, digits, ".", "_" or "-").'); error(usage); return 2; }
    channel = channelRaw;
  }
  const directionRaw = raw.get('--direction');
  let direction: 'inbound' | 'outbound' | undefined;
  if (directionRaw !== undefined) {
    if (directionRaw !== 'inbound' && directionRaw !== 'outbound') { error('--direction takes inbound or outbound.'); error(usage); return 2; }
    direction = directionRaw;
  }
  const containsRaw = raw.get('--contains');
  let contains: string | undefined;
  if (containsRaw !== undefined) {
    // Same rule as `phm mason thread --contains`: free text, bounded; a
    // flag-looking or blank value is a missing needle, not a search.
    if (containsRaw.startsWith('--') || containsRaw.trim() === '' || containsRaw.length > OWNER_THREAD_CONTAINS_MAX) {
      error(`--contains takes a non-empty search text of at most ${OWNER_THREAD_CONTAINS_MAX} characters.`); error(usage); return 2;
    }
    contains = containsRaw;
  }
  const jobRaw = raw.get('--job');
  let job: string | undefined;
  if (jobRaw !== undefined) {
    // A flag-looking or over-long value is a missing id, not a filter —
    // the same bounded-token rule every `agents bus … --job` read applies.
    if (jobRaw.startsWith('--') || !MASON_THREAD_JOB.test(jobRaw)) {
      error('--job takes a job id (1-128 printable characters, no spaces).'); error(usage); return 2;
    }
    job = jobRaw;
  }
  // The same --frame rule `phm mason thread` applies: one of the session
  // CLIs; a missing or unknown value is a usage error.
  const frameRaw = raw.get('--frame');
  const frame = frameRaw !== undefined && (BUS_CLIS as readonly string[]).includes(frameRaw)
    ? frameRaw as BusCli : undefined;
  if (frameRaw !== undefined && frame === undefined) {
    error('--frame takes one of: claude, codex, devin, cursor, grok.');
    error(usage);
    return 2;
  }
  const runsDir = fixedOwnerRunsDir();
  const thread = await readMasonThread({
    runsDir, busRoot: join(ashlrHome(), 'fleet'), sinceMs, now,
    ...(beforeMs === undefined ? {} : { beforeMs }),
    ...(channel === undefined ? {} : { channel }),
    ...(direction === undefined ? {} : { direction }),
    ...(contains === undefined ? {} : { contains }),
    ...(job === undefined ? {} : { job }),
    owner: { runsDir, settings: loadOwnerThreadSettings(fixedOwnerConfigDir()) },
    ...deps.overrides,
  });
  // --frame prints the same lines as one bounded block marked untrusted —
  // every line is channel-relayed text — with --json carrying it as
  // `framed` beside the full thread, the same discipline `phm mason
  // thread` applies under the shared OWNER THREAD markers.
  if (frame !== undefined) {
    const framed = frameOwnerThread(frame, masonThreadText(thread).split('\n'));
    output(json ? JSON.stringify({ ...thread, framed }) : framed);
    return 0;
  }
  output(json ? JSON.stringify(thread) : masonThreadText(thread));
  return 0;
}
