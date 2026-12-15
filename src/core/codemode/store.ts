/**
 * Versioned compiled-script store under <runs>/state/codemode/scripts and the
 * replay ledger at <runs>/metrics/codemode.jsonl.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { isReadOnlyArgv } from './replay.js';
import type { CompileEvidence, CompiledScript, ReplayResult, ScriptTemplate } from './types.js';

export const runsRoot = (): string => process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
export const scriptsDir = (runs: string): string => join(runs, 'state', 'codemode', 'scripts');
export const ledgerPath = (runs: string): string => join(runs, 'metrics', 'codemode.jsonl');
/** Consecutive drifted replays of one version that demote it until the next compile. */
export const DRIFT_DEMOTE = 3;

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical((v as Record<string, unknown>)[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export function templateSha(t: ScriptTemplate): string {
  const { schema, family, match, params, steps, rules } = t;
  return createHash('sha256').update(canonical({ schema, family, match, params, steps, rules })).digest('hex');
}

export function readCompiled(runs: string, family: string): CompiledScript | null {
  const p = join(scriptsDir(runs), family + '.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as CompiledScript;
  } catch {
    return null;
  }
}

export function listCompiled(runs: string): CompiledScript[] {
  const dir = scriptsDir(runs);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^[a-z0-9-]+\.json$/.test(f))
    .map((f) => readCompiled(runs, f.slice(0, -5)))
    .filter((s): s is CompiledScript => s !== null);
}

export interface LedgerRow {
  ts: string;
  job: string;
  family: string;
  version: number;
  verdict: 'noop' | 'fallback';
  reason: string;
  drift: boolean;
  wallMs: number;
  /** Median wall and tokens of the empty agent runs this replay stands in for (null = unknown). */
  baselineWallS: number | null;
  baselineTokens: number | null;
  runner: 'phm' | 'dispatchd';
}

export function readLedger(runs: string): LedgerRow[] {
  const p = ledgerPath(runs);
  if (!existsSync(p)) return [];
  const rows: LedgerRow[] = [];
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as LedgerRow);
    } catch {
      /* torn line */
    }
  }
  return rows;
}

/** True when the last DRIFT_DEMOTE replays of this version all drifted. */
export function isDemoted(script: CompiledScript, rows: readonly LedgerRow[]): boolean {
  const mine = rows.filter((r) => r.family === script.family && r.version === script.version);
  const tail = mine.slice(-DRIFT_DEMOTE);
  return tail.length === DRIFT_DEMOTE && tail.every((r) => r.drift);
}

export function appendLedger(runs: string, r: ReplayResult, script: CompiledScript, runner: LedgerRow['runner'], ts = new Date()): LedgerRow {
  const row: LedgerRow = {
    ts: ts.toISOString(),
    job: r.job,
    family: r.family,
    version: r.version,
    verdict: r.verdict,
    reason: r.reason,
    drift: r.drift,
    wallMs: r.wallMs,
    baselineWallS: script.evidence.baseline.medianEmptyWallS,
    baselineTokens: script.evidence.baseline.medianEmptyTokens,
    runner,
  };
  const p = ledgerPath(runs);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(row) + '\n');
  return row;
}

export interface CompileDecision {
  script: CompiledScript;
  changed: boolean;
  why: string;
}

/**
 * Build the next compiled version. Version bumps when the template changed or
 * the current version was demoted by drift (recompile after a failed replay).
 */
export function nextCompiled(t: ScriptTemplate, evidence: CompileEvidence, prev: CompiledScript | null, demoted: boolean, now = new Date()): CompileDecision {
  for (const s of t.steps) {
    // Placeholders stand for a plain word at replay; the filled argv is checked again before it runs.
    if (!isReadOnlyArgv(s.argv.map((x) => x.replace(/\{[^}]*\}/g, 'x')))) throw new Error('codemode: step ' + t.family + '/' + s.id + ' is not a read-only probe');
  }
  const sha = templateSha(t);
  const status: CompiledScript['status'] = evidence.runs >= evidence.minRuns ? 'promoted' : 'candidate';
  const bump = !prev || prev.sha256 !== sha || demoted;
  const version = prev ? (bump ? prev.version + 1 : prev.version) : 1;
  const script: CompiledScript = { ...t, version, sha256: sha, status, compiledAt: now.toISOString(), evidence };
  const why = !prev ? 'first compile' : prev.sha256 !== sha ? 'template changed' : demoted ? 'recompiled after drift' : 'evidence refreshed';
  return { script, changed: bump || prev?.status !== status, why };
}

export function writeCompiled(runs: string, s: CompiledScript): string {
  const dir = scriptsDir(runs);
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify(s, null, 2) + '\n';
  writeFileSync(join(dir, s.family + '.v' + s.version + '.json'), body);
  const cur = join(dir, s.family + '.json');
  const tmp = cur + '.tmp-' + process.pid;
  writeFileSync(tmp, body);
  renameSync(tmp, cur);
  return cur;
}

export interface FamilySavings {
  family: string;
  replays: number;
  noops: number;
  fallbacks: number;
  drifts: number;
  /** Agent wall time not spent: sum over noop replays of (baseline empty-run wall - replay wall). */
  wallSavedS: number;
  /** Tokens not spent: baseline empty-run median per noop replay; null when no baseline run logged tokens. */
  tokensSaved: number | null;
  medianReplayMs: number | null;
}

export function savings(rows: readonly LedgerRow[]): FamilySavings[] {
  const by = new Map<string, LedgerRow[]>();
  for (const r of rows) by.set(r.family, [...(by.get(r.family) ?? []), r]);
  return [...by.entries()].map(([family, rs]) => {
    const noops = rs.filter((r) => r.verdict === 'noop');
    const ms = rs.map((r) => r.wallMs).sort((a, b) => a - b);
    const tokRows = noops.filter((r) => r.baselineTokens !== null);
    return {
      family,
      replays: rs.length,
      noops: noops.length,
      fallbacks: rs.length - noops.length,
      drifts: rs.filter((r) => r.drift).length,
      wallSavedS: Math.round(noops.reduce((a, r) => a + Math.max(0, (r.baselineWallS ?? 0) - r.wallMs / 1000), 0)),
      tokensSaved: tokRows.length ? tokRows.reduce((a, r) => a + (r.baselineTokens ?? 0), 0) : null,
      medianReplayMs: ms.length ? (ms[ms.length >> 1] as number) : null,
    };
  });
}
