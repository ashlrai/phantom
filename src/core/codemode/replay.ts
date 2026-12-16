/**
 * Replays a compiled script: run its read-only probes in order, settle the job
 * with the first rule whose steps have all run, otherwise fall back to the full
 * agent run. A probe that fails or returns output the script cannot read is
 * drift: the replay falls back and the ledger demotes the script after repeats.
 */
import { spawn } from 'node:child_process';

import {
  CODEMODE_REPLAY_SCHEMA,
  type CompiledScript,
  type Cond,
  type FieldTest,
  type Pred,
  type ReplayResult,
  type Runner,
  type ScriptTemplate,
  type StepResult,
} from './types.js';

const GH_READ = new Set(['pr view', 'pr list', 'run view', 'run list']);
const GIT_READ = new Set(['log', 'cat-file', 'ls-tree', 'merge-base', 'rev-parse']);

const GIT_BAD_PREFIXES = ['-c', '--output', '-o', '--ext-diff', '--textconv', '--filters', '--exec', '--upload-pack', '--git-dir', '--work-tree', '--namespace', '--config'];
const OWNER_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GH_WEB = /^-[A-Za-z]*w[A-Za-z]*$/;

function ghRepoOk(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    let v: string | undefined;
    if (a === '-R' || a === '--repo') v = argv[i + 1] ?? '';
    else if (a.startsWith('--repo=')) v = a.slice(7);
    else if (a.startsWith('-R') && a.length > 2) v = a.slice(2);
    if (v !== undefined && !(OWNER_REPO.test(v) && !v.includes('://'))) return false;
  }
  return true;
}

/**
 * Code mode only replays read-only probes; anything else is refused at compile and at replay.
 * Mirrors read_only() in contrib/mac/code_mode.py: no NUL or line breaks, no git option that
 * can run code or write a file, no gh browser mode, and -R/--repo exactly OWNER/REPO.
 */
export function isReadOnlyArgv(argv: readonly string[]): boolean {
  if (argv.length === 0 || argv.some((a) => a.includes('\0') || /[\r\n]/.test(a))) return false;
  const [exe, a, b] = argv;
  if (exe === 'gh') {
    if (!GH_READ.has(a + ' ' + b)) return false;
    if (argv.slice(1).some((x) => x === '--web' || x.startsWith('--web=') || GH_WEB.test(x))) return false;
    return ghRepoOk(argv);
  }
  if (exe === 'git') {
    if (argv.slice(1).some((x) => GIT_BAD_PREFIXES.some((p) => x.startsWith(p)))) return false;
    const sub = a === '-C' ? argv[3] : a;
    return sub !== undefined && GIT_READ.has(sub);
  }
  return false;
}

export function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let cur: unknown = value;
  for (const key of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^[0-9]+$/.test(key)) cur = cur[Number(key)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}

/** Fill {name} and {step.path} placeholders; returns null when one is unresolved. */
export function fill(text: string, vars: Record<string, string>, outputs: Record<string, unknown> = {}): string | null {
  let missing = false;
  const out = text.replace(/\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\}/g, (_m, name: string) => {
    if (name in vars) return vars[name] as string;
    const dot = name.indexOf('.');
    if (dot > 0) {
      const v = getPath(outputs[name.slice(0, dot)], name.slice(dot + 1));
      if (typeof v === 'string' || typeof v === 'number') return String(v);
    }
    missing = true;
    return '';
  });
  return missing ? null : out;
}

function testField(v: unknown, t: FieldTest, vars: Record<string, string>): boolean {
  const f = (x: unknown): string => fill(String(x), vars) ?? '\u0000';
  if (t.eq !== undefined && String(v) !== f(t.eq)) return false;
  if (t.in !== undefined && !t.in.map(f).includes(String(v))) return false;
  if (t.re !== undefined && !new RegExp(f(t.re)).test(String(v ?? ''))) return false;
  if (t.nre !== undefined && new RegExp(f(t.nre)).test(String(v ?? ''))) return false;
  if (t.gt !== undefined && !(Number(v) > Number(f(t.gt)))) return false;
  if (t.nonempty !== undefined) {
    const has = Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && String(v) !== '';
    if (has !== t.nonempty) return false;
  }
  return true;
}

export function testPred(value: unknown, pred: Pred | undefined, vars: Record<string, string>): boolean {
  if (!pred) return true;
  return Object.entries(pred).every(([field, t]) => testField(getPath(value, field), t, vars));
}

/** -> captures when the condition holds, null when it does not. */
export function evalCond(c: Cond, outputs: Record<string, unknown>, vars: Record<string, string>): Record<string, string> | null {
  const v = getPath(outputs[c.step], c.path);
  const grab = (el: unknown): Record<string, string> => {
    if (!c.capture) return {};
    const x = getPath(el, c.capture.field);
    return x === undefined || x === null ? {} : { [c.capture.name]: String(x) };
  };
  if (c.op === 'value') return testPred(v, c.test, vars) ? grab(v) : null;
  if (!Array.isArray(v)) return null;
  if (c.op === 'some') {
    const el = v.find((e) => testPred(e, c.where, vars) && testPred(e, c.test, vars));
    return el === undefined ? null : grab(el);
  }
  const el = v.find((e) => testPred(e, c.where, vars));
  return el !== undefined && testPred(el, c.test, vars) ? grab(el) : null;
}

export function extractParams(t: ScriptTemplate, job: string, prompt: string): { params: Record<string, string>; missing: string[] } {
  const params: Record<string, string> = { job };
  const missing: string[] = [];
  for (const [name, spec] of Object.entries(t.params)) {
    const text = spec.from === 'job' ? job : spec.from === 'prompt' ? prompt : job + '\n' + prompt;
    const m = new RegExp(spec.re).exec(text);
    const v = m?.[spec.group ?? 1] ?? spec.default;
    if (v === undefined) {
      if (spec.required) missing.push(name);
    } else params[name] = v;
  }
  return { params, missing };
}

function clip(v: unknown): unknown {
  const s = JSON.stringify(v);
  return s !== undefined && s.length > 4000 ? s.slice(0, 4000) + '…' : v;
}

export interface ReplayInput {
  job: string;
  prompt: string;
}

export async function replay(
  script: CompiledScript,
  input: ReplayInput,
  runner: Runner,
  now: () => number = () => Date.now(),
): Promise<ReplayResult> {
  const t0 = now();
  const { params, missing } = extractParams(script, input.job, input.prompt);
  const steps: StepResult[] = [];
  const outputs: Record<string, unknown> = {};
  const done = (verdict: 'noop' | 'fallback', reason: string, drift = false): ReplayResult => ({
    schema: CODEMODE_REPLAY_SCHEMA,
    job: input.job,
    family: script.family,
    version: script.version,
    verdict,
    reason,
    drift,
    wallMs: Math.max(0, now() - t0),
    steps,
    params,
    facts: Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, clip(v)])),
  });
  if (missing.length) return done('fallback', 'param_missing:' + missing.join(','));

  for (const step of script.steps) {
    const argv = step.argv.map((a) => fill(a, params, outputs));
    if (argv.some((a) => a === null)) return done('fallback', 'unresolved:' + step.id, true);
    const filled = argv as string[];
    if (!isReadOnlyArgv(filled)) return done('fallback', 'refused_write:' + step.id, true);
    const s0 = now();
    let res;
    try {
      res = await runner(filled, step.timeoutS);
    } catch (e) {
      res = { exit: null, stdout: '', error: e instanceof Error ? e.message : String(e) };
    }
    const r: StepResult = { id: step.id, exit: res.exit, ms: Math.max(0, now() - s0), ok: res.exit === 0 };
    if (res.error) r.error = res.error.slice(0, 200);
    steps.push(r);
    if (res.error === 'timeout') return done('fallback', 'step_timeout:' + step.id); // load, not drift
    if (!r.ok) return done('fallback', 'step_failed:' + step.id, true);
    if (step.parse === 'json') {
      try {
        outputs[step.id] = JSON.parse(res.stdout);
      } catch {
        r.ok = false;
        return done('fallback', 'unparseable:' + step.id, true);
      }
    } else outputs[step.id] = res.stdout;

    for (const rule of script.rules) {
      if (!rule.when.every((c) => c.step in outputs)) continue;
      const caps: Record<string, string> = {};
      let ok = true;
      for (const c of rule.when) {
        const got = evalCond(c, outputs, { ...params, ...caps });
        if (!got) { ok = false; break; }
        Object.assign(caps, got);
      }
      if (ok) {
        const reason = fill(rule.reason, { ...params, ...caps }, outputs);
        if (reason !== null) return done('noop', reason);
      }
    }
  }
  return done('fallback', 'no_rule_matched');
}

/** Spawns the probe with no shell and a hard timeout; stdout capped at 4 MB. */
export const spawnRunner: Runner = (argv, timeoutS) =>
  new Promise((resolve) => {
    const [exe, ...args] = argv as [string, ...string[]];
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' } });
    let out = '';
    let settled = false;
    const finish = (r: { exit: number | null; stdout: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ exit: null, stdout: out, error: 'timeout' });
    }, timeoutS * 1000);
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < 4_000_000) out += d.toString('utf8');
    });
    child.on('error', (e) => finish({ exit: null, stdout: out, error: e.message }));
    child.on('close', (code) => finish({ exit: code, stdout: out }));
  });
