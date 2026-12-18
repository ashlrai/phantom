/**
 * The small text, tally and timestamp helpers every *-backlog fold grew its
 * own copy of: secret-scrubbed field flattening, tally maps, ISO span/age
 * rendering and the read-state coverage note. One implementation keeps the
 * item text byte-identical across feeds — the wording is part of each feed's
 * contract with the prompts that consume it.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RouterOutcomeRead } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Secret-scrubbed single-line field text capped at `max`; non-strings render as '' . */
export function fieldText(value: unknown, max: number): string {
  return scrubSecrets(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** Single-line whitespace-collapsed text, no scrub: for values already sanitized. */
export function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

/** Increment `map`'s count for `key`. */
export function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** Epoch ms for a `YYYY-MM-DD` date plus `HH:MM:SS` UTC clock; NaN for malformed input. */
export function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

/** ` Recorded <first>.` or ` Recorded <first> through <last>.`; '' when either bound is non-finite. */
export function spanText(firstAtMs: number, lastAtMs: number): string {
  if (!Number.isFinite(firstAtMs) || !Number.isFinite(lastAtMs)) return '';
  const first = new Date(firstAtMs).toISOString();
  const last = new Date(lastAtMs).toISOString();
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
}

/** ` Recorded <firstSeen>.` or ` Recorded <firstSeen> through <lastSeen>.`; '' when either is null. */
export function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
}

/** Age rendered in hours (or days past 48h) with one decimal. */
export function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

/** The pass verdict: 'ok' only while no signal is raised. */
export function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

/** Integers render bare; fractions render to three decimals. */
export function round(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

/** `label=<rate>(<known> known)` or `label=unknown` when the rate never resolved. */
export function rateText(rate: number | null, known: number, label: string): string {
  return rate === null ? `${label}=unknown` : `${label}=${rate}(${known} known)`;
}

export interface UsageTally {
  /** Sanitized recorded text (a source, task or kind label). */
  text: string;
  count: number;
}

/** The top `max` entries of a text→count map, count-descending then text-ascending for a stable order. */
export function tallyOf(map: Map<string, number>, max: number): UsageTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

/** ` Coverage: <notes>.` suffix listing every partial read behind a tally; '' for a full read. */
export function coverageNote(truncated: boolean, invalidRows: number): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded tail dropped older rows, so every count is a lower bound');
  if (invalidRows > 0) notes.push(`${invalidRows} malformed or off-contract lines dropped`);
  return notes.length === 0 ? '' : ` ${notes.join('; ')}.`;
}

/** `rootDir` when a caller overrode it, else `~/.ashlr`. */
export function ashlrRoot(rootDir: string | undefined): string {
  if (rootDir !== undefined && rootDir.trim() !== '') return rootDir;
  return join(homedir(), '.ashlr');
}

/** ` Coverage: <notes>.` listing which outcome-ledger inputs were not fully read. */
export function coverageText(read: RouterOutcomeRead): string {
  const parts: string[] = [];
  if (read.spend_state !== 'read') parts.push(`the spend ledger is ${read.spend_state}, so cost_usd tallies are unrecorded`);
  if (read.merge_events_state !== 'read') parts.push(`the merge-events ledger is ${read.merge_events_state}, so merge-verdict tallies are unrecorded`);
  if (read.reward_state !== 'read') parts.push(`the reward-signal ledger is ${read.reward_state}, so reward-joined merge/cost evidence is unrecorded`);
  if (read.revert_ledger_state !== 'read') parts.push(`the revert-outcomes ledger is ${read.revert_ledger_state}, so scan-detected reverts are unrecorded`);
  if (read.authority_state !== 'read' && read.authority_state !== 'skipped') parts.push(`the authority ledger is ${read.authority_state}, so authority-joined reverts are unrecorded`);
  return parts.length === 0 ? '' : ` Coverage: ${parts.join('; ')}.`;
}
