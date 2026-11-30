/** Evidence-to-state rule for the Nov12 22:29 ET reporting contract: a work
 * item is RECEIVED, ASSIGNED, RUNNING, BLOCKED or VERIFIED only when
 * structured evidence says so. Free text ("routed", "dispatched") is never
 * evidence. Pure: no I/O, no clock (the caller passes `nowIso`). */
import { scrubSecrets } from '../util/scrub.js';

export type WorkItemState = 'RECEIVED' | 'ASSIGNED' | 'RUNNING' | 'BLOCKED' | 'VERIFIED';

/** Every state the classifier can report, for CLI/API/MCP argument checks. */
export const WORK_ITEM_STATES: readonly WorkItemState[] = ['RECEIVED', 'ASSIGNED', 'RUNNING', 'BLOCKED', 'VERIFIED'];

export interface WorkItemEvidence {
  id: string;
  receivedAt?: string;
  receivedSource?: string;
  owner?: string;
  claimReceipt?: string;
  runningEvidence?: { source: string; at: string };
  /** Cursor-selected bus outcome; absent for evidence without bus ordering. */
  terminalOutcome?: 'BLOCKED' | 'VERIFIED';
  blocker?: { dependency: string; source: string; at: string };
  verified?: { pr?: number; head?: string; tests?: string; artifact?: string; source: string; at: string };
}

export interface WorkItemClassification { state: WorkItemState; owner?: string; asOf: string; source: string; missing: string[] }

/** Running evidence older than this no longer proves the item is running. */
export const RUNNING_FRESH_MS = 30 * 60 * 1000;
/** Evidence stamped further ahead of `nowIso` than this is not trusted. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const stamped = (v: unknown): v is string => text(v) && !Number.isNaN(Date.parse(v));

export function classifyWorkItem(e: WorkItemEvidence, nowIso: string): WorkItemClassification {
  const now = Date.parse(nowIso);
  const received = stamped(e.receivedAt) ? Date.parse(e.receivedAt) : NaN;
  const afterReceipt = (at: string): boolean => Number.isNaN(received) || Date.parse(at) >= received;
  const current = (at: unknown): at is string => stamped(at) && afterReceipt(at) && Date.parse(at) - now <= FUTURE_SKEW_MS;
  const owner = text(e.owner) && text(e.claimReceipt) ? { owner: e.owner } : {};
  const v = e.verified;
  const b = e.blocker;
  const validBlocker = b && text(b.dependency) && b.dependency.trim().toLowerCase() !== 'unknown' && text(b.source) && current(b.at);
  if (e.terminalOutcome === 'BLOCKED' && validBlocker && b) {
    return { state: 'BLOCKED', ...owner, asOf: b.at, source: b.source, missing: [] };
  }
  if (v && text(v.source) && current(v.at)
    && ((typeof v.pr === 'number' && Number.isInteger(v.pr) && v.pr > 0 && text(v.head)) || text(v.tests) || text(v.artifact))) {
    return { state: 'VERIFIED', ...owner, asOf: v.at, source: v.source, missing: [] };
  }
  if (validBlocker && b) return { state: 'BLOCKED', ...owner, asOf: b.at, source: b.source, missing: [] };
  const r = e.runningEvidence;
  const hasRunning = !!r && text(r.source) && stamped(r.at);
  const age = hasRunning ? now - Date.parse(r.at) : NaN;
  if (text(e.owner) && text(e.claimReceipt) && hasRunning && afterReceipt(r.at) && age <= RUNNING_FRESH_MS && age >= -FUTURE_SKEW_MS) {
    return { state: 'RUNNING', ...owner, asOf: r.at, source: r.source, missing: [] };
  }

  const missing: string[] = [];
  if (!text(e.owner)) missing.push('named owner');
  if (!text(e.claimReceipt)) missing.push('durable claim receipt');
  const stale = hasRunning && !afterReceipt(r.at) ? ['running evidence at or after request']
    : hasRunning && (age > RUNNING_FRESH_MS || age < -FUTURE_SKEW_MS) ? ['fresh running evidence'] : [];
  const asOf = stamped(e.receivedAt) ? e.receivedAt : 'unknown';
  if (missing.length === 0) return { state: 'ASSIGNED', ...owner, asOf, source: `claim:${e.claimReceipt}`, missing: stale };
  return { state: 'RECEIVED', asOf, source: asOf === 'unknown' ? 'unknown' : e.receivedSource ?? 'receivedAt', missing: [...missing, ...stale] };
}

/** One scrubbed line, using the evidence's time rather than the read clock. */
export function formatWorkItemStatusLine(result: WorkItemClassification): string {
  const safe = (value: string): string => scrubSecrets(value).replace(/[\r\n\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  return [result.state, result.owner ?? 'owner unknown', `as of ${result.asOf}`, `source ${result.source}`,
    ...(result.missing.length ? [`missing: ${result.missing.map(safe).join(', ')}`] : [])].map(safe).join(' · ');
}
