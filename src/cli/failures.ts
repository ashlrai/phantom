/**
 * phm failures — mine fleet and CI traces for recurring failure patterns and
 * keep them in a versioned library with a regression check per pattern.
 *
 *   phm failures scan [--runs-dir DIR] [--ci-dir DIR] [--ci-runs N] [--repo OWNER/REPO] [--days N] [--min-traces N] [--json]
 *   phm failures library [--json]
 *   phm failures verify [--json]
 *   phm failures propose [scan sources...] [--write] [--json]
 */
import { tmpdir, homedir } from 'node:os';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAILURE_LIBRARY_PATH, loadFailureLibrary, verifyFailureLibrary, type FailureLibrary } from '../core/failures/library.js';
import { fetchCiTraces, mineTraces, proposePatterns, readCiDirTraces, readJobLogTraces, readLaneHealth, type FailureReport, type GhRunner, type MaskedExhaustion, type Trace } from '../core/failures/mine.js';
import { defaultGitRunner } from '../core/verse/git-ops.js';
import { unknownSubcommandMessage } from './errors.js';

const USAGE = [
  'usage: phm failures scan [--runs-dir DIR] [--ci-dir DIR] [--ci-runs N] [--repo OWNER/REPO] [--days N] [--min-traces N] [--json]',
  '       phm failures library [--json]',
  '       phm failures verify [--json]',
  '       phm failures propose [scan options] [--write] [--json]',
  '',
  'scan     match job logs, lane health and CI failure logs against data/failure-library.json;',
  '         list unexplained error clusters and lanes whose exhaustion a balance reading hides',
  'library  list known patterns and the check that guards each one',
  'verify   rerun the library\'s own check: detectors catch every positive example, miss every',
  '         negative one, and every enforced check exists (exit 1 on any problem)',
  'propose  draft library entries for unexplained clusters; --write appends them as proposed',
  '',
  'Read only except propose --write. No model calls: matching and clustering are deterministic.',
].join('\n');

export interface FailuresDeps { gh?: GhRunner; root?: string; now?: () => Date }

const defaultGh: GhRunner = async (args) => {
  const r = await defaultGitRunner('gh', args, { cwd: tmpdir(), timeoutMs: 120_000, maxStdoutBytes: 32 * 1024 * 1024 });
  return { ok: r.code === 0 && !r.timedOut && !r.truncated, stdout: r.stdout };
};

interface ScanOptions { runsDir?: string; ciDir?: string; ciRuns: number; repo: string; days: number; minTraces: number; json: boolean; write: boolean }

function parse(args: string[]): ScanOptions | string {
  const o: ScanOptions = { ciRuns: 0, repo: 'ashlrai/phantom', days: 14, minTraces: 2, json: false, write: false };
  const seen = new Set<string>();
  const int = (v: string | undefined, min: number, max: number): number => (v && /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max ? Number(v) : NaN);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (seen.has(a)) return 'duplicate ' + a;
    seen.add(a);
    if (a === '--json') o.json = true;
    else if (a === '--write') o.write = true;
    else if (a === '--runs-dir') o.runsDir = args[++i];
    else if (a === '--ci-dir') o.ciDir = args[++i];
    else if (a === '--repo') o.repo = args[++i] ?? '';
    else if (a === '--ci-runs') { o.ciRuns = int(args[++i], 1, 200); if (Number.isNaN(o.ciRuns)) return '--ci-runs takes 1-200'; }
    else if (a === '--days') { o.days = int(args[++i], 1, 365); if (Number.isNaN(o.days)) return '--days takes 1-365'; }
    else if (a === '--min-traces') { o.minTraces = int(args[++i], 1, 1000); if (Number.isNaN(o.minTraces)) return '--min-traces takes 1-1000'; }
    else return 'invalid argument ' + a;
  }
  if (o.runsDir === '' || o.ciDir === '') return 'directory flags need a value';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(o.repo)) return 'invalid --repo';
  return o;
}

const expand = (p: string): string => resolve(p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

async function scan(o: ScanOptions, library: FailureLibrary, deps: FailuresDeps): Promise<{ report: FailureReport; errors: string[] }> {
  const traces: Trace[] = [], errors: string[] = [];
  let masked: MaskedExhaustion[] = [];
  const runsDir = o.runsDir ?? (o.ciDir || o.ciRuns ? undefined : '~/.ashlr-runs');
  if (runsDir) {
    const dir = expand(runsDir);
    if (!existsSync(dir)) errors.push('runs dir not found: ' + dir);
    else {
      traces.push(...readJobLogTraces(dir, { days: o.days, now: deps.now?.() }));
      const lanes = readLaneHealth(dir);
      traces.push(...lanes.traces);
      masked = lanes.masked;
    }
  }
  if (o.ciDir) {
    const dir = expand(o.ciDir);
    if (!existsSync(dir)) errors.push('ci dir not found: ' + dir); else traces.push(...readCiDirTraces(dir));
  }
  if (o.ciRuns) {
    const fetched = await fetchCiTraces(o.repo, o.ciRuns, deps.gh ?? defaultGh);
    traces.push(...fetched.traces);
    errors.push(...fetched.errors);
  }
  return { report: mineTraces(traces, library, { minTraces: o.minTraces, masked }), errors };
}

function printReport(report: FailureReport, errors: string[]): void {
  const src = Object.entries(report.traces.bySource).map(([k, v]) => v + ' ' + k).join(', ') || 'none';
  console.log('Scanned ' + report.traces.total + ' traces (' + src + ') against failure library v' + report.libraryVersion + '.');
  console.log('\nKnown patterns seen:');
  if (!report.patterns.length) console.log('  none');
  for (const p of report.patterns) {
    console.log('  ' + String(p.traces).padStart(4) + '  ' + p.id + '  [' + p.component + '; check ' + p.check.status + (p.check.path ? ': ' + p.check.path : '') + ']');
    if (p.examples[0]) console.log('        e.g. ' + p.examples[0].trace + ': ' + p.examples[0].line.slice(0, 140));
  }
  console.log('\nUnexplained recurring errors (run phm failures propose to draft entries):');
  if (!report.unknown.length) console.log('  none');
  for (const u of report.unknown) console.log('  ' + String(u.traces).padStart(4) + '  ' + u.source + '  ' + u.example.line.slice(0, 150));
  if (report.alongside.length) console.log('\n' + report.alongside.length + ' more recurring error line(s) ride along with known patterns (see --json).');
  if (report.masked.length) {
    console.log('\nExhausted lanes the balance reading hides:');
    for (const m of report.masked) console.log('  ' + m.lane + ' (' + m.pool + '): provider says "' + m.reason + '" since ' + (m.since ?? 'unknown') + ', reading still shows ' + m.reportedRemaining + ' ' + m.unit);
  }
  for (const e of errors) console.log('PARTIAL: ' + e);
}

export async function cmdFailures(args: string[], deps: FailuresDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help' || rest.includes('--help') || rest.includes('-h')) { console.log(USAGE); return sub ? 0 : 2; }
  // A typo is refused before the library lookup, so outside a checkout it is
  // not misreported as a missing library.
  if (!['scan', 'propose', 'library', 'verify'].includes(sub)) { process.stderr.write(`error: ${unknownSubcommandMessage('failures', sub)}\n${USAGE}\n`); return 2; }
  // The checkout's library wins; otherwise the one next to this module (src/ or dist/).
  const moduleRoot = fileURLToPath(new URL('../../', import.meta.url));
  const root = deps.root ?? [process.cwd(), moduleRoot].find(r => existsSync(join(r, FAILURE_LIBRARY_PATH))) ?? process.cwd();
  const libraryPath = join(root, FAILURE_LIBRARY_PATH);
  if (!existsSync(libraryPath)) { process.stderr.write('error: ' + FAILURE_LIBRARY_PATH + ' not found. Run `cd <your-phantom-checkout>` first, then `phm failures scan`.\n'); return 2; }
  let library: FailureLibrary;
  try { library = loadFailureLibrary(libraryPath); } catch (error) { process.stderr.write('error: cannot read failure library: ' + (error instanceof Error ? error.message : String(error)) + '\n'); return 1; }

  if (sub === 'library' || sub === 'verify') {
    const extra = rest.filter(a => a !== '--json');
    if (extra.length) { process.stderr.write('error: invalid argument ' + extra[0] + '\n' + USAGE + '\n'); return 2; }
    const json = rest.includes('--json');
    if (sub === 'library') {
      if (json) console.log(JSON.stringify(library, null, 2));
      else {
        console.log('Failure library v' + library.version + ' (' + library.updated + '): ' + library.patterns.length + ' patterns');
        for (const p of library.patterns) console.log('  ' + p.id.padEnd(36) + ' ' + p.component.padEnd(14) + ' check ' + p.check.kind + '/' + p.check.status + (p.check.path ? ' ' + p.check.path : '') + (p.refs.length ? '  ' + p.refs.join(' ') : ''));
      }
      return 0;
    }
    const problems = verifyFailureLibrary(library, root);
    if (json) console.log(JSON.stringify({ ok: problems.length === 0, version: library.version, patterns: library.patterns.length, problems }, null, 2));
    else if (problems.length === 0) console.log('Failure library v' + library.version + ' OK: ' + library.patterns.length + ' patterns, every detector catches its examples and every enforced check exists.');
    else for (const p of problems) console.log('FAIL ' + p.id + ': ' + p.problem);
    return problems.length === 0 ? 0 : 1;
  }

  const o = parse(rest);
  if (typeof o === 'string') { process.stderr.write('error: ' + o + '\n' + USAGE + '\n'); return 2; }
  if (o.write && sub !== 'propose') { process.stderr.write('error: --write applies to propose only\n'); return 2; }
  const { report, errors } = await scan(o, library, deps);
  if (sub === 'scan') {
    if (o.json) console.log(JSON.stringify({ ...report, errors }, null, 2)); else printReport(report, errors);
    return errors.length ? 1 : 0;
  }
  const drafts = proposePatterns(report, new Set(library.patterns.map(p => p.id)));
  if (o.write && drafts.length) {
    const next: FailureLibrary = { ...library, version: library.version + 1, updated: (deps.now?.() ?? new Date()).toISOString().slice(0, 10), patterns: [...library.patterns, ...drafts] };
    writeFileSync(libraryPath, JSON.stringify(next, null, 2) + '\n');
  }
  if (o.json) console.log(JSON.stringify({ drafts, written: o.write && drafts.length > 0, errors }, null, 2));
  else {
    console.log(drafts.length ? drafts.length + ' draft pattern(s)' + (o.write ? ' appended to ' + FAILURE_LIBRARY_PATH + ' as proposed' : ' (rerun with --write to append)') + ':' : 'No unexplained recurring errors to propose.');
    for (const d of drafts) console.log('  ' + d.id + '  [' + d.component + ', ' + d.check.kind + ']  ' + d.detectors[0]!.source + ': ' + d.examples.positive[0]!.slice(0, 120));
    for (const e of errors) console.log('PARTIAL: ' + e);
  }
  return errors.length ? 1 : 0;
}
