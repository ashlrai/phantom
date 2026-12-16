/**
 * Failure library: a versioned catalog of recurring fleet and CI failure
 * patterns, each with log detectors, real redacted examples and the regression
 * check that keeps it fixed. Shape and scoring ideas follow NVIDIA AutoFA
 * (failure mode -> detector -> library), built natively for Phantom's own
 * traces: job logs, lane health and GitHub Actions failure logs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FAILURE_LIBRARY_SCHEMA = 'phantom.failure-library.v1';
export const FAILURE_LIBRARY_PATH = 'data/failure-library.json';

/** Where a trace came from. */
export type TraceSource = 'job-log' | 'ci-log' | 'lane-health';
/** Component at fault for the earliest failure the run did not recover from. */
export const FAILURE_COMPONENTS = ['test-fixture', 'test-timing', 'ci-config', 'repo-drift', 'lane-capacity', 'lane-sandbox', 'agent-harness', 'product', 'unknown'] as const;
export type FailureComponent = typeof FAILURE_COMPONENTS[number];
export const CHECK_KINDS = ['test', 'lint', 'guard'] as const;
export type CheckKind = typeof CHECK_KINDS[number];

export interface FailureDetector { source: TraceSource; pattern: string; flags?: string }
export interface FailureCheck {
  kind: CheckKind;
  /** enforced: the check exists in this repo and runs in CI or the tool; proposed: described, not built yet. */
  status: 'enforced' | 'proposed';
  /** Repository path of the check; required when enforced. */
  path?: string;
  command?: string;
  /** What the check should catch, for proposed checks or extra context. */
  proposal?: string;
}
export interface FailurePattern {
  id: string;
  title: string;
  component: FailureComponent;
  mechanism: string;
  detectors: FailureDetector[];
  examples: { positive: string[]; negative: string[] };
  check: FailureCheck;
  refs: string[];
  status: 'active' | 'proposed';
}
export interface FailureLibrary { schema: typeof FAILURE_LIBRARY_SCHEMA; version: number; updated: string; patterns: FailurePattern[] }

export function loadFailureLibrary(path = join(process.cwd(), FAILURE_LIBRARY_PATH)): FailureLibrary {
  return JSON.parse(readFileSync(path, 'utf8')) as FailureLibrary;
}

export function compileDetector(detector: FailureDetector): RegExp {
  const flags = detector.flags ?? '';
  if (!/^[imsu]*$/.test(flags)) throw new Error('unsupported regex flags ' + flags);
  return new RegExp(detector.pattern, flags);
}

/** True when any of the pattern's detectors for this source matches the line. */
export function patternMatches(pattern: FailurePattern, line: string, source?: TraceSource): boolean {
  return pattern.detectors.some(d => (source === undefined || d.source === source) && compileDetector(d).test(line));
}

export interface LibraryProblem { id: string; problem: string }

/**
 * Rerunnable check for the library itself: schema, unique ids, every regex
 * compiles, every positive example is caught, no negative example is, and
 * every enforced check points at a file that exists.
 */
export function verifyFailureLibrary(library: FailureLibrary, root = process.cwd()): LibraryProblem[] {
  const problems: LibraryProblem[] = [];
  if (library.schema !== FAILURE_LIBRARY_SCHEMA) problems.push({ id: '(library)', problem: 'schema must be ' + FAILURE_LIBRARY_SCHEMA });
  if (!Number.isInteger(library.version) || library.version < 1) problems.push({ id: '(library)', problem: 'version must be a positive integer' });
  if (!Array.isArray(library.patterns) || library.patterns.length === 0) {
    problems.push({ id: '(library)', problem: 'patterns must be a non-empty array' });
    return problems;
  }
  const seen = new Set<string>();
  for (const p of library.patterns) {
    const id = typeof p.id === 'string' ? p.id : '(missing id)';
    const add = (problem: string): void => { problems.push({ id, problem }); };
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) add('id must be kebab-case');
    if (seen.has(id)) add('duplicate id');
    seen.add(id);
    if (!p.title?.trim() || !p.mechanism?.trim()) add('title and mechanism are required');
    if (!FAILURE_COMPONENTS.includes(p.component)) add('unknown component ' + String(p.component));
    if (!Array.isArray(p.detectors) || p.detectors.length === 0) { add('needs at least one detector'); continue; }
    let compiled = true;
    for (const d of p.detectors) {
      if (!['job-log', 'ci-log', 'lane-health'].includes(d.source)) add('unknown detector source ' + String(d.source));
      try { compileDetector(d); } catch (error) { compiled = false; add('detector does not compile: ' + (error instanceof Error ? error.message : String(error))); }
    }
    const positive = p.examples?.positive ?? [], negative = p.examples?.negative ?? [];
    if (p.status === 'active' && positive.length === 0) add('active patterns need at least one positive example');
    if (compiled) {
      for (const ex of positive) if (!patternMatches(p, ex)) add('positive example not detected: ' + ex.slice(0, 80));
      for (const ex of negative) if (patternMatches(p, ex)) add('negative example detected: ' + ex.slice(0, 80));
    }
    if (!p.check || !CHECK_KINDS.includes(p.check.kind)) add('check.kind must be one of ' + CHECK_KINDS.join(', '));
    else if (p.check.status === 'enforced') {
      if (!p.check.path) add('enforced check needs a path');
      else if (!existsSync(join(root, p.check.path))) add('enforced check path does not exist: ' + p.check.path);
    } else if (p.check.status === 'proposed') {
      if (!p.check.proposal?.trim()) add('proposed check needs a proposal');
    } else add('check.status must be enforced or proposed');
    if (!Array.isArray(p.refs)) add('refs must be an array');
  }
  return problems;
}
