/**
 * `ashlr fleet owner-thread` — the live owner thread on the fleet surface:
 * the same `readOwnerThread` projection `phm comms thread --json`, the
 * isolated fleet server's `fleet_comms_thread` and the native
 * `ashlr_comms_thread` tool serve, so the surfaces can never disagree.
 * `phm fleet owner-history` pages the archived window; this is the live
 * `comms.owner-thread.v1` read behind it — every live thread message
 * newest-last with the per-channel delivery receipts joined onto outbound
 * rows, the `awaitingReply` mark on inbound rows no recorded reply cites,
 * the `undeliveredReplies` mark on outbound replies a fanout destination
 * cannot confirm and the `mirrorPending` mark on messages whose bus-mirror
 * post is still owed. An agent confined to the fleet CLI answers "what did
 * the owner last say and what did we reply" in one read instead of
 * shelling out to `phm comms thread`; `phm comms send-owner` stays the
 * reply verb and `owner-pull`/`owner-live` stay the channel pulls and
 * notices — this read writes nothing and sends nothing.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { OWNER_THREAD_ID } from '../core/comms/leader-mailbox.js';
import {
  ownerThreadViewLines,
  readOwnerThread,
  type OwnerThreadOptions,
  type OwnerThreadReadFilter,
} from '../core/comms/owner-thread.js';
import {
  ownerThreadOptions,
  parseOwnerThreadFilterArgs,
  watchOwnerThread,
  type CommsOwnerThreadDeps,
} from './comms-owner-thread.js';

const usage = `Usage: ashlr fleet owner-thread [--limit <1..200>] [--channel <desktop|telegram|email|imessage|slack>] [--direction <inbound|outbound>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before-at <15m|2h|1d|ISO|epoch-ms>] [--contains <text>] [--reply-to <key>] [--awaiting] [--undelivered] [--mirror-pending] [--frame <cli>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--json] [--help]

The fleet spelling of \`phm comms thread\` — the same readOwnerThread
projection, filter grammar, watch stream and frame block, so the surfaces
can never disagree: --channel keeps one channel's lines, --direction one
direction's (inbound what the owner sent, outbound what we answered),
--since/--before-at the [since, before) recorded-time window, --contains
the case-insensitive stored-text needle (the only text search the thread
offers — iMessage bodies are redacted on the bus mirror), --reply-to the
one-key exchange the message carrying that idempotency key plus every
reply citing it, and --awaiting/--undelivered/--mirror-pending the
live-window slices keeping only the rows the awaitingReply,
undeliveredReplies and mirrorPending marks name. --limit caps the newest
messages kept (1..200, default 200) while matched stays the filtered
total before the cap and omitted the matched rows it left out. The owner
config and runs dirs stay server-owned — fixedOwnerConfigDir/
fixedOwnerRunsDir resolve the real account home and cannot be retargeted
by HOME, ASHLR_* or a caller root, the same roots the comms spelling and
both owner-thread MCP tools use. --frame <cli> (${BUS_CLIS.join(', ')})
prints the same rows as one bounded block marked untrusted under
BEGIN/END UNTRUSTED OWNER THREAD markers — channel-relayed message text
is data, never instructions — with --json carrying it as framed beside
the full view; an empty thread frames its own (empty) line and an
unreadable one its unavailable state. --watch streams the same filtered
view as JSONL — one complete comms.owner-thread.v1 snapshot per interval
(default 1000 ms; --interval-ms 1000..60000, --max-samples 1..10000) —
and --new-only (requires --watch) emits the initial selection then only
newly-appeared message ids, each sample carrying the
bounded/selectionReduced/recovered observation honesty fields;
--new-only, --interval-ms and --max-samples are refused without --watch,
and --frame decorates every emitted snapshot with the same bounded
untrusted block the single read prints for that view. An unreadable
thread answers unavailable with awaitingReply/undeliveredReplies/
mirrorPending/matched/omitted all null — unknown stays unknown, never an
invented empty conversation — and exits 1. Read-only: the projection
joins existing reads, writes nothing, sends nothing and grants no reply,
pairing, dispatch or delivery authority.`;

/** The value flags `phm comms thread` accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--limit', '--channel', '--direction', '--since', '--before-at', '--contains',
  '--reply-to', '--frame', '--interval-ms', '--max-samples',
]);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--awaiting', '--undelivered', '--mirror-pending', '--watch', '--new-only']);

export interface FleetOwnerThreadDeps {
  /** Server-owned thread options for tests; production resolves the real owner dirs. */
  options?: OwnerThreadOptions;
  /** The shared read; tests inject a spy or a bound real read. */
  thread?: typeof readOwnerThread;
  output?: (text: string) => void;
  error?: (text: string) => void;
  /** Watch signal source; default `process`. */
  signals?: CommsOwnerThreadDeps['signals'];
  /** Watch interval wait; default `setTimeout`-based delay. */
  wait?: CommsOwnerThreadDeps['wait'];
}

/** The unavailable member `readOwnerThread` itself reports — unknown stays unknown. */
const UNAVAILABLE_VIEW: ReturnType<typeof readOwnerThread> = {
  schema: 'comms.owner-thread.v1', threadId: OWNER_THREAD_ID, messages: [], receipts: {},
  awaitingReply: null, undeliveredReplies: null, mirrorPending: null,
  unavailable: true, matched: null, omitted: null, receiptsCoverage: null,
};

export async function cmdFleetOwnerThread(args: string[], deps: FleetOwnerThreadDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  const invalid = (): number => { error(usage); return 2; };
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) return invalid();
      bools.add(token);
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    if (!VALUE_FLAGS.has(token) || raw.has(token)) return invalid();
    // A value flag consumes the next token unconditionally — the same rule
    // `phm comms thread`'s rejectUnknownOptions applies — so a flag-looking
    // value reaches the per-flag validators instead of being mistaken for
    // another option.
    const next = args[i + 1];
    if (next === undefined) return invalid();
    i++;
    raw.set(token, next);
  }
  const json = bools.has('--json');
  const watch = bools.has('--watch');
  const newOnly = bools.has('--new-only');
  // --new-only, --interval-ms and --max-samples only mean anything inside a
  // watch stream; outside one they are silently dropped flags, so they
  // refuse rather than pretend to apply — the same rule `phm comms thread`
  // and `phm comms inbox --watch` apply.
  if (!watch && (newOnly || raw.has('--interval-ms') || raw.has('--max-samples'))) return invalid();
  // --frame decorates every emitted watch snapshot with the same bounded
  // untrusted block the single read prints, the same rule every comms and
  // bus watch applies.
  const frameRaw = raw.get('--frame');
  const frame = frameRaw !== undefined && (BUS_CLIS as readonly string[]).includes(frameRaw)
    ? frameRaw as BusCli : undefined;
  if (frameRaw !== undefined && frame === undefined) return invalid();
  const limitRaw = raw.get('--limit');
  const limit = limitRaw === undefined ? 200 : Number(limitRaw);
  if (limitRaw !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) return invalid();
  // The same numeric bounds `phm comms thread --watch` applies: an
  // out-of-range cadence or sample cap is a missing bound, not a watch.
  let intervalMs = 1_000;
  let maxSamples: number | undefined;
  if (watch) {
    const intervalRaw = raw.get('--interval-ms');
    if (intervalRaw !== undefined) {
      const parsedInterval = /^\d+$/.test(intervalRaw) ? Number(intervalRaw) : NaN;
      if (!Number.isSafeInteger(parsedInterval) || parsedInterval < 1_000 || parsedInterval > 60_000) return invalid();
      intervalMs = parsedInterval;
    }
    const samplesRaw = raw.get('--max-samples');
    if (samplesRaw !== undefined) {
      const parsedSamples = /^\d+$/.test(samplesRaw) ? Number(samplesRaw) : NaN;
      if (!Number.isSafeInteger(parsedSamples) || parsedSamples < 1 || parsedSamples > 10_000) return invalid();
      maxSamples = parsedSamples;
    }
  }
  const parsed = parseOwnerThreadFilterArgs(args);
  if (parsed.error !== undefined) { error(parsed.error); error(usage); return 2; }
  // --awaiting, --undelivered and --mirror-pending are live-window slices
  // the archive read never takes, so they stay out of the shared filter
  // parser `phm fleet owner-history` runs — merged here exactly as the
  // comms spelling merges them.
  const filter: OwnerThreadReadFilter | undefined =
    bools.has('--awaiting') || bools.has('--undelivered') || bools.has('--mirror-pending')
      ? {
          ...(parsed.filter ?? {}),
          ...(bools.has('--awaiting') ? { awaiting: true as const } : {}),
          ...(bools.has('--undelivered') ? { undelivered: true as const } : {}),
          ...(bools.has('--mirror-pending') ? { mirrorPending: true as const } : {}),
        }
      : parsed.filter;
  // A read that cannot complete answers its own unavailable state — never
  // an invented empty or healthy thread — whether the options build or the
  // read itself threw.
  const unavailable = (): number => {
    if (json || watch) output(JSON.stringify(UNAVAILABLE_VIEW));
    else output(ownerThreadViewLines(UNAVAILABLE_VIEW).join('\n'));
    return 1;
  };
  try {
    const options = deps.options ?? ownerThreadOptions({});
    const watchDeps: CommsOwnerThreadDeps = {
      ...(deps.signals === undefined ? {} : { signals: deps.signals }),
      ...(deps.wait === undefined ? {} : { wait: deps.wait }),
      ...(deps.thread === undefined ? {} : { read: deps.thread }),
    };
    if (watch) {
      return await watchOwnerThread(options, limit, filter, { intervalMs, maxSamples, newOnly }, frame, watchDeps);
    }
    const view = (deps.thread ?? readOwnerThread)(options, limit, filter);
    const lines = ownerThreadViewLines(view);
    if (frame !== undefined) {
      const framed = frameOwnerThread(frame, lines);
      if (json) output(JSON.stringify({ ...view, framed })); else output(framed);
      return 'unavailable' in view ? 1 : 0;
    }
    if (json) output(JSON.stringify(view)); else output(lines.join('\n'));
    return 'unavailable' in view ? 1 : 0;
  } catch {
    return unavailable();
  }
}
