/**
 * The shared human renderers for the two `phm channels` reads — the
 * `phantom.channels.v1` owner-reachability overview and the per-kind
 * `ChannelsStatus` rollup. `phm channels`, `phm channels status` and the
 * fleet spelling `ashlr fleet channels [status]` all print through these
 * one line producers, so the surfaces can never disagree about a row's
 * words, column order, floor markers or next-step lines. JSON spellings
 * print the projections verbatim — these helpers serve only the human
 * table.
 *
 * Honesty rules the tables keep verbatim: a count that is only a proven
 * floor reads "≥n" (never a complete total passed off as fact), an
 * unreadable source reads "unknown" (never a guessed zero), `null`
 * renders "-" and a channel with no next step prints none.
 */
import type { ChannelsStatus } from './channels.js';
import type {
  ChannelOverviewRow,
  ChannelOverviewState,
  ChannelsOverview,
} from './channels-schema.js';

function cell(value: string | number | boolean | null | 'unknown'): string {
  if (value === null) return '-';
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return String(value);
}

const STATE_WORDS: Record<ChannelOverviewState, string> = {
  connected: 'connected', 'not-set-up': 'not set up', failing: 'failing', unknown: 'unknown',
};

/** Relative-time cell for the overview's last-in/last-out columns. */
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

/** Pad columns to the widest cell per column and join with `gap`. */
function tableLines(head: string[], body: string[][], gap: string): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const line = (cols: string[]): string => cols.map((c, i) => c.padEnd(widths[i]!)).join(gap).trimEnd();
  return [line(head), ...body.map(line)];
}

/**
 * The `phm channels status` human read: the shared-inbox health header
 * (a truncated bounded tail marks every `received` a floor), the per-kind
 * table and each unready row's `kind: next` line — the same lines the
 * channels spelling has always printed.
 */
export function channelsStatusLines(status: ChannelsStatus): string[] {
  const head = ['channel', 'ready', 'credential', 'paired', 'received', 'pending', 'last seen'];
  const truncated = status.inboxTailTruncated === true;
  const body = status.channels.map((row) => [
    row.kind,
    cell(row.ready),
    row.credential,
    cell(row.paired),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.received !== 'unknown' && truncated ? `≥${row.received}` : cell(row.received),
    cell(row.pendingOutbound),
    cell(row.lastSeenAt),
  ]);
  const lines = [
    `inbox: ${status.inbox}  (${truncated ? 'bounded tail truncated — received counts are floors' : 'counts from the bounded inbox tail'})`,
    ...tableLines(head, body, ' '),
  ];
  for (const row of status.channels) {
    if (row.next) lines.push(`  ${row.kind}: ${row.next}`);
  }
  return lines;
}

function overviewRowCells(row: ChannelOverviewRow, now: number): string[] {
  return [
    row.label,
    row.state === 'unknown' && row.reason ? `unknown: ${row.reason}` : STATE_WORDS[row.state],
    when(row.lastInboundAt, now),
    when(row.lastOutboundAt, now),
    // A floor count reads "≥n" — never a complete total passed off as fact.
    row.messages24hFloor === true && typeof row.messages24h === 'number' ? `≥${row.messages24h}` : cell(row.messages24h),
    cell(row.pendingOutbound),
    row.verifiedSenders === null ? '-' : cell(row.verifiedSenders),
    row.address ?? '-',
  ];
}

/**
 * The `phm channels` overview human read: the state-sorted table (failing
 * first — the builder's order), each failing row's reason and every
 * unconnected row's `label next:` line, and the partial-delivery-receipts
 * note when any row's last-out rests on a truncated journal tail.
 */
export function channelsOverviewLines(overview: ChannelsOverview): string[] {
  const now = Date.parse(overview.at);
  const head = ['channel', 'state', 'last in', 'last out', '24h', 'pending', 'verified', 'address'];
  const lines = tableLines(head, overview.channels.map((row) => overviewRowCells(row, now)), '  ');
  for (const row of overview.channels) {
    if (row.state === 'failing' && row.reason) lines.push(`  ${row.label}: ${row.reason}`);
    if (row.next) lines.push(`  ${row.label} next: ${row.next}`);
  }
  if (overview.channels.some((row) => row.lastOutboundReceiptsPartial === true)) {
    lines.push('  note: delivery-receipts tail partial — last-out may understate the newest proven send');
  }
  return lines;
}
