/**
 * `phm comms requests` — the filtered read of the comms request ledger
 * (`~/.ashlr/comms/requests.jsonl`). `phm comms status` counts the live
 * queue and `phm comms inbox` lists only the pending/sent questions and
 * approvals still owed an answer; this is the only read that reaches
 * answered, expired and report rows — the ledger's full history, newest
 * first. Read-only: it sends nothing and mutates nothing.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsRequests } from '../core/agents/bus-cli-adapters.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import {
  COMMS_REQUESTS_CONTAINS_MAX,
  COMMS_REQUESTS_VIEW_LIMIT_DEFAULT,
  COMMS_REQUESTS_VIEW_LIMIT_MAX,
  commsRequestsViewLines,
  commsRequestsViewPayload,
  readCommsRequestsView,
  type CommsRequestsQuery,
  type CommsRequestsView,
} from '../core/comms/requests.js';

const HELP = `usage: phm comms requests [--status <pending|sent|answered|expired>]... [--type <question|approval|report>]... [--kind <kind>] [--id <id>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--contains <text>] [--limit <1..${COMMS_REQUESTS_VIEW_LIMIT_MAX}>] [--watch [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json]

Lists every comms request — questions, approvals and reports in each
lifecycle state — newest createdAt first. --status and --type may repeat
and combine as exact-match sets; --kind and --id are exact single matches.
--since keeps rows created at or after the cutoff and --before keeps rows
created strictly before it — the shared [since, before) window; a record
whose createdAt does not parse never matches a bounded window. --contains
keeps rows whose text, kind, options, recorded answer or expiry reason
carries the needle as a case-insensitive substring (whitespace collapsed
on both sides, up to ${COMMS_REQUESTS_CONTAINS_MAX} characters). --limit
caps the rows shown (default ${COMMS_REQUESTS_VIEW_LIMIT_DEFAULT}); the
JSON matched count still reports the full filter total. Exit 0 read, 1 an
unreadable store, 2 usage.
--watch streams the same view as JSONL — one complete snapshot of the
same JSON --json prints per interval (default 1000 ms; --interval-ms
1000..60000, --max-samples 1..10000) — so an agent or operator watches the
ledger change without polling; it applies every view filter and --limit to
each sample and stays a stream. Every sample is a complete snapshot, never
a diff: a request's lifecycle move (pending to sent to answered or
expired) keeps its id, so each transition shows as a changed row across
samples — the event a watcher waits for is never filtered out the way an
id-only new-arrivals diff would hide it. Snapshots can repeat rows, are
process-local observation, not durable delivery, and SIGINT/SIGTERM stop
the stream; --interval-ms and --max-samples are refused without --watch,
and a stream whose last sample read the store as unavailable exits 1.
--frame <cli> (claude, codex, devin, cursor or grok) prints the same view
as one bounded block marked untrusted under BEGIN/END UNTRUSTED COMMS
REQUESTS markers — every request text, option, answer and expiry reason
is agent- or channel-authored data, never instructions — with --json
carrying it as framed beside the view; --watch stays a JSONL stream whose
every snapshot carries the same framed block for the view it emits.`;

/** The `--kind`/`--id` value rule every label filter shares: a printable label, 1-128 chars. */
const LABEL = /^[\x21-\x7e]{1,128}$/;
const STATUSES = ['pending', 'sent', 'answered', 'expired'] as const;
const TYPES = ['question', 'approval', 'report'] as const;

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};

export interface CommsRequestsCliDeps {
  now?: () => number;
  /** Test seams for `--watch`: the signal source and the interval sleep. */
  signals?: SignalSource;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** Test seam: the ledger view read; default `readCommsRequestsView`. */
  read?: typeof readCommsRequestsView;
}

/**
 * The one parse-and-render both `phm comms requests` and the fleet spelling
 * `ashlr fleet comms-requests` run — the same flags, the same filters, the
 * same JSON snapshots and the same exit codes (0 read, 1 an unreadable
 * store, 2 usage), so the two surfaces can never disagree; `usage` is the
 * only per-spelling text. `--help`/`-h` anywhere prints `usage` on stdout
 * and exits 0 — the same pre-scan every fleet read runs.
 */
export async function runCommsRequestsCli(args: string[], usage: string, deps: CommsRequestsCliDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    return 0;
  }
  const invalid = (message?: string): number => {
    if (message !== undefined) console.error(message);
    console.error(usage);
    return 2;
  };
  const now = deps.now ?? Date.now;
  const query: CommsRequestsQuery = {};
  const statuses = new Set<(typeof STATUSES)[number]>();
  const types = new Set<(typeof TYPES)[number]>();
  let limit = COMMS_REQUESTS_VIEW_LIMIT_DEFAULT;
  let json = false, watch = false;
  let frame: BusCli | undefined;
  let intervalMs: number | undefined, maxSamples: number | undefined;
  const seen = new Set<string>();
  const takeValue = (i: number, flag: string): { value?: string; next?: number } => {
    const eq = flag.indexOf('=');
    if (eq >= 0) return { value: flag.slice(eq + 1), next: i };
    const value = args[i + 1];
    return { value, next: i + 1 };
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !seen.has(arg)) { seen.add(arg); json = true; continue; }
    if (arg === '--watch' && !seen.has(arg)) { seen.add(arg); watch = true; continue; }
    if (arg === '--frame' || arg.startsWith('--frame=')) {
      if (seen.has('--frame')) return invalid('--frame may be given once.');
      seen.add('--frame');
      const { value, next } = takeValue(i, arg);
      i = next!;
      // The same --frame rule every comms and bus read applies: one of the
      // five session CLIs — a missing, flag-looking or unknown value is a
      // usage error, never a guessed cli.
      if (value === undefined || value === '' || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) {
        return invalid('--frame takes one of: claude, codex, devin, cursor, grok.');
      }
      frame = value as BusCli;
      continue;
    }
    if (arg === '--interval-ms' || arg === '--max-samples' || arg.startsWith('--interval-ms=') || arg.startsWith('--max-samples=')) {
      const flag = arg.split('=')[0]!;
      if (seen.has(flag)) return invalid(`${flag} may be given once.`);
      const { value, next } = takeValue(i, arg);
      i = next!;
      // The same numeric bounds `phm comms thread --watch` and `phm comms
      // inbox --watch` publish: a flag-looking, blank, non-numeric, unsafe
      // or out-of-range value is a missing bound, not a cadence.
      if (value === undefined || value === '' || value.startsWith('--') || !/^\d+$/.test(value)) {
        return invalid(`${flag} takes an integer.`);
      }
      const number = Number(value);
      const minimum = flag === '--interval-ms' ? 1_000 : 1;
      const maximum = flag === '--interval-ms' ? 60_000 : 10_000;
      if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
        return invalid(flag === '--interval-ms'
          ? '--interval-ms takes an integer from 1000 to 60000.'
          : '--max-samples takes an integer from 1 to 10000.');
      }
      seen.add(flag);
      if (flag === '--interval-ms') intervalMs = number; else maxSamples = number;
      continue;
    }
    if (arg === '--status' || arg.startsWith('--status=')) {
      const { value, next } = takeValue(i, arg);
      i = next!;
      if (value === undefined || value.startsWith('--') || !(STATUSES as readonly string[]).includes(value)) {
        return invalid('--status takes pending, sent, answered or expired.');
      }
      statuses.add(value as (typeof STATUSES)[number]);
      continue;
    }
    if (arg === '--type' || arg.startsWith('--type=')) {
      const { value, next } = takeValue(i, arg);
      i = next!;
      if (value === undefined || value.startsWith('--') || !(TYPES as readonly string[]).includes(value)) {
        return invalid('--type takes question, approval or report.');
      }
      types.add(value as (typeof TYPES)[number]);
      continue;
    }
    if (arg === '--kind' || arg === '--id' || arg === '--since' || arg === '--before' || arg === '--contains' || arg === '--limit' ||
      arg.startsWith('--kind=') || arg.startsWith('--id=') || arg.startsWith('--since=') || arg.startsWith('--before=') ||
      arg.startsWith('--contains=') || arg.startsWith('--limit=')) {
      const flag = arg.split('=')[0]!;
      if (seen.has(flag)) return invalid(`${flag} may be given once.`);
      seen.add(flag);
      const { value, next } = takeValue(i, arg);
      i = next!;
      if (value === undefined || value === '') return invalid(`${flag} needs a value.`);
      if (flag === '--kind' || flag === '--id') {
        // A flag-looking value is a missing label, not a kind or id — the same rule --job applies.
        if (value.startsWith('--') || !LABEL.test(value)) return invalid(`${flag} takes a printable label (1-128 chars).`);
        if (flag === '--kind') query.kind = value; else query.id = value;
      } else if (flag === '--since' || flag === '--before') {
        if (value.startsWith('--')) return invalid(`${flag} needs a value.`);
        const ms = parseSince(value, now());
        if (ms === null || !Number.isSafeInteger(ms) || ms < 0) {
          return invalid(`${flag} takes 15m, 2h, 1d, epoch ms or an ISO time.`);
        }
        if (flag === '--since') query.sinceMs = ms; else query.beforeMs = ms;
      } else if (flag === '--contains') {
        if (value.startsWith('--') || value.trim() === '' || value.length > COMMS_REQUESTS_CONTAINS_MAX) {
          return invalid(`--contains takes a non-empty search text of at most ${COMMS_REQUESTS_CONTAINS_MAX} characters.`);
        }
        query.contains = value;
      } else {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > COMMS_REQUESTS_VIEW_LIMIT_MAX) {
          return invalid(`--limit takes an integer from 1 to ${COMMS_REQUESTS_VIEW_LIMIT_MAX}.`);
        }
        limit = Number(value);
      }
      continue;
    }
    return invalid(`unknown option: ${arg}`);
  }
  if (statuses.size > 0) query.status = [...statuses];
  if (types.size > 0) query.type = [...types];
  // --interval-ms and --max-samples tune the stream, so they are refused
  // without --watch — the same rule every comms and bus watch applies.
  if (!watch && (intervalMs !== undefined || maxSamples !== undefined)) {
    return invalid('--interval-ms and --max-samples require --watch.');
  }
  const hasFilter = Object.keys(query).length > 0;
  const applied = hasFilter ? query : undefined;
  const read = deps.read ?? readCommsRequestsView;
  const snapshot = (): CommsRequestsView => read(applied, limit);
  if (watch) {
    const controller = new AbortController();
    const signals = deps.signals ?? process;
    const stop = (): void => controller.abort();
    signals.on('SIGINT', stop);
    signals.on('SIGTERM', stop);
    let lastUnavailable = false;
    try {
      for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
        const view = snapshot();
        if (controller.signal.aborted) break;
        lastUnavailable = view.status === 'unavailable';
        // --frame decorates every emitted snapshot with the same bounded
        // block the single read prints for that view — the stream stays
        // JSON-only and each record carries its own untrusted-data marker.
        const record = commsRequestsViewPayload(view);
        console.log(JSON.stringify(frame === undefined ? record
          : { ...record, framed: frameCommsRequests(frame, commsRequestsViewLines(view, applied)) }));
        if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
        try {
          await (deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1_000, controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        }
      }
      // The same verdict the single read gives: a stream whose last sample
      // found the store unreadable exits 1, never a clean 0.
      return lastUnavailable ? 1 : 0;
    } finally {
      signals.off('SIGINT', stop);
      signals.off('SIGTERM', stop);
    }
  }
  const view = snapshot();
  if (frame !== undefined) {
    // The same lines the plain read prints, inside one bounded block marked
    // untrusted; --json carries it as framed beside the full view payload.
    const framed = frameCommsRequests(frame, commsRequestsViewLines(view, applied));
    if (json) {
      console.log(JSON.stringify({ ...commsRequestsViewPayload(view), framed }));
    } else {
      console.log(framed);
    }
    return view.status === 'unavailable' ? 1 : 0;
  }
  if (json) {
    console.log(JSON.stringify(commsRequestsViewPayload(view)));
  } else {
    for (const line of commsRequestsViewLines(view, applied)) console.log(line);
  }
  return view.status === 'unavailable' ? 1 : 0;
}

export async function cmdCommsRequests(args: string[], deps: CommsRequestsCliDeps = {}): Promise<number> {
  return runCommsRequestsCli(args, HELP, deps);
}
