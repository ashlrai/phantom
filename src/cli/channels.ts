/**
 * `phm channels` — one obvious path to bring a channel up or check it.
 *
 * Subcommands:
 *   (none) [--json]                            One row per channel: connected, not
 *                                              set up, failing or unknown; last
 *                                              inbound/outbound, 24 h messages,
 *                                              queued outbound, verified senders,
 *                                              masked address and the one next
 *                                              step. Schema phantom.channels.v1.
 *   add telegram <chat-id>                     Write comms.telegram config. The bot
 *                                              token stays in existing custody —
 *                                              TELEGRAM_BOT_TOKEN or
 *                                              comms.telegram.botToken — and is
 *                                              never accepted or printed here.
 *   add email <inboxDir> --from <a> [...]      Write queue/email-drop.json. The
 *                                              pairing secret stays in
 *                                              PHANTOM_OPERATOR_SECRET or
 *                                              ~/.ashlr/comms/operator-secret.
 *   add mobile|cli|desktop|page                No config to write — prints the
 *                                              built-in/gateway path instead.
 *   status [--json]                            Per-channel rollup: configured,
 *                                              credential custody, pairing, inbox
 *                                              counts, pending outbound. Counts
 *                                              are measured; 'unknown' when a
 *                                              source cannot be read.
 *
 * `add` is configuration only: it starts no transport, pairs nothing, and never
 * prints a secret value. Exit codes: 0 success, 1 error, 2 bad usage.
 */
import {
  addChannel,
  buildChannelsStatus,
  type ChannelAddInput,
  type ChannelAddResult,
  type ChannelStatusRow,
} from '../core/fleet/channels.js';
import { readChannelsOverview, CHANNELS_OVERVIEW_SCHEMA, type ChannelOverviewState, type ChannelsReader } from '../core/fleet/channels-overview.js';
import { INBOUND_CHANNELS, type InboundChannel } from '../core/fleet/channel-envelope.js';
import { rejectUnknownOptions } from './args.js';

const USAGE = `usage: phm channels [--json]
       phm channels status [--json]
       phm channels add telegram <chat-id> [--json]
       phm channels add email <inboxDir> --from <address> [--from <address> ...] [--outbox <dir>] [--processed <dir>] [--json]
       phm channels add <mobile|cli|desktop|page> [--json]
       phm channels reply-state <request-id> [--frame <cli>] [--json]
       phm channels slack status [--json] [--frame <cli>]
       phm channels slack map [--topic <topic>] [--snapshot <file>] [--json]
       phm channels slack probe [--json]
       phm channels slack run --seconds <1-300> [--json]
       phm channels map|probe|run ...  (aliases for the Slack verbs)`;

function badUsage(message?: string): number {
  if (message) console.error(message);
  console.error(USAGE);
  return 2;
}

/** A refused read answers --json with the typed envelope its success payload
 * names — {schema, readOnly, error} or the {v: 1} family's {v, readOnly,
 * error} — so a parser never reads prose on stderr for the verdict. --json is
 * read off raw argv because the failing token can precede it; the usage text
 * still goes to stderr and the exit code stays 2. */
function refuseRead(args: string[], envelope: Record<string, unknown>, message: string): number {
  if (args.includes('--json')) console.log(JSON.stringify(envelope));
  return badUsage(message);
}

function cell(value: string | number | boolean | null | 'unknown'): string {
  if (value === null) return '-';
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return String(value);
}

function printStatusTable(rows: ChannelStatusRow[], inboxTailTruncated = false): void {
  const head = ['channel', 'ready', 'credential', 'paired', 'received', 'pending', 'last seen'];
  const body = rows.map((row) => [
    row.kind,
    cell(row.ready),
    row.credential,
    cell(row.paired),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.received !== 'unknown' && inboxTailTruncated ? `≥${row.received}` : cell(row.received),
    cell(row.pendingOutbound),
    cell(row.lastSeenAt),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i]!)).join(' ').trimEnd();
  console.log(line(head));
  for (const cols of body) console.log(line(cols));
  for (const row of rows) {
    if (row.next) console.log(`  ${row.kind}: ${row.next}`);
  }
}

function when(value: string | null | 'unknown', now: number): string {
  if (value === null) return 'never';
  if (value === 'unknown') return 'unknown';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return 'unknown';
  const mins = Math.max(0, Math.round((now - ms) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

const STATE_WORDS: Record<ChannelOverviewState, string> = {
  connected: 'connected', 'not-set-up': 'not set up', failing: 'failing', unknown: 'unknown',
};

/** `phm channels [--json]` — the overview; reader injectable for tests. */
export async function cmdChannelsOverview(args: string[], reader?: ChannelsReader): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return refuseRead(args, { schema: CHANNELS_OVERVIEW_SCHEMA, readOnly: true, error: bad.message }, bad.message);
  const overview = await readChannelsOverview(reader);
  if (args.includes('--json')) {
    console.log(JSON.stringify(overview, null, 2));
    return 0;
  }
  const now = Date.parse(overview.at);
  const head = ['channel', 'state', 'last in', 'last out', '24h', 'pending', 'verified', 'address'];
  const body = overview.channels.map((row) => [
    row.label,
    row.state === 'unknown' && row.reason ? `unknown: ${row.reason}` : STATE_WORDS[row.state],
    when(row.lastInboundAt, now),
    when(row.lastOutboundAt, now),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.messages24hFloor === true && typeof row.messages24h === 'number' ? `≥${row.messages24h}` : cell(row.messages24h),
    cell(row.pendingOutbound),
    row.verifiedSenders === null ? '-' : cell(row.verifiedSenders),
    row.address ?? '-',
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  console.log(line(head));
  for (const cols of body) console.log(line(cols));
  for (const row of overview.channels) {
    if (row.state === 'failing' && row.reason) console.log(`  ${row.label}: ${row.reason}`);
    if (row.next) console.log(`  ${row.label} next: ${row.next}`);
  }
  if (overview.channels.some((row) => row.lastOutboundReceiptsPartial === true)) {
    console.log('  note: delivery-receipts tail partial — last-out may understate the newest proven send');
  }
  return 0;
}

async function cmdStatus(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'] });
  if (bad) return refuseRead(args, { v: 1, readOnly: true, error: bad.message }, bad.message);
  const status = await buildChannelsStatus();
  if (args.includes('--json')) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  console.log(`inbox: ${status.inbox}  (${status.inboxTailTruncated === true ? 'bounded tail truncated — received counts are floors' : 'counts from the bounded inbox tail'})`);
  printStatusTable(status.channels, status.inboxTailTruncated === true);
  return 0;
}

async function cmdAdd(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, {
    flags: ['--json'],
    values: ['--from', '--outbox', '--processed'],
  });
  if (bad) return badUsage(bad.message);

  const kind = args[0];
  if (!kind || !(INBOUND_CHANNELS as readonly string[]).includes(kind)) {
    return badUsage(`add needs a channel kind: ${INBOUND_CHANNELS.join(', ')}`);
  }

  let json = false;
  const from: string[] = [];
  const positional: string[] = [];
  const input: ChannelAddInput = { from };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--from') from.push(args[++i] ?? '');
    else if (arg === '--outbox') input.outboxDir = args[++i];
    else if (arg === '--processed') input.processedDir = args[++i];
    else if (!arg.startsWith('-')) positional.push(arg);
    else return badUsage(`unexpected argument: ${arg}`);
  }

  if (kind === 'telegram') input.chatId = positional[0];
  if (kind === 'email') input.inboxDir = positional[0];
  if (positional.length > 1 || (positional.length === 1 && kind !== 'telegram' && kind !== 'email')) {
    return badUsage(`unexpected argument: ${positional[1] ?? positional[0]}`);
  }

  let result: ChannelAddResult;
  try {
    result = await addChannel(kind as InboundChannel, input);
  } catch (error) {
    console.error(`channels add ${kind} failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    const wrote = result.path ?? (result.changed.length > 0 ? '~/.ashlr/config.json' : null);
    console.log(wrote ? `${kind}: wrote ${wrote}` : `${kind}: nothing to write`);
    for (const key of result.changed) console.log(`  ${key}`);
    console.log(`  credential: ${result.credential}`);
    if (result.next) console.log(`  next: ${result.next}`);
  } else {
    console.error(result.reason ?? `channels add ${kind} failed`);
    return 2;
  }
  return result.ok ? 0 : 2;
}

export async function cmdChannels(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === undefined || sub === '--json') return cmdChannelsOverview(args);
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(USAGE);
    console.log('');
    console.log('  Config only. Credentials stay in their existing custody and are');
    console.log('  never printed; counts are real numbers or "unknown".');
    return 0;
  }
  if (sub === 'status') return cmdStatus(args.slice(1));
  if (sub === 'add') return cmdAdd(args.slice(1));
  if (sub === 'reply-state') return (await import('./channels-reply-state.js')).cmdChannelsReplyState(args.slice(1));
  if (sub === 'slack' || sub === 'map' || sub === 'probe' || sub === 'run') {
    const { cmdChannelsSlack } = await import('./channels-slack.js');
    return cmdChannelsSlack(sub === 'slack' ? args.slice(1) : args);
  }
  return badUsage(`unknown subcommand: ${sub}`);
}
