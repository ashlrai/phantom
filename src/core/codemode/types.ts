/**
 * Code mode: recurring fleet jobs compiled into versioned, replayable scripts.
 *
 * A script is data, not code: argv templates for read-only probes plus a
 * decision table. Both the TypeScript replayer (`phm codemode replay`) and the
 * dispatch host's Python replayer (contrib/mac/code_mode.py) interpret the same
 * JSON, so a compiled script runs without a model on either side.
 * See docs/CODE-MODE.md.
 */
export const CODEMODE_SCRIPT_SCHEMA = 'phantom.codemode-script/v1' as const;
export const CODEMODE_REPLAY_SCHEMA = 'phantom.codemode-replay/v1' as const;

/** One field check. Every present key must hold. Values may carry {param} templates. */
export interface FieldTest {
  eq?: string | number | boolean | null;
  in?: Array<string | number>;
  re?: string;
  nre?: string;
  gt?: string | number;
  nonempty?: boolean;
}

/** Field path ('' = the value itself) to its test. */
export type Pred = Record<string, FieldTest>;

export interface Cond {
  step: string;
  /** Dot path into the step's parsed output ('' or absent = the whole output). */
  path?: string;
  /** value: test the value at path. some: any array element matches where+test. first: the first element matching where must pass test. */
  op: 'value' | 'some' | 'first';
  where?: Pred;
  test?: Pred;
  capture?: { name: string; field: string };
}

export interface Rule {
  when: Cond[];
  outcome: 'noop';
  /** Receipt text; {param} and {capture} templates allowed. */
  reason: string;
}

export interface Step {
  id: string;
  argv: string[];
  timeoutS: number;
  parse: 'json' | 'text';
  /** Regex an agent run log matches when the agent ran this probe by hand (compile evidence). */
  signature: string;
}

export interface ParamSpec {
  /** either: the job id, a newline, then the prompt (so ^ anchors to the job id). */
  from: 'job' | 'prompt' | 'either';
  re: string;
  group?: number;
  required?: boolean;
  default?: string;
}

export interface ScriptTemplate {
  schema: typeof CODEMODE_SCRIPT_SCHEMA;
  family: string;
  title: string;
  /** Job-id regex this family owns. */
  match: string;
  params: Record<string, ParamSpec>;
  steps: Step[];
  rules: Rule[];
}

export interface FamilyBaseline {
  /** Agent finishes in the window. */
  runs: number;
  /** Finishes that ended with no diff (the work a noop replay replaces). */
  emptyRuns: number;
  medianWallS: number | null;
  medianEmptyWallS: number | null;
  /** Median tokens_total over empty runs that logged tokens; null when no run logged tokens. */
  medianEmptyTokens: number | null;
  tokenSamples: number;
}

export interface CompileEvidence {
  windowDays: number;
  minRuns: number;
  /** Successful agent runs whose log shows the first probe, i.e. the agent did this sequence by hand. */
  runs: number;
  jobs: string[];
  signatureHits: Record<string, number>;
  logsRead: number;
  baseline: FamilyBaseline;
}

export interface CompiledScript extends ScriptTemplate {
  version: number;
  sha256: string;
  status: 'promoted' | 'candidate';
  compiledAt: string;
  evidence: CompileEvidence;
}

export interface StepResult {
  id: string;
  exit: number | null;
  ms: number;
  ok: boolean;
  error?: string;
}

export type ReplayVerdict = 'noop' | 'fallback';

export interface ReplayResult {
  schema: typeof CODEMODE_REPLAY_SCHEMA;
  job: string;
  family: string;
  version: number;
  verdict: ReplayVerdict;
  reason: string;
  /** True when a probe failed or its output no longer fits the script: the script drifted. */
  drift: boolean;
  wallMs: number;
  steps: StepResult[];
  params: Record<string, string>;
  /** Probe outputs (truncated) handed to the fallback agent so it does not redo them. */
  facts: Record<string, unknown>;
}

export interface RunnerResult {
  exit: number | null;
  stdout: string;
  error?: string;
}

export type Runner = (argv: string[], timeoutS: number) => Promise<RunnerResult>;
