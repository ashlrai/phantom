/**
 * `phm comms status --json`, `phm comms thread --json`, and `phm comms send-owner --json`.
 * Status and thread are reads. send-owner writes only to the configured owner.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { rejectUnknownOptions } from './args.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from '../core/comms/owner-channel.js';
import { liveOwnerTransports } from '../core/comms/owner-live-transport.js';
import { OWNER_CHANNELS, isOwnerChannel } from '../core/comms/leader-mailbox.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import {
  OWNER_THREAD_CONTAINS_MAX,
  isOwnerThreadKey,
  readOwnerCommsStatus,
  readOwnerThread,
  sendOwnerHello,
  sendOwnerReply,
  type OwnerThreadMessage,
  type OwnerThreadOptions,
  type OwnerThreadReadFilter,
  type OwnerThreadReceipts,
} from '../core/comms/owner-thread.js';
import type { DeliveryReceiptCoverage } from '../core/leader/delivery-receipts.js';

const THREAD_USAGE = 'usage: phm comms thread [--limit <1..200>] [--channel <desktop|telegram|email|imessage|slack>] [--direction <inbound|outbound>] [--since <15m|2h|1d|ISO|epoch-ms>] [--before-at <15m|2h|1d|ISO|epoch-ms>] [--contains <text>] [--reply-to <key>] [--awaiting] [--undelivered] [--mirror-pending] [--frame <cli>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--json]';
const SEND_USAGE = 'usage: phm comms send-owner --text <message> [--reply-to <key>] [--idempotency-key <key>] [--json]';

const HELLO_USAGE = 'usage: phm comms owner hello [--json]';

function runsDir(): string {
  return fixedOwnerRunsDir();
}

function configDir(): string {
  return fixedOwnerConfigDir();
}

export function ownerThreadOptions(transports: OwnerThreadOptions['transports'] = liveOwnerTransports(loadOwnerThreadSettings(configDir()), runsDir())): OwnerThreadOptions {
  return {
    runsDir: runsDir(),
    settings: loadOwnerThreadSettings(configDir()),
    transports,
  };
}

/**
 * Parse the shared `--channel`/`--direction`/`--since`/`--before-at`/`--contains`/`--reply-to` slice
 * flags into the `OwnerThreadReadFilter` `phm comms thread` and
 * `phm fleet owner-history` both apply, so the live read and the archive
 * read can never disagree about what a flag means. Returns the filter to
 * pass through — absent when no flag was given — or `error`, the one-line
 * reason the args are invalid for the caller to print beside its own
 * usage. A repeated flag resolves to its first occurrence, exactly as the
 * inline parses always did; each caller keeps its own unknown-option and
 * duplicate-flag checks.
 */
export function parseOwnerThreadFilterArgs(args: string[]): { filter?: OwnerThreadReadFilter; error?: string } {
  const filter: OwnerThreadReadFilter = {};
  if (args.includes('--channel')) {
    const raw = args[args.indexOf('--channel') + 1];
    if (raw === undefined || !isOwnerChannel(raw)) {
      return { error: `--channel takes one of ${OWNER_CHANNELS.join(', ')}.` };
    }
    filter.channel = raw;
  }
  if (args.includes('--direction')) {
    const raw = args[args.indexOf('--direction') + 1];
    if (raw !== 'inbound' && raw !== 'outbound') {
      return { error: '--direction takes inbound or outbound.' };
    }
    filter.direction = raw;
  }
  if (args.includes('--since')) {
    const raw = args[args.indexOf('--since') + 1];
    const parsed = raw === undefined ? null : parseSince(raw);
    if (parsed === null) {
      return { error: '--since takes 15m, 2h, 1d, epoch ms or an ISO time.' };
    }
    filter.since = parsed;
  }
  if (args.includes('--before-at')) {
    const raw = args[args.indexOf('--before-at') + 1];
    const parsed = raw === undefined ? null : parseSince(raw);
    if (parsed === null) {
      return { error: '--before-at takes 15m, 2h, 1d, epoch ms or an ISO time.' };
    }
    filter.beforeAt = parsed;
  }
  if (args.includes('--contains')) {
    const raw = args[args.indexOf('--contains') + 1];
    // Free text, not a label: printable content of any kind is fine,
    // bounded like every other comms read's --contains; a flag-looking
    // or blank value is a missing needle, not a search.
    if (raw === undefined || raw.startsWith('--') || raw.trim() === '' || raw.length > OWNER_THREAD_CONTAINS_MAX) {
      return { error: `--contains takes a non-empty search text of at most ${OWNER_THREAD_CONTAINS_MAX} characters.` };
    }
    filter.contains = raw;
  }
  if (args.includes('--reply-to')) {
    const raw = args[args.indexOf('--reply-to') + 1];
    // The exchange key is an idempotency key, not free text: a flag-looking
    // or out-of-grammar value is a missing key, not an exchange nothing owns.
    if (raw === undefined || raw.startsWith('--') || !isOwnerThreadKey(raw)) {
      return { error: '--reply-to takes an owner-thread message key.' };
    }
    filter.replyTo = raw;
  }
  return { ...(Object.keys(filter).length === 0 ? {} : { filter }) };
}

function emit(json: boolean, value: unknown, text: string): void {
  console.log(json ? JSON.stringify(value) : text);
}

/** The view fields the human read and the --frame block render — the shape
 * both a `readOwnerThread` view and a `--new-only` watch snapshot satisfy,
 * so the framed lines can never disagree with the record they mark. */
interface OwnerThreadFrameView {
  messages: readonly OwnerThreadMessage[];
  receipts: OwnerThreadReceipts;
  awaitingReply: readonly string[] | null;
  undeliveredReplies: readonly string[] | null;
  mirrorPending: readonly string[] | null;
  matched: number | null;
  omitted: number | null;
  receiptsCoverage: DeliveryReceiptCoverage | null;
  unavailable?: true;
}

/** The display lines one owner-thread view renders — message rows with their
 * awaiting/undelivered/mirror marks and receipt states, the matched/omitted
 * footer and the partial-coverage note — shared by the single read and every
 * watch snapshot so the framed block and the plain view can never disagree. */
function ownerThreadViewLines(view: OwnerThreadFrameView): string[] {
  const awaiting = new Set(view.awaitingReply ?? []);
  const undelivered = new Set(view.undeliveredReplies ?? []);
  const mirrorPending = new Set(view.mirrorPending ?? []);
  const lines = view.messages.map(message => {
    const line = `${message.seq} ${message.at} ${message.channel} ${message.direction} ${message.text}`;
    const mirror = mirrorPending.has(message.id) ? ' [mirror pending]' : '';
    if (message.direction === 'inbound') return `${line}${awaiting.has(message.id) ? ' [awaiting reply]' : ''}${mirror}`;
    const marker = undelivered.has(message.id) ? ' [undelivered]' : '';
    const perChannel = view.receipts[message.id];
    if (!perChannel) return `${line}${marker}${mirror}`;
    const states = Object.entries(perChannel).sort(([a], [b]) => a.localeCompare(b))
      .map(([channel, receipt]) => `${channel}:${receipt.state}`);
    return `${line}${marker}${states.length ? ` [${states.join(' ')}]` : ''}${mirror}`;
  });
  // `matched`/`omitted` are the filtered total before the --limit cap and
  // the matched messages that cap left out — the same honest-truncation
  // footer every other paged bus and comms read prints, so a capped page
  // never passes a truncated slice off as the whole view. An unreadable
  // thread reports matched: null/omitted: null in --json and names its
  // own unavailable state, never an invented count.
  const footer = 'unavailable' in view ? null : `matched=${view.matched} omitted=${view.omitted}`;
  // The receipts join and the undelivered mark fold from the same bounded
  // delivery-receipts tail — when its coverage is partial a 'delivered'
  // receipt may sit outside the window, so the human read names the gap
  // the way `phm channels` names its own partial tail.
  const coverageNote = !('unavailable' in view) && view.receiptsCoverage !== null
    && (view.receiptsCoverage.truncated || view.receiptsCoverage.skipped > 0)
    ? 'note: delivery-receipts tail partial — receipt states and undelivered marks cover the retained window only' : null;
  const shown = 'unavailable' in view ? ['(owner thread unavailable)']
    : lines.length > 0 ? lines : ['(empty)'];
  return [...shown, ...(footer === null ? [] : [footer]), ...(coverageNote === null ? [] : [coverageNote])];
}

type WatchSignal = 'SIGINT' | 'SIGTERM';
type SignalSource = {
  on: (event: WatchSignal, listener: () => void) => unknown;
  off: (event: WatchSignal, listener: () => void) => unknown;
};

/** Test seams for `thread --watch`: the signal source and the interval sleep. */
export interface CommsOwnerThreadDeps {
  signals?: SignalSource;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

/**
 * `phm comms thread --watch`: stream the same `readOwnerThread` view the
 * single read serves as JSONL — one complete `comms.owner-thread.v1`
 * snapshot per interval, every view filter and `--limit` applied to each
 * sample, so an agent waiting on the owner's next message (or watching a
 * reply land) never polls. `--new-only` emits the initial selection, then
 * only messages whose `m<seq>` id was absent from the previous sample's
 * page — additions to the visible page, never a delivery cursor; under it
 * `messages` is the newly-appeared subset while `matched` still reports
 * the whole filtered view and `omitted` every matched message the sample
 * did not show (`matched` minus the fresh rows, so `matched` always equals
 * shown plus omitted), the receipt join and the awaiting/undelivered
 * marks cover only the shown rows, and each sample adds `observation`
 * {bounded, selectionReduced, recovered}: bounded is always true — the
 * live window rotates to archives and `--limit` caps the page —
 * selectionReduced marks message ids the previous sample showed that this
 * one does not (rotation or a changed filter; messages leaving is the
 * normal lifecycle, not loss) and recovered marks a sample where the
 * previous one reported the thread unavailable and this one reads again.
 * An unreadable thread emits its own `unavailable` snapshot rather than
 * an invented conversation, and a stream whose last sample was unavailable
 * exits 1. With --frame every emitted snapshot carries a `framed` field —
 * the same bounded BEGIN/END UNTRUSTED OWNER THREAD block the single read
 * prints for that view, built from the lines the record itself renders —
 * so the stream stays JSON-only and each record marks its own untrusted
 * text. Snapshots can repeat messages, are process-local observation,
 * not durable delivery, and SIGINT/SIGTERM stop the stream.
 */
async function watchOwnerThread(
  options: OwnerThreadOptions,
  limit: number,
  filter: OwnerThreadReadFilter | undefined,
  watch: { intervalMs: number; maxSamples?: number; newOnly: boolean },
  frame: BusCli | undefined,
  deps: CommsOwnerThreadDeps,
): Promise<number> {
  const controller = new AbortController();
  const signals = deps.signals ?? process;
  const stop = (): void => controller.abort();
  signals.on('SIGINT', stop);
  signals.on('SIGTERM', stop);
  let previousIds: Set<string> | undefined;
  let previousUnavailable = false;
  let lastUnavailable = false;
  try {
    for (let samples = 0; !controller.signal.aborted && (watch.maxSamples === undefined || samples < watch.maxSamples); samples++) {
      const view = readOwnerThread(options, limit, filter);
      if (controller.signal.aborted) break;
      lastUnavailable = 'unavailable' in view;
      if (watch.newOnly) {
        const currentIds = new Set(view.messages.map(message => message.id));
        const shown = previousIds;
        const fresh = shown === undefined ? view.messages : view.messages.filter(message => !shown.has(message.id));
        const freshIds = new Set(fresh.map(message => message.id));
        const observation = {
          bounded: true as const,
          selectionReduced: shown !== undefined && [...shown].some(id => !currentIds.has(id)),
          recovered: previousUnavailable && !lastUnavailable,
        };
        previousIds = currentIds;
        previousUnavailable = lastUnavailable;
        const record = {
          ...view,
          messages: fresh,
          receipts: Object.fromEntries(Object.entries(view.receipts).filter(([id]) => freshIds.has(id))),
          awaitingReply: view.awaitingReply === null ? null : view.awaitingReply.filter(id => freshIds.has(id)),
          undeliveredReplies: view.undeliveredReplies === null ? null : view.undeliveredReplies.filter(id => freshIds.has(id)),
          mirrorPending: view.mirrorPending === null ? null : view.mirrorPending.filter(id => freshIds.has(id)),
          // The fresh subset is what this sample shows, so omitted recounts
          // against it — matched minus the emitted rows — the same rule
          // `phm comms inbox --watch --new-only` applies; an unreadable
          // sample keeps the view's own null pair.
          omitted: view.matched === null ? null : Math.max(0, view.matched - fresh.length),
          observation,
        };
        console.log(JSON.stringify(frame === undefined ? record
          : { ...record, framed: frameOwnerThread(frame, ownerThreadViewLines(record)) }));
      } else {
        console.log(JSON.stringify(frame === undefined ? view
          : { ...view, framed: frameOwnerThread(frame, ownerThreadViewLines(view)) }));
      }
      if (watch.maxSamples !== undefined && samples + 1 >= watch.maxSamples) break;
      try {
        await (deps.wait ?? ((ms, signal) => delay(ms, undefined, { signal })))(watch.intervalMs, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      }
    }
    return lastUnavailable ? 1 : 0;
  } finally {
    signals.off('SIGINT', stop);
    signals.off('SIGTERM', stop);
  }
}

export async function cmdCommsOwnerStatus(json: boolean, options = ownerThreadOptions()): Promise<number> {
  const status = readOwnerCommsStatus(options);
  if (json) {
    console.log(JSON.stringify(status));
    return 0;
  }
  console.log(`owner thread: ${status.threadId} (messages: ${status.messages ?? 'unknown'})`);
  console.log(`kill: ${status.kill}  paused: ${status.paused}`);
  console.log(`awaiting reply: ${status.awaitingReply ?? 'unknown'}`);
  console.log(`undelivered replies: ${status.undeliveredReplies ?? 'unknown'}`);
  console.log(`pending bus mirrors: ${status.pendingMirrors ?? 'unknown'}`);
  console.log(`pending plan replies: ${status.pendingPlanReplies ?? 'unknown'}`);
  if (status.receiptsCoverage !== null && (status.receiptsCoverage.truncated || status.receiptsCoverage.skipped > 0)) {
    console.log('  note: delivery-receipts tail partial — the undelivered count may overstate proven gaps');
  }
  if (status.awaitingReply !== null && (status.archivesCoverage === null || status.archivesCoverage.skipped > 0)) {
    console.log('  note: owner-thread archives partial — the awaiting count covers the live window and readable archives only');
  }
  for (const adapter of status.adapters) {
    console.log(`  ${adapter.id}: ${adapter.enabled ? 'enabled' : 'disabled'} — ${adapter.reason}`);
    if (adapter.nextStep !== null) console.log(`    next: ${adapter.nextStep}`);
  }
  return 0;
}

export async function cmdCommsOwner(args: string[], options = ownerThreadOptions(), deps: CommsOwnerThreadDeps = {}): Promise<number> {
  const verb = args[0];
  if (verb === 'thread') {
    const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json', '--awaiting', '--undelivered', '--mirror-pending', '--watch', '--new-only'], values: ['--limit', '--channel', '--direction', '--since', '--before-at', '--contains', '--reply-to', '--frame', '--interval-ms', '--max-samples'] });
    if (bad) { console.error(bad.message); console.error(THREAD_USAGE); return 2; }
    const limitRaw = args[args.indexOf('--limit') + 1];
    const limit = args.includes('--limit') ? Number(limitRaw) : 200;
    if (args.includes('--limit') && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      console.error(THREAD_USAGE);
      return 2;
    }
    // The same --frame rule every bus and comms read applies: one of the
    // session CLIs; a missing or unknown value is a usage error, and the
    // first occurrence wins like every other flag on this read.
    const frameValue = args.includes('--frame') ? args[args.indexOf('--frame') + 1] : undefined;
    const frame = frameValue !== undefined && (BUS_CLIS as readonly string[]).includes(frameValue)
      ? frameValue as BusCli : undefined;
    if (args.includes('--frame') && frame === undefined) {
      console.error(THREAD_USAGE);
      return 2;
    }
    // --watch streams the view as JSONL snapshots — the same rule every
    // comms and bus watch applies: --new-only/--interval-ms/--max-samples
    // tune the stream so they are refused without it, while --frame
    // decorates every emitted snapshot with the same bounded untrusted
    // block the single read prints. The bounds are the ones
    // `phm comms inbox --watch` publishes.
    const watch = args.includes('--watch');
    const newOnly = args.includes('--new-only');
    if (!watch && (newOnly || args.includes('--interval-ms') || args.includes('--max-samples'))) {
      console.error(THREAD_USAGE);
      return 2;
    }
    let intervalMs = 1_000;
    let maxSamples: number | undefined;
    if (watch) {
      if (args.includes('--interval-ms')) {
        const raw = args[args.indexOf('--interval-ms') + 1]!;
        const parsedInterval = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(parsedInterval) || parsedInterval < 1_000 || parsedInterval > 60_000) {
          console.error(THREAD_USAGE);
          return 2;
        }
        intervalMs = parsedInterval;
      }
      if (args.includes('--max-samples')) {
        const raw = args[args.indexOf('--max-samples') + 1]!;
        const parsedSamples = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(parsedSamples) || parsedSamples < 1 || parsedSamples > 10_000) {
          console.error(THREAD_USAGE);
          return 2;
        }
        maxSamples = parsedSamples;
      }
    }
    const parsed = parseOwnerThreadFilterArgs(args);
    if (parsed.error !== undefined) {
      console.error(parsed.error);
      console.error(THREAD_USAGE);
      return 2;
    }
    // --awaiting, --undelivered and --mirror-pending are live-window slices
    // the archive read never takes, so they stay out of the shared filter
    // parser `phm fleet owner-history` runs.
    const filter = args.includes('--awaiting') || args.includes('--undelivered') || args.includes('--mirror-pending')
      ? {
          ...(parsed.filter ?? {}),
          ...(args.includes('--awaiting') ? { awaiting: true as const } : {}),
          ...(args.includes('--undelivered') ? { undelivered: true as const } : {}),
          ...(args.includes('--mirror-pending') ? { mirrorPending: true as const } : {}),
        }
      : parsed.filter;
    if (watch) {
      return watchOwnerThread(options, limit, filter, { intervalMs, maxSamples, newOnly }, frame, deps);
    }
    const view = readOwnerThread(options, limit, filter);
    const json = args.includes('--json');
    const shown = ownerThreadViewLines(view);
    // --frame prints the same rows as one bounded block marked untrusted —
    // every line is channel-relayed text — with --json carrying it as
    // `framed` beside the full view. An unreadable thread frames its own
    // unavailable state, an empty one its '(empty)' line — never a bare
    // marker pair and never an unreadable store passed off as empty.
    if (frame !== undefined) {
      const framed = frameOwnerThread(frame, shown);
      emit(json, { ...view, framed }, framed);
      return 'unavailable' in view ? 1 : 0;
    }
    emit(json, view, shown.join('\n'));
    return 'unavailable' in view ? 1 : 0;
  }
  if (verb === 'send-owner') {
    const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json'], values: ['--text', '--reply-to', '--idempotency-key'] });
    if (bad) { console.error(bad.message); console.error(SEND_USAGE); return 2; }
    const text = args[args.indexOf('--text') + 1];
    if (!args.includes('--text') || !text || text.startsWith('--')) {
      console.error(SEND_USAGE);
      return 2;
    }
    const replyTo = args.includes('--reply-to') ? args[args.indexOf('--reply-to') + 1] : undefined;
    const idempotencyKey = args.includes('--idempotency-key') ? args[args.indexOf('--idempotency-key') + 1] : undefined;
    const result = await sendOwnerReply({ text, ...(replyTo ? { replyTo } : {}), ...(idempotencyKey ? { idempotencyKey } : {}) }, options);
    const json = args.includes('--json');
    emit(json, result, `${result.status}${result.reason ? `: ${result.reason}` : ''}`);
    return result.status === 'sent' || result.status === 'duplicate' || result.status === 'partial' ? 0 : 1;
  }
  if (verb === 'hello') {
    const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json'] });
    if (bad) { console.error(bad.message); console.error(HELLO_USAGE); return 2; }
    const result = await sendOwnerHello(options);
    const lines = result.deliveries.map(row => `${row.channel}: ${
      row.status === 'sent' ? 'sent' : row.status === 'duplicate' ? 'already sent' : `skipped (${row.reason})`}`);
    emit(args.includes('--json'), result, lines.join('\n') || result.status);
    return result.status === 'sent' || result.status === 'duplicate' || result.status === 'partial' ? 0 : 1;
  }
  console.error(THREAD_USAGE);
  console.error(SEND_USAGE);
  console.error(HELLO_USAGE);
  return 2;
}
