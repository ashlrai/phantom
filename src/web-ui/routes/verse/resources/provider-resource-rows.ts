/**
 * Pure display model for the provider-grouped Resources rows. Every word the
 * row shows is decided here, against the RENDER clock, so a row whose source
 * stops refreshing turns stale on time without a server round trip.
 *
 * Wording rules (owner feedback, 4.0.x):
 *   - the headline is what is LEFT: "79% left", "$130 of $200 left";
 *   - reset and freshness are quiet secondary text: "resets in 2d 4h · updated 3m ago";
 *   - freshness is a dot, never a pill: live (inside its source's cadence),
 *     stale (a reading exists but is past it; the age goes in the tooltip),
 *     awaiting (no reading has ever arrived: a calm "Awaiting first reading",
 *     never an empty hatched bar);
 *   - status-only rows (no limit exists) read "Connected · verified · running"
 *     while their evidence is current, and "Last seen 3h ago" once it is not;
 *   - a budget row with no metered spend says the budget in words
 *     ("$500/week budget · draws on Claude Max") beside the shared meter.
 *   - Claude Duet is a meter row with its own metered dollar budget: "$438 of $500 left".
 */
import type {
  ProviderResourceRow, ProviderResourcesView, ResourceFreshness,
} from '../../../../core/resources/provider-resources-types.js';
import { ageInSeconds } from '../../../lib/relative-time.js';

export type MeterLevel = 'ok' | 'low' | 'out';

export interface ProviderRowView {
  id: string;
  brand: string;
  title: string;
  subtitle: string;
  kind: ProviderResourceRow['kind'];
  freshness: ResourceFreshness;
  /** 0–100 left; null = no bar (status row, or nothing read yet). */
  leftPercent: number | null;
  level: MeterLevel;
  /** The headline value beside the name. */
  value: string;
  /** What the bar itself says, for its accessible value ("79% left"); null without a bar. */
  meterText: string | null;
  /** Status rows: verified is true. */
  verified: boolean;
  /** Quiet secondary line: reset and freshness. */
  meta: string;
  /** Dot tooltip / accessible freshness words. */
  freshnessText: string;
  /** Hover detail lines. */
  detail: string[];
  /** Whole row, for the button's accessible name. */
  summary: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "Dec 20" in the viewer's local calendar. */
function dayLabel(ms: number): string {
  const date = new Date(ms);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** "in 45m", "in 2d 4h"; a date once it is a week or more away. */
export function untilText(at: string | null, nowMs: number): string | null {
  if (!at) return null;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return null;
  const left = ms - nowMs;
  if (left <= 0) return null;
  const minutes = Math.ceil(left / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `in ${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
  return dayLabel(ms);
}

/** "just now", "3m ago", "9h 22m ago"; null when the time is unknown or in the future. */
export function agoText(at: string | null, nowMs: number): string | null {
  if (!at) return null;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms > nowMs + 60_000) return null;
  const seconds = Math.max(0, Math.floor((nowMs - ms) / 1000));
  return seconds < 60 ? 'just now' : ageInSeconds(seconds);
}

function dollars(value: number): string {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 100) / 100;
  return `$${rounded.toLocaleString('en-US', { maximumFractionDigits: value >= 100 ? 0 : 2 })}`;
}

/** Re-evaluate the server's verdict against the render clock. */
export function freshnessNow(row: Pick<ProviderResourceRow, 'freshness' | 'staleAfter'>, nowMs: number): ResourceFreshness {
  if (row.freshness !== 'live') return row.freshness;
  return row.staleAfter !== null && nowMs <= Date.parse(row.staleAfter) ? 'live' : 'stale';
}

function levelOf(left: number): MeterLevel {
  return left <= 0 ? 'out' : left < 20 ? 'low' : 'ok';
}

function statusWords(row: ProviderResourceRow): string {
  const status = row.status;
  if (!status) return 'Status unknown';
  if (!status.connected) return 'Not connected';
  const words = ['Connected'];
  if (status.verified === true) words.push('verified');
  else if (status.verified === false) words.push('check failed');
  words.push(status.running ? status.activeJobs !== null && status.activeJobs > 0 ? `${status.activeJobs} running` : 'running' : 'idle');
  return words.join(' · ');
}

export function providerRowView(row: ProviderResourceRow, nowMs: number): ProviderRowView {
  const freshness = freshnessNow(row, nowMs);
  const ago = agoText(row.observedAt, nowMs);
  const freshnessText = freshness === 'live'
    ? `Live · updated ${ago ?? 'just now'}`
    : freshness === 'stale'
      ? `Stale · last reading ${ago ?? 'at an unknown time'}`
      : 'Awaiting first reading';
  const budget = row.budget ?? null;
  // A metered budget becomes its own dollar bar; an unmetered one keeps the shared limit's bar.
  const spent = budget && budget.spentUsd !== null && budget.weeklyUsd > 0 ? budget.spentUsd : null;
  const meter = row.kind === 'status' ? null
    : budget && spent !== null ? { unit: 'usd' as const, leftPercent: (budget.weeklyUsd - spent) / budget.weeklyUsd * 100, remaining: Math.max(0, budget.weeklyUsd - spent), limit: budget.weeklyUsd }
      : row.meter;
  const leftPercent = meter ? Math.min(100, Math.max(0, meter.leftPercent)) : null;
  const meterText = !meter ? null
    : meter.unit === 'usd' && meter.remaining !== null && meter.limit !== null ? `${dollars(meter.remaining)} of ${dollars(meter.limit)} left`
      : `${Math.round(leftPercent!)}% left`;

  let value: string;
  // No status reading yet is not "Not connected": say what is true. Evidence
  // past its window no longer proves "running": say when it was last seen.
  if (row.kind === 'status') value = freshness === 'awaiting' ? 'Awaiting first reading' : freshness === 'stale' && ago ? `Last seen ${ago}` : statusWords(row);
  else if (budget && spent === null && row.kind === 'shared') value = `${dollars(budget.weeklyUsd)}/week budget · ${row.sharesWith === 'anthropic:claude-max' ? 'draws on Claude Max' : 'shared limit'}`;
  else if (!meter) value = 'Awaiting first reading';
  else value = meterText!;
  if (row.kind === 'shared' && meter && !budget) value = `${value} · shared`;

  const parts: string[] = [];
  const reset = untilText(row.resetsAt, nowMs);
  const expires = untilText(row.expiresAt, nowMs);
  if (meter && reset) parts.push(`resets ${reset}`);
  else if (meter && expires) parts.push(`expires ${expires}`);
  if (row.kind === 'status' && freshness === 'stale' && ago) { /* the headline already says when */ }
  else if (freshness === 'live' || freshness === 'stale') parts.push(`updated ${ago ?? 'at an unknown time'}`);
  else if (row.kind !== 'status' && meter === null) parts.push(row.subtitle);
  const meta = parts.join(' · ');

  const detail = [
    row.subtitle,
    freshnessText,
    ...(budget && spent === null && row.kind === 'shared' && meterText ? [`Shared limit: ${meterText}`] : []),
    ...(reset ? [`Resets ${reset}${row.resetsAt ? ` (${new Date(row.resetsAt).toLocaleString()})` : ''}`] : []),
    ...(expires ? [`Expires ${expires}${row.expiresAt ? ` (${new Date(row.expiresAt).toLocaleString()})` : ''}`] : []),
    ...(row.note ? [row.note] : []),
    ...(row.source ? [`Source: ${row.source}`] : []),
  ];
  return {
    id: row.id, brand: row.brand, title: row.title, subtitle: row.subtitle, kind: row.kind, freshness,
    leftPercent, level: leftPercent === null ? 'ok' : levelOf(leftPercent),
    value, meterText, verified: row.status?.verified === true && row.status.connected && freshness === 'live', meta, freshnessText, detail,
    summary: `${row.title}, ${row.subtitle}: ${value}. ${freshnessText}${reset ? `, resets ${reset}` : ''}.`,
  };
}

export interface ProviderGroupView { id: string; label: string; brand: string; rows: ProviderRowView[] }

export function providerGroupViews(view: ProviderResourcesView | null | undefined, nowMs: number): ProviderGroupView[] {
  if (!view) return [];
  return view.providers.map(group => ({
    id: group.id, label: group.label, brand: group.brand, rows: group.rows.map(row => providerRowView(row, nowMs)),
  })).filter(group => group.rows.length > 0);
}

/** The earliest future instant at which any row's freshness flips, so the clock can wake exactly then. */
export function nextFreshnessFlip(view: ProviderResourcesView | null | undefined, nowMs: number): number | null {
  if (!view) return null;
  let next = Number.POSITIVE_INFINITY;
  for (const group of view.providers) for (const row of group.rows) {
    if (row.freshness !== 'live' || row.staleAfter === null) continue;
    const at = Date.parse(row.staleAfter);
    if (Number.isFinite(at) && at > nowMs) next = Math.min(next, at);
  }
  return Number.isFinite(next) ? next : null;
}
