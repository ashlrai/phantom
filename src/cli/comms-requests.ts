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
  pendingSendFailures,
  readCommsRequestsView,
  type CommsRequest,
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
carrying it as framed beside the view; --watch stays a stream and takes
no frame.`;

/** The `--kind`/`--id` value rule every label filter shares: a printable label, 1-128 chars. */
const LABEL = /^[\x21-\x7e]{1,128}$/;
const STATUSES = ['pending', 'sent', 'answered', 'expired'] as const;
const TYPES = ['question', 'approval', 'report'] as const;

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};

type Options = {
  now?: () => number;
  /** Test seams for `--watch`: the signal source and the interval sleep. */
  signals?: SignalSource;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
};

/** Human one-line description of an applied view filter, e.g. `status=sent type=question since=2026-11-07T11:45:00.000Z`. */
function describeQuery(query: CommsRequestsQuery | undefined): string {
  if (query === undefined) return '';
  return [
    ...(query.status === undefined ? [] : [`status=${query.status.join(',')}`]),
    ...(query.type === undefined ? [] : [`type=${query.type.join(',')}`]),
    ...(query.kind === undefined ? [] : [`kind=${query.kind}`]),
    ...(query.id === undefined ? [] : [`id=${query.id}`]),
    ...(query.sinceMs === undefined ? [] : [`since=${new Date(query.sinceMs).toISOString()}`]),
    ...(query.beforeMs === undefined ? [] : [`before=${new Date(query.beforeMs).toISOString()}`]),
    ...(query.contains === undefined ? [] : [`contains=${query.contains}`]),
  ].join(' ');
}

/** One ledger row as the scannable block the read prints: headline fields, then only the detail lines that carry real information. */
function requestLines(r: CommsRequest): string[] {
  const lines: string[] = [];
  const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim() : '';
  const id = typeof r.id === 'string' ? r.id.slice(0, 8) : '?';
  const createdAt = typeof r.createdAt === 'string' ? r.createdAt : 'unknown';
  const kind = typeof r.kind === 'string' && r.kind !== '' ? r.kind : '?';
  const type = typeof r.type === 'string' ? r.type : '?';
  const status = typeof r.status === 'string' ? r.status : '?';
  lines.push(`${createdAt}  ${status}  ${type}  ${kind}  ${id}  ${text === '' ? '(no text)' : text}`);
  const options = Array.isArray(r.options) ? r.options.filter((o): o is string => typeof o === 'string') : [];
  if (options.length > 0) lines.push(`         options: ${options.map((o, i) => `${i + 1}. ${o}`).join('  ')}`);
  if (typeof r.sentAt === 'string') lines.push(`         sent ${r.sentAt}`);
  // A pending request the transport keeps rejecting carries the live
  // sendFailures count `noteSendFailure` records — it is still queued, but
  // not merely waiting: each rejection counts toward the expiry budget, so
  // the count lists here (and in the unified inbox) rather than staying
  // visible only in --json. Resolved rows' counts are history and stay off.
  const sendFailures = pendingSendFailures(r);
  if (sendFailures > 0) {
    lines.push(`         send failed ${sendFailures} ${sendFailures === 1 ? 'time' : 'times'} — still pending, expires at the send-failure budget`);
  }
  if (r.status === 'answered') {
    const answer = typeof r.answerText === 'string' && r.answerText !== ''
      ? `"${r.answerText}"${typeof r.answerIndex === 'number' && r.answerIndex >= 0 ? ` (option ${r.answerIndex + 1})` : ''}`
      : typeof r.answerIndex === 'number' && r.answerIndex >= 0 ? `option ${r.answerIndex + 1}` : '(recorded)';
    lines.push(`         answer: ${answer}${typeof r.answeredAt === 'string' ? ` at ${r.answeredAt}` : ''}`);
  }
  if (r.status === 'expired') {
    lines.push(`         expired${typeof r.expiredAt === 'string' ? ` ${r.expiredAt}` : ''}${typeof r.expiredReason === 'string' && r.expiredReason !== '' ? ` — ${r.expiredReason}` : ''}`);
  }
  return lines;
}

/** The human view's lines: one block per request, then the matched summary and the store coverage notes — shared with the --frame read so the framed block and the plain read can never disagree. */
function viewLines(view: CommsRequestsView, query: CommsRequestsQuery | undefined): string[] {
  if (view.status === 'unavailable') {
    return ['requests store unavailable — the ledger could not be read'];
  }
  const lines = view.requests.flatMap(requestLines);
  const filter = describeQuery(query);
  const match = filter === '' ? '' : ` matching ${filter}`;
  if (view.matched === null || view.matched === 0) {
    lines.push(filter === '' ? 'No requests.' : `No requests${match}.`);
  } else {
    const shown = view.requests.length;
    lines.push(`${view.matched} request${view.matched === 1 ? '' : 's'}${match}${shown < view.matched ? ` — showing newest ${shown}` : ''}`);
  }
  // The store read's own coverage lines, the same phrasing `phm comms status`
  // uses: a windowed read saw only the newest tail and a skipped-row read
  // dropped damaged records, so every count below is a proven floor, never
  // the whole ledger passed off as fact.
  if (view.windowed === true) {
    lines.push('  coverage:          newest store tail only — older request records unobserved');
  }
  if ((view.skipped ?? 0) > 0) {
    lines.push(`  coverage:          ${view.skipped} damaged request record${view.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
  }
  return lines;
}

function printView(view: CommsRequestsView, query: CommsRequestsQuery | undefined): void {
  for (const line of viewLines(view, query)) console.log(line);
}

/** The JSON snapshot one read or one watch sample prints — the same object
 * either way, so a streamed page and a single --json read never disagree. */
function viewPayload(view: CommsRequestsView): Record<string, unknown> {
  return {
    schemaVersion: 1,
    status: view.status,
    matched: view.matched,
    limit: view.limit,
    truncated: view.matched !== null && view.matched > view.requests.length,
    // The store read's coverage: windowed means only the newest tail was
    // observed, skipped counts damaged rows dropped inside it — either way
    // matched and requests are a proven floor. Both stay absent on a clean
    // complete read, matching readCommsQueue's optional passthrough.
    ...(view.windowed === true ? { windowed: true } : {}),
    ...(view.skipped !== undefined ? { skipped: view.skipped } : {}),
    requests: view.requests,
  };
}

export async function cmdCommsRequests(args: string[], options: Options = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(HELP);
    return 0;
  }
  const now = options.now ?? Date.now;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the sibling comms read verbs follow: a
  // --json consumer gets the standard command envelope on stdout while
  // stderr keeps the refusal message and the full usage.
  const invalid = (message?: string): number => {
    if (args.includes('--json')) {
      console.log(JSON.stringify({ schemaVersion: 1, command: 'requests', readOnly: true,
        error: { code: 'usage',
          message: message === undefined ? HELP : `${message}\n${HELP}`,
          fix: 'Run: phm comms requests --help' } }));
    }
    if (message !== undefined) console.error(message);
    console.error(HELP);
    return 2;
  };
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
  // --frame renders one bounded page; --watch stays a stream like every
  // other comms and bus read's watch, which takes no frame.
  if (watch && frame !== undefined) {
    return invalid('--frame renders one bounded page; --watch stays a stream.');
  }
  const hasFilter = Object.keys(query).length > 0;
  const snapshot = (): CommsRequestsView => readCommsRequestsView(hasFilter ? query : undefined, limit);
  if (watch) {
    const controller = new AbortController();
    const signals = options.signals ?? process;
    const stop = (): void => controller.abort();
    signals.on('SIGINT', stop);
    signals.on('SIGTERM', stop);
    let lastUnavailable = false;
    try {
      for (let samples = 0; !controller.signal.aborted && (maxSamples === undefined || samples < maxSamples); samples++) {
        const view = snapshot();
        if (controller.signal.aborted) break;
        lastUnavailable = view.status === 'unavailable';
        console.log(JSON.stringify(viewPayload(view)));
        if (maxSamples !== undefined && samples + 1 >= maxSamples) break;
        try {
          await (options.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(intervalMs ?? 1_000, controller.signal);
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
  const applied = hasFilter ? query : undefined;
  if (frame !== undefined) {
    // The same lines the plain read prints, inside one bounded block marked
    // untrusted; --json carries it as framed beside the full view payload.
    const framed = frameCommsRequests(frame, viewLines(view, applied));
    if (json) {
      console.log(JSON.stringify({ ...viewPayload(view), framed }));
    } else {
      console.log(framed);
    }
    return view.status === 'unavailable' ? 1 : 0;
  }
  if (json) {
    console.log(JSON.stringify(viewPayload(view)));
  } else {
    printView(view, applied);
  }
  return view.status === 'unavailable' ? 1 : 0;
}
