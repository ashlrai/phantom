/**
 * Compile evidence and baselines from real dispatch history: metrics/jobs.jsonl
 * finish rows plus each run's own log under the runs dir. Read-only.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';

import type { CompileEvidence, FamilyBaseline, ScriptTemplate } from './types.js';

export interface FinishRow {
  job: string;
  lane: string | null;
  ts: string;
  wallS: number | null;
  exit: number | null;
  empty: boolean;
  tokens: number | null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Finish rows from jobs.jsonl newer than sinceIso (ISO strings compare by prefix date). */
export function readFinishes(jobsJsonl: string, sinceIso: string): FinishRow[] {
  if (!existsSync(jobsJsonl)) return [];
  const rows: FinishRow[] = [];
  for (const line of readFileSync(jobsJsonl, 'utf8').split('\n')) {
    if (!line.includes('"finish"')) continue;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (d['event'] !== 'finish' || typeof d['job'] !== 'string') continue;
    const ts = typeof d['ts'] === 'string' ? d['ts'] : '';
    if (ts < sinceIso) continue;
    const tIn = num(d['tokens_in']);
    const tOut = num(d['tokens_out']);
    const tCached = num(d['tokens_cached']);
    const total = num(d['tokens_total']) ?? (tIn !== null || tOut !== null ? (tIn ?? 0) + (tOut ?? 0) + (tCached ?? 0) : null);
    rows.push({
      job: d['job'],
      lane: typeof d['lane'] === 'string' ? d['lane'] : null,
      ts,
      wallS: num(d['wall_s']),
      exit: num(d['exit_code']),
      empty: d['empty'] === true,
      tokens: total,
    });
  }
  return rows;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : Math.round(((s[m - 1] as number) + (s[m] as number)) / 2);
}

export function baselineFor(rows: readonly FinishRow[]): FamilyBaseline {
  const empty = rows.filter((r) => r.empty);
  const tok = empty.map((r) => r.tokens).filter((t): t is number => t !== null && t > 0);
  return {
    runs: rows.length,
    emptyRuns: empty.length,
    medianWallS: median(rows.map((r) => r.wallS).filter((w): w is number => w !== null)),
    medianEmptyWallS: median(empty.map((r) => r.wallS).filter((w): w is number => w !== null)),
    medianEmptyTokens: median(tok),
    tokenSamples: tok.length,
  };
}

/** Read the bounded prefix of a regular run log. Rotated or unavailable logs supply no evidence. */
function readLog(path: string, maxBytes = 1_500_000): string | null {
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino) return null;
    const buf = Buffer.alloc(Math.min(file.size, maxBytes));
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Shell commands an agent ran, from goose, codex and claude stream logs. */
export function extractCommands(log: string): string[] {
  const out: string[] = [];
  const unq = (s: string): string => {
    try {
      return JSON.parse('"' + s + '"') as string;
    } catch {
      return s;
    }
  };
  for (const m of log.matchAll(/^\s*command:\s*(.+)$/gm)) out.push((m[1] as string).trim());
  for (const m of log.matchAll(/"(?:command|cmd)":\s*"((?:[^"\\]|\\.){1,2000})"/g)) out.push(unq(m[1] as string));
  for (const m of log.matchAll(/"command":\s*\[(?:\s*"(?:[^"\\]|\\.)*"\s*,)*\s*"((?:[^"\\]|\\.){1,2000})"\s*\]/g)) out.push(unq(m[1] as string));
  return out;
}

/** Stable shape of a command: ids, numbers and shas become placeholders. */
export function normalizeCommand(cmd: string): string {
  return cmd
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/[0-9]{3,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export interface EvidenceOptions {
  runsDir: string;
  windowDays: number;
  minRuns: number;
  now?: Date;
  maxLogs?: number;
  /** Preloaded finishes (tests, or one scan shared across families). */
  finishes?: FinishRow[];
}

export function sinceIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

export function gatherEvidence(t: ScriptTemplate, o: EvidenceOptions): CompileEvidence {
  const now = o.now ?? new Date();
  const family = new RegExp(t.match);
  const rows = (o.finishes ?? readFinishes(join(o.runsDir, 'metrics', 'jobs.jsonl'), sinceIso(now, o.windowDays)))
    .filter((r) => family.test(r.job) && !/[^A-Za-z0-9._-]/.test(r.job));
  const sigs = t.steps.map((s) => [s.id, new RegExp(s.signature)] as const);
  const hits: Record<string, number> = Object.fromEntries(t.steps.map((s) => [s.id, 0]));
  const jobs: string[] = [];
  let logsRead = 0;
  // Retries share a log path. Attribute that log only to the latest finish.
  const successfulJobs = new Set<string>();
  for (const row of rows) {
    successfulJobs.delete(row.job);
    if (row.exit === 0) successfulJobs.add(row.job);
  }
  const start = Math.max(0, successfulJobs.size - (o.maxLogs ?? 60));
  for (const job of [...successfulJobs].slice(start)) {
    const log = readLog(join(o.runsDir, job + '.log'));
    if (log === null) continue;
    logsRead += 1;
    const text = extractCommands(log).join('\n');
    let first = false;
    sigs.forEach(([id, re], i) => {
      if (re.test(text)) {
        hits[id] = (hits[id] ?? 0) + 1;
        if (i === 0) first = true;
      }
    });
    if (first) jobs.push(job);
  }
  return {
    windowDays: o.windowDays,
    minRuns: o.minRuns,
    runs: jobs.length,
    jobs: jobs.slice(-20),
    signatureHits: hits,
    logsRead,
    baseline: baselineFor(rows),
  };
}

export interface Candidate {
  type: string;
  runs: number;
  emptyRuns: number;
  wallH: number;
  tokens: number;
  lanes: Record<string, number>;
}

/** Job id -> job type: retry suffixes, timestamps and numbers collapse so repeats group. */
export function jobType(job: string): string {
  return job
    .replace(/-R[0-9]+$/, '')
    .replace(/[0-9]+/g, '#')
    .replace(/(-#)+[A-Z]*$/, '');
}

export function candidates(rows: readonly FinishRow[], limit = 15): Candidate[] {
  const by = new Map<string, Candidate>();
  for (const r of rows) {
    const k = jobType(r.job);
    const c = by.get(k) ?? { type: k, runs: 0, emptyRuns: 0, wallH: 0, tokens: 0, lanes: {} };
    c.runs += 1;
    if (r.empty) c.emptyRuns += 1;
    c.wallH += (r.wallS ?? 0) / 3600;
    c.tokens += r.tokens ?? 0;
    if (r.lane) c.lanes[r.lane] = (c.lanes[r.lane] ?? 0) + 1;
    by.set(k, c);
  }
  return [...by.values()]
    .map((c) => ({ ...c, wallH: Math.round(c.wallH * 10) / 10 }))
    .sort((a, b) => b.runs - a.runs || b.wallH - a.wallH)
    .slice(0, limit);
}
