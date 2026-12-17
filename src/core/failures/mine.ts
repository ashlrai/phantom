/**
 * Mine fleet and CI traces for recurring failures: match each trace against
 * the failure library, cluster the error lines no pattern explains, and flag
 * lanes whose provider reports exhaustion while the balance reading still
 * shows money left (a lagging cost report masking an empty pool).
 */
import { existsSync, openSync, readFileSync, readSync, readdirSync, statSync, closeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { compileDetector, type FailureLibrary, type FailurePattern, type TraceSource } from './library.js';

export interface Trace { id: string; source: TraceSource; lines: string[]; at?: string }

export interface PatternHit { id: string; title: string; component: string; traces: number; sources: TraceSource[]; examples: { trace: string; line: string }[]; check: FailurePattern['check'] }
export interface UnknownCluster { signature: string; traces: number; source: TraceSource; example: { trace: string; line: string } }
/** An error cluster that rides along with a known pattern: most of its traces already matched that pattern. */
export interface AlongsideCluster { signature: string; traces: number; alongside: string }
export interface MaskedExhaustion { lane: string; pool: string; reason: string; since: string | null; reportedRemaining: number; unit: string }
export interface FailureReport {
  schema: 'phantom.failure-scan.v1';
  libraryVersion: number;
  traces: { total: number; bySource: Partial<Record<TraceSource, number>> };
  patterns: PatternHit[];
  unknown: UnknownCluster[];
  alongside: AlongsideCluster[];
  masked: MaskedExhaustion[];
}

// eslint-disable-next-line no-control-regex -- ANSI escape codes in captured logs
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\^\[\[[0-9;?]*[A-Za-z]/g;
const CI_PREFIX = /^[^\t]{1,200}\t[^\t]{0,200}\t/;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z\s?/;
const HOME_DIR = /\/(?:Users|home)\/[^/\s]+\//g;
const SECRETISH = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[a-z]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]+)|[A-Za-z0-9+/_-]{40,}/g;

/** One log line without ANSI codes, the gh job/step prefix, the timestamp or anything shaped like a credential. */
export function cleanLine(raw: string): string {
  return raw.replace(ANSI, '').replace(CI_PREFIX, '').replace(TIMESTAMP, '').replace(HOME_DIR, '~/').replace(SECRETISH, '[REDACTED]').trim().slice(0, 400);
}

// Lines that state a failure, as opposed to prompts, plans or passing output
// that merely mention one. Prompt echo in job logs is the main false source.
const ERROR_SHAPE = /^(?:##\[error\]|(?:Error|error|ERROR|fatal|FATAL|panic)\b[:\s]|(?:[A-Z][A-Za-z]+)?Error:|AssertionError|FAIL\b|npm (?:ERR!|error)|×|✗|not ok \d|Traceback|E\s{2,}\S)/;
// Summary and continuation lines: exit-code footers, aggregate "job X concluded
// failure" lines and npm's multi-line error dump after its first line.
const NOISE = /^##\[error\]Process completed with exit code \d+\.?$|^Error: Process completed|\bconcluded (?:failure|cancelled|timed_out)\b|^npm error (?:A complete log|code \w+$|errno |path |syscall |\s+(?:at |[a-z]+: |\}|\{)|\}$|\s*$)/;

export function isErrorLine(line: string): boolean {
  return line.length >= 6 && line.length <= 400 && ERROR_SHAPE.test(line) && !NOISE.test(line);
}

/** Normalized signature that groups the same failure across runs. */
export function signature(line: string): string {
  return line
    .replace(/(?:[A-Za-z]:)?(?:\/[\w.@+~-]+)+\/?/g, '<path>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/'[^']{0,120}'|"[^"]{0,120}"|`[^`]{0,120}`/g, '<str>')
    .replace(/\d+(?:[.,]\d+)*/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function mineTraces(traces: readonly Trace[], library: FailureLibrary, opts: { minTraces?: number; maxUnknown?: number; masked?: MaskedExhaustion[] } = {}): FailureReport {
  const minTraces = opts.minTraces ?? 2, maxUnknown = opts.maxUnknown ?? 25;
  const compiled = library.patterns.map(p => ({ p, detectors: p.detectors.map(d => ({ source: d.source, re: compileDetector(d) })) }));
  const hits = new Map<string, { hit: PatternHit; traces: Set<string>; sources: Set<TraceSource> }>();
  const unknown = new Map<string, { source: TraceSource; traces: Set<string>; example: { trace: string; line: string } }>();
  const bySource: Partial<Record<TraceSource, number>> = {};
  for (const trace of traces) {
    bySource[trace.source] = (bySource[trace.source] ?? 0) + 1;
    for (const raw of trace.lines) {
      const line = cleanLine(raw);
      if (!line) continue;
      let matched = false;
      for (const { p, detectors } of compiled) {
        if (!detectors.some(d => d.source === trace.source && d.re.test(line))) continue;
        matched = true;
        let entry = hits.get(p.id);
        if (!entry) {
          entry = { hit: { id: p.id, title: p.title, component: p.component, traces: 0, sources: [], examples: [], check: p.check }, traces: new Set(), sources: new Set() };
          hits.set(p.id, entry);
        }
        if (!entry.traces.has(trace.id) && entry.hit.examples.length < 3) entry.hit.examples.push({ trace: trace.id, line });
        entry.traces.add(trace.id);
        entry.sources.add(trace.source);
      }
      if (matched || !isErrorLine(line)) continue;
      const sig = trace.source + ' ' + signature(line);
      let u = unknown.get(sig);
      if (!u) { u = { source: trace.source, traces: new Set(), example: { trace: trace.id, line } }; unknown.set(sig, u); }
      u.traces.add(trace.id);
    }
  }
  const patterns = [...hits.values()].map(({ hit, traces: t, sources }) => ({ ...hit, traces: t.size, sources: [...sources].sort() }))
    .sort((a, b) => b.traces - a.traces || a.id.localeCompare(b.id));
  const recurring = [...unknown.entries()].filter(([, u]) => u.traces.size >= minTraces);
  const alongside: AlongsideCluster[] = [], unknownClusters: UnknownCluster[] = [];
  for (const [sig, u] of recurring) {
    const signatureText = sig.slice(sig.indexOf(' ') + 1);
    // Secondary lines of a known failure (the FAIL header and x line of the
    // same test, for example) are not a new pattern.
    let best: { id: string; share: number } | undefined;
    for (const [id, h] of hits) {
      let inside = 0;
      for (const t of u.traces) if (h.traces.has(t)) inside++;
      const share = inside / u.traces.size;
      if (!best || share > best.share) best = { id, share };
    }
    if (best && best.share >= 0.8) alongside.push({ signature: signatureText, traces: u.traces.size, alongside: best.id });
    else unknownClusters.push({ signature: signatureText, traces: u.traces.size, source: u.source, example: u.example });
  }
  unknownClusters.sort((a, b) => b.traces - a.traces || a.signature.localeCompare(b.signature));
  alongside.sort((a, b) => b.traces - a.traces || a.signature.localeCompare(b.signature));
  return { schema: 'phantom.failure-scan.v1', libraryVersion: library.version, traces: { total: traces.length, bySource }, patterns, unknown: unknownClusters.slice(0, maxUnknown), alongside: alongside.slice(0, maxUnknown), masked: opts.masked ?? [] };
}

/** Read the last maxBytes of a file as text. */
function tail(path: string, maxBytes: number): string {
  const size = statSync(path).size;
  if (size <= maxBytes) return readFileSync(path, 'utf8');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    readSync(fd, buf, 0, maxBytes, size - maxBytes);
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/** Router job logs (RQ-*.log) at the top of a runs directory and under queue/run, modified within the window. */
export function readJobLogTraces(runsDir: string, opts: { days?: number; now?: Date; maxBytes?: number; limit?: number } = {}): Trace[] {
  const cutoff = (opts.now ?? new Date()).getTime() - (opts.days ?? 14) * 86_400_000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024, limit = opts.limit ?? 5000;
  const files: { path: string; mtime: number }[] = [];
  for (const dir of [runsDir, join(runsDir, 'queue', 'run')]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!/^RQ-[\w.-]+\.log$/.test(name)) continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isFile() && st.mtimeMs >= cutoff) files.push({ path, mtime: st.mtimeMs });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit).map(f => ({ id: basename(f.path, '.log'), source: 'job-log' as const, lines: tail(f.path, maxBytes).split('\n'), at: new Date(f.mtime).toISOString() }));
}

/** Saved CI failure logs: one trace per .txt or .log file (for example gh run view --log-failed output). */
export function readCiDirTraces(dir: string): Trace[] {
  return readdirSync(dir).filter(n => /\.(?:txt|log)$/.test(n)).sort()
    .map(n => ({ id: 'ci:' + n.replace(/\.(?:txt|log)$/, ''), source: 'ci-log' as const, lines: tail(join(dir, n), 4 * 1024 * 1024).split('\n') }));
}

export type GhRunner = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

/** Failed-job logs of the most recent failed workflow runs, fetched with gh. */
export async function fetchCiTraces(repo: string, runs: number, gh: GhRunner): Promise<{ traces: Trace[]; errors: string[] }> {
  const errors: string[] = [];
  const list = await gh(['run', 'list', '-R', repo, '--status', 'failure', '-L', String(runs), '--json', 'databaseId,workflowName']);
  if (!list.ok) return { traces: [], errors: ['gh run list failed'] };
  let rows: { databaseId: number; workflowName: string }[] = [];
  try { rows = JSON.parse(list.stdout) as typeof rows; } catch { return { traces: [], errors: ['gh run list returned invalid JSON'] }; }
  const traces: Trace[] = [];
  for (const row of rows.slice(0, runs)) {
    if (!Number.isSafeInteger(row.databaseId)) continue;
    const log = await gh(['run', 'view', String(row.databaseId), '-R', repo, '--log-failed']);
    if (!log.ok) { errors.push('run ' + row.databaseId + ': log unavailable'); continue; }
    traces.push({ id: 'ci:' + row.databaseId, source: 'ci-log', lines: log.stdout.split('\n') });
  }
  return { traces, errors };
}

const EXHAUSTED = /credit balance is too low|insufficient_quota|credits?_exhausted|quota (?:reached|exceeded)|hit your (?:usage )?limit/i;

interface LaneHealth { lanes?: Record<string, { healthy?: boolean; reason?: string | null; since?: string; job?: string }> }
interface PoolsBalance { pools?: { pool?: string; lane?: string; status?: string; exhausted?: boolean; remaining?: number; unit?: string }[] }

/**
 * Lane health as traces (one line per unhealthy lane) and the masked-exhaustion
 * cross-check against pools-balance.json. Looks in queue/ and state/.
 */
export function readLaneHealth(runsDir: string): { traces: Trace[]; masked: MaskedExhaustion[] } {
  const find = (name: string): string | undefined => ['queue', 'state', '.'].map(d => join(runsDir, d, name)).find(p => existsSync(p));
  const healthPath = find('lane-health.json');
  if (!healthPath) return { traces: [], masked: [] };
  let health: LaneHealth;
  try { health = JSON.parse(readFileSync(healthPath, 'utf8')) as LaneHealth; } catch { return { traces: [], masked: [] }; }
  const lanes = Object.entries(health.lanes ?? {}).filter(([, l]) => l && l.healthy === false && typeof l.reason === 'string');
  const traces: Trace[] = lanes.map(([lane, l]) => ({ id: 'lane:' + lane, source: 'lane-health' as const, lines: ['lane ' + lane + ' unhealthy: ' + l.reason], at: l.since }));
  const balancePath = find('pools-balance.json');
  const masked: MaskedExhaustion[] = [];
  if (balancePath) {
    let balance: PoolsBalance = {};
    try { balance = JSON.parse(readFileSync(balancePath, 'utf8')) as PoolsBalance; } catch { /* unreadable: no cross-check */ }
    masked.push(...findMaskedExhaustion(health, balance));
  }
  return { traces, masked };
}

/** Lanes the provider reports exhausted whose balance reading still shows money and an active status. */
export function findMaskedExhaustion(health: LaneHealth, balance: PoolsBalance): MaskedExhaustion[] {
  const out: MaskedExhaustion[] = [];
  for (const [lane, l] of Object.entries(health.lanes ?? {})) {
    if (!l || l.healthy !== false || !l.reason || !EXHAUSTED.test(l.reason)) continue;
    for (const pool of balance.pools ?? []) {
      if (pool.lane !== lane || typeof pool.remaining !== 'number') continue;
      if (pool.remaining > 0 && pool.exhausted !== true && pool.status !== 'exhausted') {
        out.push({ lane, pool: pool.pool ?? lane, reason: l.reason, since: l.since ?? null, reportedRemaining: pool.remaining, unit: pool.unit ?? 'usd' });
      }
    }
  }
  return out;
}

/** Draft library entries for unknown clusters, for a person or agent to review. */
export function proposePatterns(report: FailureReport, existingIds: ReadonlySet<string>): FailurePattern[] {
  const used = new Set(existingIds);
  return report.unknown.map(u => {
    const words = u.signature.replace(/<[a-z]+>/g, ' ').toLowerCase().match(/[a-z]{3,}/g) ?? ['failure'];
    let id = words.slice(0, 5).join('-') || 'failure';
    for (let n = 2; used.has(id); n++) id = words.slice(0, 5).join('-') + '-' + n;
    used.add(id);
    const escaped = u.example.line.slice(0, 120).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&').replace(/\d+/g, '\\d+');
    const component = guessComponent(u.example.line);
    return {
      id, title: u.example.line.slice(0, 90), component, mechanism: 'TODO: why this recurs (' + u.traces + ' traces).',
      detectors: [{ source: u.source, pattern: escaped }],
      examples: { positive: [u.example.line], negative: [] },
      check: { kind: component === 'lane-capacity' || component === 'lane-sandbox' ? 'guard' : component === 'test-fixture' || component === 'test-timing' ? 'lint' : 'test', status: 'proposed', proposal: 'TODO: the check that fails before this reaches CI or a lane again.' },
      refs: [], status: 'proposed',
    } satisfies FailurePattern;
  });
}

export function guessComponent(line: string): FailurePattern['component'] {
  if (EXHAUSTED.test(line) || /rate limit|429/i.test(line)) return 'lane-capacity';
  if (/EPERM|EACCES|sandbox|config directory|Operation not permitted/i.test(line)) return 'lane-sandbox';
  if (/timed out|timeout/i.test(line)) return 'test-timing';
  if (/drift|regenerate|out of date|inventory|pin/i.test(line)) return 'repo-drift';
  if (/\bmock|fixture|duplicate test/i.test(line)) return 'test-fixture';
  if (/error TS\d+|AssertionError|expected/i.test(line)) return 'product';
  return 'unknown';
}
