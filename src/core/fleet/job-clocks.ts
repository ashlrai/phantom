/**
 * job-clocks.ts — six clocks per fleet job, the Freefall-style latency view.
 *
 * One fleet job runs queued → launched → lane ready → first model token →
 * worker finished → published → checks complete → merged (→ installed). The
 * six clocks are the gaps between those boundaries:
 *
 *   queue_wait     queued → launch (claim / batch_claim also count as launch)
 *   lane_start     launch → checkout_complete
 *   first_token    lane ready (checkout_complete, else launch) → first_token
 *   tool_dispatch  first token (else lane ready) → finish: model and tool work
 *   verify         publish → ci_complete
 *   merge          ci_complete → merged
 *
 * Two end-to-end figures sit beside them: pr_to_merged (publish → merged) and
 * end_to_end (publish → installed, only when an install receipt exists).
 *
 * Every clock is null unless both boundaries were observed and the end is not
 * before the start: a missing boundary is never guessed and never a zero.
 * Rows are read in the canonical jobs.jsonl dialect (jobs-ledger-dialect.ts).
 *
 * Records persist as fleet.job-clocks.v1 JSONL lines. Reads are bounded tails
 * (no symlink follow); writes are single bounded lines, created 0600.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import { readTail } from '../metrics/loop-collect.js';
import { ledgerEventName } from './empty-cause.js';
import { ledgerEventTs, ledgerJobId } from './jobs-ledger-dialect.js';

export const JOB_CLOCKS_SCHEMA = 'fleet.job-clocks.v1';
export const JOB_CLOCKS = ['queue_wait', 'lane_start', 'first_token', 'tool_dispatch', 'verify', 'merge'] as const;
export type JobClock = typeof JOB_CLOCKS[number];
export const JOB_TOTALS = ['pr_to_merged', 'end_to_end'] as const;
export type JobTotal = typeof JOB_TOTALS[number];

/** Longest JSONL line read or written. A longer line is skipped, never cut. */
export const MAX_CLOCK_LINE_BYTES = 4096;
/** Default bounded tail for clock records and the jobs ledger. */
export const MAX_CLOCK_READ_BYTES = 8 * 1024 * 1024;
export const MAX_LEDGER_READ_BYTES = 32 * 1024 * 1024;
const MAX_JOB_ID_CHARS = 200;

export interface JobClockRecord {
  schema: typeof JOB_CLOCKS_SCHEMA;
  job: string;
  /** Milliseconds per clock; null when a boundary is missing or reversed. */
  clocks: Record<JobClock, number | null>;
  totals: Record<JobTotal, number | null>;
  /** Latest boundary seen for the job (epoch ms), used for ordering. */
  last_ms: number;
}

type Boundary = 'queued' | 'launch' | 'checkout_complete' | 'first_token' | 'finish' | 'publish' | 'ci_complete' | 'merged' | 'installed';

const EVENT_BOUNDARY: Readonly<Record<string, Boundary>> = {
  queued: 'queued', enqueue: 'queued', enqueued: 'queued',
  launch: 'launch', claim: 'launch', batch_claim: 'launch',
  checkout_complete: 'checkout_complete',
  first_token: 'first_token', ttft: 'first_token',
  finish: 'finish',
  publish: 'publish',
  ci_complete: 'ci_complete',
  merged: 'merged',
  installed: 'installed', install_complete: 'installed',
};

/** Later boundaries keep the last stamp (retries end later); starts keep the first. */
const KEEP_LAST: ReadonlySet<Boundary> = new Set(['finish', 'ci_complete']);

function rowBoundary(row: Record<string, unknown>): { boundary: Boundary; phase: string | null } | null {
  const states = [row.outcome, row.state, row.status, row.phase]
    .map(value => typeof value === 'string' ? value.trim().toUpperCase() : '');
  if (states.includes('MERGED')) return { boundary: 'merged', phase: 'MERGED' };
  if (states.includes('CLOSED')) return null;
  const name = ledgerEventName(row);
  if (name === null) return states.includes('PUBLISHED') ? { boundary: 'publish', phase: 'PUBLISHED' } : null;
  const boundary = EVENT_BOUNDARY[name];
  return boundary === undefined ? null : { boundary, phase: null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** One parsed object per line; blank, oversized and malformed lines are skipped. */
export function parseJsonLines(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_CLOCK_LINE_BYTES * 16) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (isRecord(value)) rows.push(value);
    } catch { /* malformed line: skipped */ }
  }
  return rows;
}

function gap(start: number | undefined, end: number | undefined): number | null {
  if (start === undefined || end === undefined) return null;
  const ms = end - start;
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null;
}

/** Derive one clock record per job from jobs.jsonl text. */
export function deriveJobClocks(ledgerText: string): JobClockRecord[] {
  const jobs = new Map<string, Map<Boundary, number>>();
  for (const row of parseJsonLines(ledgerText)) {
    const job = ledgerJobId(row);
    if (job === null || job.length > MAX_JOB_ID_CHARS) continue;
    const hit = rowBoundary(row);
    if (hit === null) continue;
    const ts = ledgerEventTs(row, hit.phase);
    if (ts === null) continue;
    let seen = jobs.get(job);
    if (!seen) { seen = new Map(); jobs.set(job, seen); }
    const prior = seen.get(hit.boundary);
    if (prior === undefined || (KEEP_LAST.has(hit.boundary) ? ts > prior : ts < prior)) seen.set(hit.boundary, ts);
  }
  const records: JobClockRecord[] = [];
  for (const [job, b] of jobs) {
    const ready = b.get('checkout_complete') ?? b.get('launch');
    const work = b.get('first_token') ?? ready;
    const clocks: Record<JobClock, number | null> = {
      queue_wait: gap(b.get('queued'), b.get('launch')),
      lane_start: gap(b.get('launch'), b.get('checkout_complete')),
      first_token: gap(ready, b.get('first_token')),
      tool_dispatch: gap(work, b.get('finish')),
      verify: gap(b.get('publish'), b.get('ci_complete')),
      merge: gap(b.get('ci_complete'), b.get('merged')),
    };
    const totals: Record<JobTotal, number | null> = {
      pr_to_merged: gap(b.get('publish'), b.get('merged')),
      end_to_end: gap(b.get('publish'), b.get('installed')),
    };
    if (Object.values(clocks).every(v => v === null) && Object.values(totals).every(v => v === null)) continue;
    records.push({ schema: JOB_CLOCKS_SCHEMA, job, clocks, totals, last_ms: Math.max(...b.values()) });
  }
  return records.sort((a, b) => a.last_ms - b.last_ms || a.job.localeCompare(b.job));
}

const clockValue = (value: unknown): number | null | undefined =>
  value === null ? null : typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** Validate one persisted row; anything off-schema is rejected, never repaired. */
export function parseJobClockRecord(value: unknown): JobClockRecord | null {
  if (!isRecord(value) || value.schema !== JOB_CLOCKS_SCHEMA) return null;
  if (typeof value.job !== 'string' || !value.job.trim() || value.job.length > MAX_JOB_ID_CHARS) return null;
  if (!isRecord(value.clocks) || !isRecord(value.totals)) return null;
  if (typeof value.last_ms !== 'number' || !Number.isFinite(value.last_ms)) return null;
  const clocks = {} as Record<JobClock, number | null>;
  for (const key of JOB_CLOCKS) {
    const v = clockValue(value.clocks[key]);
    if (v === undefined) return null;
    clocks[key] = v;
  }
  const totals = {} as Record<JobTotal, number | null>;
  for (const key of JOB_TOTALS) {
    const v = clockValue(value.totals[key]);
    if (v === undefined) return null;
    totals[key] = v;
  }
  return { schema: JOB_CLOCKS_SCHEMA, job: value.job, clocks, totals, last_ms: value.last_ms };
}

export interface ClockRead { records: JobClockRecord[]; truncated: boolean; skipped: number }

/** Bounded read of a fleet.job-clocks.v1 file; null when it is missing or unreadable. */
export async function readJobClockRecords(path: string, maxBytes = MAX_CLOCK_READ_BYTES): Promise<ClockRead | null> {
  const tail = await readTail(path, maxBytes);
  if (tail === null) return null;
  const records: JobClockRecord[] = [];
  let skipped = 0;
  for (const line of tail.text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_CLOCK_LINE_BYTES) { skipped++; continue; }
    let parsed: JobClockRecord | null = null;
    try { parsed = parseJobClockRecord(JSON.parse(trimmed)); } catch { parsed = null; }
    if (parsed) records.push(parsed); else skipped++;
  }
  return { records, truncated: tail.truncated, skipped };
}

/** Append records as one bounded line each. Returns how many were written. */
export async function appendJobClockRecords(path: string, records: readonly JobClockRecord[]): Promise<number> {
  const lines: string[] = [];
  for (const record of records) {
    const valid = parseJobClockRecord(record);
    if (!valid) continue;
    const line = JSON.stringify(valid);
    if (Buffer.byteLength(line, 'utf8') <= MAX_CLOCK_LINE_BYTES) lines.push(line);
  }
  if (lines.length === 0) return 0;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600, flag: 'a' });
  return lines.length;
}

/** Recorded rows win for their job; derived rows fill the rest. Sorted oldest first. */
export function mergeJobClockRecords(recorded: readonly JobClockRecord[], derived: readonly JobClockRecord[]): JobClockRecord[] {
  const byJob = new Map<string, JobClockRecord>();
  for (const record of derived) byJob.set(record.job, record);
  for (const record of recorded) byJob.set(record.job, record);
  return [...byJob.values()].sort((a, b) => a.last_ms - b.last_ms || a.job.localeCompare(b.job));
}

export interface ClockStat { stage: JobClock | JobTotal; jobs: number; p50_ms: number | null; p95_ms: number | null; max_ms: number | null; total_ms: number }

/** Nearest-rank quantile over a sorted array. */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1]!;
}

function stat(stage: JobClock | JobTotal, values: number[]): ClockStat {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    stage, jobs: sorted.length, p50_ms: quantile(sorted, 0.5), p95_ms: quantile(sorted, 0.95),
    max_ms: sorted.at(-1) ?? null, total_ms: sorted.reduce((sum, v) => sum + v, 0),
  };
}

export interface ReplaySummary {
  schema: 'fleet.replay.v1';
  jobs: number;
  stages: ClockStat[];
  totals: ClockStat[];
  /** Stage with the largest median among measured stages; null when none measured. */
  slowest: { stage: JobClock; p50_ms: number } | null;
}

export function summarizeJobClocks(records: readonly JobClockRecord[]): ReplaySummary {
  const stages = JOB_CLOCKS.map(stage => stat(stage, records.flatMap(r => r.clocks[stage] === null ? [] : [r.clocks[stage]!])));
  const totals = JOB_TOTALS.map(stage => stat(stage, records.flatMap(r => r.totals[stage] === null ? [] : [r.totals[stage]!])));
  let slowest: ReplaySummary['slowest'] = null;
  for (const s of stages) {
    if (s.p50_ms !== null && (slowest === null || s.p50_ms > slowest.p50_ms)) slowest = { stage: s.stage as JobClock, p50_ms: s.p50_ms };
  }
  return { schema: 'fleet.replay.v1', jobs: records.length, stages, totals, slowest };
}

/** 850ms · 12.3s · 4m 05s · 2h 03m */
export function formatClockMs(ms: number | null): string {
  if (ms === null) return '-';
  if (ms < 1000) return ms + 'ms';
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's';
  const totalS = Math.round(ms / 1000);
  if (totalS < 3600) return Math.floor(totalS / 60) + 'm ' + String(totalS % 60).padStart(2, '0') + 's';
  const totalM = Math.round(ms / 60_000);
  return Math.floor(totalM / 60) + 'h ' + String(totalM % 60).padStart(2, '0') + 'm';
}

/** Plain table, no color: stage, jobs, p50, p95, max, then the slowest stage. */
export function replayText(summary: ReplaySummary): string {
  if (summary.jobs === 0) return 'Fleet replay: no measured jobs (no lifecycle boundaries in the ledger).';
  const rows = [['stage', 'jobs', 'p50', 'p95', 'max'], ...[...summary.stages, ...summary.totals].map(s =>
    [s.stage, String(s.jobs), formatClockMs(s.p50_ms), formatClockMs(s.p95_ms), formatClockMs(s.max_ms)])];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(r => r[i]!.length)));
  const lines = rows.map(r => r.map((cell, i) => i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)).join('  ').trimEnd());
  lines.splice(1, 0, widths.map(w => '-'.repeat(w)).join('  '));
  lines.unshift('Fleet replay: ' + summary.jobs + ' job' + (summary.jobs === 1 ? '' : 's'));
  lines.push(summary.slowest ? 'Slowest stage: ' + summary.slowest.stage + ' (p50 ' + formatClockMs(summary.slowest.p50_ms) + ')' : 'Slowest stage: unknown');
  return lines.join('\n');
}
