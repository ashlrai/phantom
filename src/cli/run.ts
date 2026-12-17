/**
 * `ashlr run` and `ashlr runs` CLI commands.
 *
 * `ashlr run "<goal>" [--budget N] [--max-steps N] [--parallel N]
 *   [--engine builtin|ashlrcode|aw|claude] [--allow-cloud] [--no-tools]
 *   [--resume <id>] [--json] [--no-memory] [--stream|--no-stream] [--no-capture]`
 *
 * Subcommand `ashlr run show <id>` prints a saved run.
 *
 * `ashlr runs [--json]` — list past runs.
 *
 * Exit codes:
 *   0  success
 *   1  run failed / aborted / not-found
 *   2  bad usage
 *   3  local-first cloud refusal
 */

import type { AshlrConfig, EngineId, RunOptions, RunState, RunTask, RunStep } from '../core/types.js';
import { isRouterModelFlag } from '../core/router-gateway/config.js';
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_STEPS,
  DEFAULT_PARALLEL,
} from '../core/run/orchestrator.js';

// ---------------------------------------------------------------------------
// Lazy imports — core/run modules are built by other M4/M11 agents
// ---------------------------------------------------------------------------

async function importOrchestrator() {
  return import('../core/run/orchestrator.js') as Promise<{
    runGoal: (goal: string, cfg: import('../core/types.js').AshlrConfig, opts: RunOptions) => Promise<RunState>;
    loadRun: (id: string) => RunState | null;
    listRuns: () => RunState[];
  }>;
}

async function importConfig() {
  return import('../core/config.js') as Promise<{
    loadConfig: () => import('../core/types.js').AshlrConfig;
  }>;
}

type StreamingMod = {
  nullSink: () => (e: import('../core/types.js').RunStreamEvent) => void;
  makeCliSink: (opts: { json: boolean }) => (e: import('../core/types.js').RunStreamEvent) => void;
};

/**
 * Lazily import streaming.ts (M11 — written by streaming agent).
 * Falls back gracefully: if the module isn't present yet, returns stubs
 * so the CLI can still run without the streaming module landing first.
 */
async function importStreaming(): Promise<StreamingMod> {
  try {
    return await import('../core/run/streaming.js') as StreamingMod;
  } catch {
    // streaming.ts not yet present (other agent hasn't landed it); return stubs
    const noop = () => (_e: import('../core/types.js').RunStreamEvent) => { /* no-op */ };
    return { nullSink: noop, makeCliSink: noop };
  }
}

// ---------------------------------------------------------------------------
// ANSI helpers (non-TTY safe)
// ---------------------------------------------------------------------------

import { pad, makeColors, isTty, isStderrTty } from './ui.js';
import { cliErrorMessage, reportCliError, unknownOptionError } from './errors.js';
import { parsePositiveInt } from './args.js';
import { resolveEngineSpec } from '../core/run/engine-registry.js';
import { claudeSandboxHostRefusal } from './run-preflight.js';
import { isStaleRunning } from '../core/run/run-staleness.js';

const { bold, dim, red, green, yellow, cyan, gray } = makeColors(isTty());

// Stderr equivalents (respect stderr TTY)
const seColors = makeColors(isStderrTty());
const seDim    = seColors.dim;
const seCyan   = seColors.cyan;
const seGray   = seColors.gray;

function reportRunConfigError(error: unknown): number {
  reportCliError(
    `Could not load Phantom configuration (${cliErrorMessage(error)}). ` +
    'Fix or move aside ~/.ashlr/config.json (under $ASHLR_HOME when set), then verify with `phm config list` or `phm doctor`.',
    error,
  );
  return 1;
}

function reportOrchestratorUnavailable(command: 'run' | 'runs', error: unknown): number {
  reportCliError(
    `\`phm ${command}\` could not load the run orchestrator, so this Phantom install looks incomplete or out of date. ` +
    `Run \`phm update\` (from a source checkout: \`npm ci && npm run build\`), or \`phm --debug ${command}\` for a stack trace.`,
    error,
  );
  return 1;
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

interface ParsedRunArgs {
  subcommand: 'run' | 'show';
  goal?: string;
  showId?: string;
  budget?: number;
  maxSteps?: number;
  parallel?: number;
  engine?: string;
  allowCloud: boolean;
  noTools: boolean;
  noMemory: boolean;
  resumeId?: string;
  json: boolean;
  /** Whether to stream live progress. Defaults to true when stderr is a TTY. */
  stream: boolean;
  /** Enable the optional cheap model verification check after each task (M11). */
  verifyModel: boolean;
  /** Skip auto-capture of this run to the genome (M16). */
  noCapture: boolean;
  /** M42: enable the in-process sandboxed engineering tool surface. Optional. */
  engineer?: boolean;
  /** M42: additionally enable bash/exec engineering tools (requires --engineer). */
  allowBash?: boolean;
  /** M45: run an external --engine (claude|codex) sandboxed (diff → inbox). */
  sandboxEngine?: boolean;
  /** Bypass an over-cap spend-governance block (M19). Optional — defaults false. */
  overBudget?: boolean;
  /** M32: print a pre-flight cost estimate and exit without running. */
  estimate?: boolean;
  usageError?: string;
}

export function parseRunArgs(args: string[], cfg?: AshlrConfig): ParsedRunArgs {
  // Handle `run show <id>` subcommand
  if (args[0] === 'show') {
    const showId = args[1];
    if (!showId) {
      return {
        subcommand: 'run',
        allowCloud: false,
        noTools: false,
        noMemory: false,
        json: false,
        stream: false,
        verifyModel: false,
        noCapture: false,
        usageError: '`phm run show` requires a run id. Run `phm runs` to list saved runs, then `phm run show <id>`.',
      };
    }
    return { subcommand: 'show', showId, allowCloud: false, noTools: false, noMemory: false, json: false, stream: false, verifyModel: false, noCapture: false };
  }

  const result: ParsedRunArgs = {
    subcommand: 'run',
    allowCloud: false,
    noTools: false,
    noMemory: false,
    json: false,
    // Default: stream ON when stderr is a TTY (overridden by --stream/--no-stream)
    stream: Boolean(process.stderr.isTTY),
    // Default: heuristic-only verification (no extra model calls). --verify-model enables it.
    verifyModel: false,
    // Default: genome auto-capture is ON; --no-capture disables it for this run.
    noCapture: false,
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;

    if (arg === '--stream') {
      result.stream = true;
      i++;
    } else if (arg === '--no-stream') {
      result.stream = false;
      i++;
    } else if (arg === '--allow-cloud') {
      result.allowCloud = true;
      i++;
    } else if (arg === '--no-tools') {
      result.noTools = true;
      i++;
    } else if (arg === '--no-memory') {
      result.noMemory = true;
      i++;
    } else if (arg === '--json') {
      result.json = true;
      i++;
    } else if (arg === '--verify-model') {
      result.verifyModel = true;
      i++;
    } else if (arg === '--engineer') {
      result.engineer = true;
      i++;
    } else if (arg === '--bash') {
      result.allowBash = true;
      i++;
    } else if (arg === '--sandbox-engine') {
      result.sandboxEngine = true;
      i++;
    } else if (arg === '--estimate') {
      result.estimate = true;
      i++;
    } else if (arg === '--budget') {
      const parsed = parsePositiveInt('budget', args[++i]);
      if ('error' in parsed) { result.usageError = parsed.error; return result; }
      result.budget = parsed.n;
      i++;
    } else if (arg === '--max-steps') {
      const parsed = parsePositiveInt('max-steps', args[++i]);
      if ('error' in parsed) { result.usageError = parsed.error; return result; }
      result.maxSteps = parsed.n;
      i++;
    } else if (arg === '--parallel') {
      const parsed = parsePositiveInt('parallel', args[++i]);
      if ('error' in parsed) { result.usageError = parsed.error; return result; }
      result.parallel = parsed.n;
      i++;
    } else if (arg === '--engine') {
      const val = args[++i];
      const spec = val ? resolveEngineSpec(val as EngineId, cfg) : undefined;
      if (!val || !spec) {
        result.usageError =
          `Invalid --engine value "${val ?? '(missing)'}": must be a registered engine id ` +
          '(builtin, ashlrcode, aw, claude, codex, or one configured in foundry.engines). Run `phm run --help` to see options.';
        return result;
      }
      // The original five explicit CLI choices retain their contract. Additional
      // providers/custom launchers require deliberate configuration as well as a
      // valid registry spec; arbitrary command names never reach runGoal here.
      if (!['builtin', 'ashlrcode', 'aw', 'claude', 'codex'].includes(val) && !cfg?.foundry?.allowedBackends?.includes(val as EngineId)) {
        result.usageError =
          `Engine "${val}" is not enabled in foundry.allowedBackends, so Phantom refused to launch it. ` +
          `Add "${val}" to foundry.allowedBackends in ~/.ashlr/config.json, then inspect with \`phm config list\`.`;
        return result;
      }
      result.engine = val;
      i++;
    } else if (arg === '--model') {
      const val = args[++i];
      if (!val) {
        result.usageError = '--model requires a model name (e.g. llama3.2:3b or auto). Run `phm models` to list available models.';
        return result;
      }
      // Consumed by provider-client.pickModel(); also honors the ASHLR_MODEL env var.
      process.env.ASHLR_MODEL = val;
      i++;
    } else if (arg === '--no-capture') {
      result.noCapture = true;
      i++;
    } else if (arg === '--over-budget') {
      // M19 spend-governance escape hatch — proceed even when over the period cap.
      result.overBudget = true;
      i++;
    } else if (arg === '--resume') {
      const val = args[++i];
      if (!val) {
        result.usageError = '--resume requires a run id so Phantom knows which run to continue. Run `phm runs` to list saved run ids.';
        return result;
      }
      result.resumeId = val;
      i++;
    } else if (!arg.startsWith('--')) {
      // positional = goal
      if (result.goal !== undefined) {
        result.usageError = `unexpected positional argument "${arg}". Quote multi-word goals as one string, e.g. \`phm run "<goal>"\`.`;
        return result;
      }
      result.goal = arg;
      i++;
    } else {
      result.usageError = `unknown flag: ${arg}. Run \`phm run --help\` to see supported options.`;
      return result;
    }
  }

  // API models have no CLI command. When automatic sandboxing was disabled,
  // refusing avoids silently falling back to builtin after an explicit choice.
  if (result.engine && resolveEngineSpec(result.engine as EngineId, cfg)?.kind === 'api-model' && cfg?.foundry?.sandboxExternal === false && !result.sandboxEngine && !result.estimate) {
    result.usageError =
      `Engine "${result.engine}" requires --sandbox-engine when foundry.sandboxExternal is false because API models have no local CLI. ` +
      `Re-run with \`phm run "${result.goal ?? '<goal>'}" --engine ${result.engine} --sandbox-engine\`.`;
    return result;
  }

  // goal is required unless --resume is set (resume re-uses stored goal)
  if (!result.goal && !result.resumeId) {
    result.usageError =
      'No goal provided. Run `phm run "<goal>"`, `phm run --resume <id>`, or `phm run --help` for options.';
  }

  return result;
}

// ---------------------------------------------------------------------------
// Step progress printer (goes to stderr when --json so stdout stays clean)
// ---------------------------------------------------------------------------

/**
 * Emit a step event line.  When jsonMode is true we write to stderr so stdout
 * remains a single JSON object at the end.
 */
function printStep(step: RunStep, taskGoal: string, jsonMode: boolean): void {
  const ts = new Date(step.ts).toLocaleTimeString('en-US', { hour12: false });
  const kindEmoji: Record<string, string> = {
    plan:       '📋',
    model:      '🤖',
    tool:       '🔧',
    synthesize: '✨',
  };
  const icon = kindEmoji[step.kind] ?? '·';
  const usageStr = step.usage
    ? seDim(` [${step.usage.tokensIn + step.usage.tokensOut} tok]`)
    : '';
  const line =
    `  ${seGray(ts)} ${icon} ${seCyan(`[${step.taskId}]`)} ${step.summary}${usageStr}` +
    (taskGoal ? ` ${seGray(`— ${taskGoal.slice(0, 60)}${taskGoal.length > 60 ? '…' : ''}`)}` : '');

  if (jsonMode) {
    process.stderr.write(line + '\n');
  } else {
    process.stdout.write(line + '\n');
  }
}

// ---------------------------------------------------------------------------
// Human summary renderer
// ---------------------------------------------------------------------------

function formatDuration(createdAt: string, updatedAt: string): string {
  const ms = new Date(updatedAt).getTime() - new Date(createdAt).getTime();
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.floor((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function statusColor(status: RunState['status'] | RunTask['status']): string {
  switch (status) {
    case 'done':    return green(status);
    case 'running': return cyan(status);
    case 'aborted': return yellow(status);
    case 'failed':  return red(status);
    case 'pending': return gray(status);
    case 'skipped': return dim(status);
    default:        return String(status);
  }
}

function printRunSummary(state: RunState): void {
  const { id, goal, engine, provider, status, usage, budget, tasks, result, createdAt, updatedAt } = state;

  const duration = formatDuration(createdAt, updatedAt);
  const totalTokens = usage.tokensIn + usage.tokensOut;

  console.log('');
  console.log(bold('  ashlr run') + gray(` — ${id}`));
  console.log('');
  console.log(`  ${bold('Goal:')}    ${goal}`);
  console.log(
    `  ${bold('Status:')}  ${statusColor(status)}` +
    (status === 'aborted' ? yellow('  ⚠ budget/step limit reached') : '') +
    (isStaleRunning(state) ? yellow(`  ⚠ stale: last update ${relativeTime(updatedAt)}, likely orphaned`) : ''),
  );
  console.log(`  ${bold('Engine:')}  ${engine}  ${dim('·')}  ${bold('Provider:')} ${cyan(provider)}`);
  console.log(`  ${bold('Duration:')} ${duration}`);
  console.log('');

  // ── Tasks table ──────────────────────────────────────────────────────────
  if (tasks.length > 0) {
    const idW     = Math.max(4, ...tasks.map(t => t.id.length));
    const statusW = 8;
    const tokW    = 7;
    const goalW   = 44;

    console.log(`  ${bold(pad('Tasks', 0))}`);
    console.log('');
    console.log(
      `  ${bold(pad('ID', idW))}  ${bold(pad('Status', statusW))}  ` +
      `${bold(pad('Tokens', tokW, 'right'))}  ${bold('Goal')}`,
    );
    console.log(
      `  ${'─'.repeat(idW)}  ${'─'.repeat(statusW)}  ${'─'.repeat(tokW)}  ${'─'.repeat(goalW)}`,
    );

    for (const t of tasks) {
      const tok = t.usage ? String(t.usage.tokensIn + t.usage.tokensOut) : '—';
      const goalTrunc = t.goal.length > goalW ? t.goal.slice(0, goalW - 1) + '…' : t.goal;
      const errorNote = t.error ? red(` ✗ ${t.error.slice(0, 40)}`) : '';
      console.log(
        `  ${pad(dim(t.id), idW)}  ${pad(statusColor(t.status), statusW)}  ` +
        `${pad(tok, tokW, 'right')}  ${goalTrunc}${errorNote}`,
      );
    }
    console.log('');
  }

  // ── Result ───────────────────────────────────────────────────────────────
  if (result) {
    console.log(`  ${bold('Result:')}`);
    // Indent result lines for readability
    const lines = result.split('\n');
    for (const line of lines) {
      console.log(`    ${line}`);
    }
    console.log('');
  }

  // ── Usage / cost summary ─────────────────────────────────────────────────
  const localProvider = /ollama|lmstudio/i.test(provider);
  const cloudNote = localProvider ? green('local — $0.00') : yellow('cloud provider');

  console.log(`  ${bold('Usage:')}`);
  console.log(`    Tokens in:   ${usage.tokensIn.toLocaleString()}`);
  console.log(`    Tokens out:  ${usage.tokensOut.toLocaleString()}`);
  console.log(`    Total:       ${totalTokens.toLocaleString()} / ${budget.maxTokens.toLocaleString()} max`);
  console.log(`    Steps:       ${usage.steps} / ${budget.maxSteps} max`);
  console.log(
    `    Est. cost:   ${usage.estCostUsd > 0 ? '$' + usage.estCostUsd.toFixed(6) : '$0.00'}  ${dim('·')}  ${cloudNote}`,
  );
  console.log(`    Provider:    ${cyan(provider)}`);
  console.log('');

  // ── Resume hint ──────────────────────────────────────────────────────────
  if (status === 'aborted' || status === 'failed') {
    console.log(
      `  ${yellow('Tip:')} resume this run with ${bold(`ashlr run --resume ${id}`)}`,
    );
    console.log('');
  }

  // ── Show hint ────────────────────────────────────────────────────────────
  console.log(dim(`  Run ID: ${id}  |  ashlr run show ${id}`));
  console.log('');
}

// ---------------------------------------------------------------------------
// Cloud refusal message
// ---------------------------------------------------------------------------

const CLOUD_REFUSAL_RE = /local.first|cloud.provider|allow.cloud|no local/i;

function isCloudRefusalError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return CLOUD_REFUSAL_RE.test(err.message);
}

function printCloudRefusal(err: Error, jsonMode: boolean): void {
  const cleanMessage = cliErrorMessage(err);
  const msg = [
    '',
    `  ${red('Local-first refusal:')} ${cleanMessage}`,
    '',
    `  ashlr run only uses LOCAL providers (Ollama / LM Studio) by default.`,
    `  To allow a cloud provider, pass ${bold('--allow-cloud')} and ensure the API key is set.`,
    '',
    `  Example: ashlr run "<goal>" --allow-cloud`,
    '',
  ].join('\n');

  if (jsonMode) {
    // --json promises a machine-readable result on stdout, refusal included.
    process.stdout.write(JSON.stringify({
      ok: false,
      status: 'refused',
      reason: 'local-first',
      error: cleanMessage,
      fix: [
        'Start a local model: ollama serve (or LM Studio\'s local server)',
        'Or re-run with --allow-cloud and the provider API key set',
      ],
    }, null, 2) + '\n');
    process.stderr.write(msg + '\n');
  } else {
    process.stdout.write(msg + '\n');
  }
}

// ---------------------------------------------------------------------------
// `run show <id>`
// ---------------------------------------------------------------------------

async function cmdRunShow(id: string, jsonMode: boolean): Promise<number> {
  const { loadRun } = await importOrchestrator();
  const state = loadRun(id);

  if (!state) {
    const msg =
      `Run "${id}" was not found in ~/.ashlr/runs (the id may be mistyped or old runs were cleared). ` +
      'Run `phm runs` to list available runs.';
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ error: msg }) + '\n');
    } else {
      reportCliError(msg);
    }
    return 1;
  }

  if (jsonMode) {
    process.stdout.write(JSON.stringify(state, null, 2) + '\n');
    return 0;
  }

  printRunSummary(state);
  return 0;
}

// ---------------------------------------------------------------------------
// `ashlr run` — main
// ---------------------------------------------------------------------------

/**
 * `ashlr run "<goal>" [--budget N] [--max-steps N] [--parallel N]
 *   [--engine builtin|ashlrcode|aw] [--allow-cloud] [--no-tools]
 *   [--resume <id>] [--json]`
 *
 * Also handles `ashlr run show <id>`.
 */
const RUN_VALUE_FLAGS = new Set(['--budget', '--max-steps', '--parallel', '--engine', '--model', '--resume']);

/** True when `--model` names the router (`auto` or `<lane>:<model>`), not a local tag. */
function routedModelFlag(args: readonly string[]): boolean {
  const at = args.indexOf('--model');
  const value = at === -1 ? undefined : args[at + 1];
  return value !== undefined && isRouterModelFlag(value);
}

/** `--help` / `-h` anywhere, outside a value flag's value. */
function wantsRunHelp(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (RUN_VALUE_FLAGS.has(arg)) { i++; continue; }
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

export async function cmdRun(args: string[]): Promise<number> {
  // Help shortcircuit, anywhere outside a flag value: `run --json -h` used to
  // start a run whose goal was "-h".
  if (args[0] === 'help' || wantsRunHelp(args)) {
    printRunHelp();
    return 0;
  }

  // `--model auto` or `--model <lane>:<model>` is one routed completion, not a goal run.
  // Loaded only for a routed model flag: the gateway is about 110 modules that
  // `phm run` on a local engine and `phm runs` never use.
  if (routedModelFlag(args)) return (await import('./router-gateway.js')).cmdRunRouted(args);

  let engineConfig: AshlrConfig | undefined;
  if (args.includes('--engine')) {
    try { engineConfig = (await importConfig()).loadConfig(); }
    catch (err) { return reportRunConfigError(err); }
  }
  const parsed = parseRunArgs(args, engineConfig);

  if (parsed.usageError) {
    reportCliError(parsed.usageError);
    return 2;
  }

  // Subcommand: show
  if (parsed.subcommand === 'show' && parsed.showId) {
    return cmdRunShow(parsed.showId, parsed.json);
  }

  // M32: --estimate — pre-flight cost prediction; prints and exits 0 (no run).
  if (parsed.estimate) {
    if (!parsed.goal) {
      reportCliError('--estimate requires a goal because cost prediction needs the prompt text. Run `phm run "<goal>" --estimate`.');
      return 2;
    }
    const { loadConfig } = await import('../core/config.js');
    const { estimateRun, renderEstimate } = await import('../core/observability/estimate.js');
    const est = await estimateRun(
      parsed.goal,
      { maxTokens: parsed.budget, allowCloud: parsed.allowCloud },
      loadConfig(),
    );
    if (parsed.json) {
      process.stdout.write(JSON.stringify(est, null, 2) + '\n');
    } else {
      process.stdout.write(renderEstimate(est) + '\n');
    }
    return 0;
  }

  const hostRefusal = claudeSandboxHostRefusal(
    parsed.engine, parsed.sandboxEngine ?? false, process.env, process.getuid?.());
  if (hostRefusal) {
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ ok: false, status: 'refused', ...hostRefusal }, null, 2) + '\n');
    }
    process.stderr.write(red('error: ') + hostRefusal.error + '\n' +
      hostRefusal.fix.map((f) => `  - ${f}\n`).join(''));
    return 2;
  }

  // Build RunOptions
  const opts: RunOptions = {
    allowCloud: parsed.allowCloud,
    tools:      !parsed.noTools,
    parallel:   parsed.parallel,
    engine:     parsed.engine,
    json:       parsed.json,
    resumeId:   parsed.resumeId,
    verifyModel: parsed.verifyModel,
    engineer:   parsed.engineer ?? false,
    allowBash:  parsed.allowBash ?? false,
    sandboxEngine: parsed.sandboxEngine ?? false,
  };

  if (parsed.budget !== undefined || parsed.maxSteps !== undefined) {
    opts.budget = {};
    if (parsed.budget !== undefined)   opts.budget.maxTokens = parsed.budget;
    if (parsed.maxSteps !== undefined) opts.budget.maxSteps  = parsed.maxSteps;
    if (parsed.allowCloud !== undefined) opts.budget.allowCloud = parsed.allowCloud;
  }

  // Determine goal — either explicit or from resumed run
  let goal = parsed.goal ?? '';

  // If --resume only (no goal), we need to load stored goal for display
  if (!goal && parsed.resumeId) {
    try {
      const { loadRun } = await importOrchestrator();
      const prior = loadRun(parsed.resumeId);
      if (!prior) {
        reportCliError(
          `Cannot resume run "${parsed.resumeId}" because no saved state exists in ~/.ashlr/runs. ` +
          'Run `phm runs` to list resumable runs.',
        );
        return 1;
      }
      goal = prior.goal;
    } catch (err) {
      reportCliError(
        `Could not load saved run "${parsed.resumeId}" because its state file could not be read (${cliErrorMessage(err)}). ` +
        `Run \`phm runs\` to inspect saved runs, or \`phm --debug run --resume ${parsed.resumeId}\` for a stack trace.`,
        err,
      );
      return 1;
    }
  }

  if (!parsed.json) {
    console.log('');
    console.log(bold('  ashlr run') + gray(`  — starting`));
    console.log(`  ${dim('Goal:')} ${goal}`);
    if (parsed.resumeId) {
      console.log(`  ${dim('Resuming:')} ${parsed.resumeId}`);
    }
    if (parsed.noMemory) {
      console.log(`  ${dim('Memory:')} disabled (--no-memory)`);
    }
    console.log('');
  } else {
    process.stderr.write(`[ashlr run] goal: ${goal}` + (parsed.resumeId ? ` (resuming ${parsed.resumeId})` : '') + '\n');
  }

  // Load config
  let cfg: import('../core/types.js').AshlrConfig;
  try {
    const { loadConfig } = await importConfig();
    cfg = engineConfig ?? loadConfig();
  } catch (err) {
    return reportRunConfigError(err);
  }

  // Load orchestrator
  let runGoal: (
    goal: string,
    cfg: import('../core/types.js').AshlrConfig,
    opts: RunOptions,
  ) => Promise<RunState>;

  try {
    const mod = await importOrchestrator();
    runGoal = mod.runGoal;
  } catch (err) {
    return reportOrchestratorUnavailable('run', err);
  }

  // Step callback — accumulate tasks map for goal lookup
  const taskGoalMap = new Map<string, string>();

  // M11: build a StreamSink for live progress rendering.
  // makeCliSink renders to stderr when --json (stdout stays clean JSON);
  // nullSink is used when --no-stream or non-TTY and flag not explicitly set.
  // Import is lazy/fault-tolerant — stubs returned when streaming.ts not yet present.
  type StreamSink = (e: import('../core/types.js').RunStreamEvent) => void;
  const streaming = await importStreaming();
  const sink: StreamSink = parsed.stream
    ? streaming.makeCliSink({ json: parsed.json })
    : streaming.nullSink();

  // Wire CLI progress via an optional __onStep side-channel on RunOptions:
  // the orchestrator calls it per step if present, else we just print the
  // final summary. Kept off the typed contract (extra props ignored at runtime).
  // M11: also attach the StreamSink as __sink so the orchestrator/agent-loop
  // can emit RunStreamEvents for live streaming (same escape-hatch pattern).
  const optsWithHook = opts as RunOptions & {
    __onStep?: (step: RunStep, tasks: RunTask[]) => void;
    __sink?: StreamSink;
    noMemory?: boolean;
    noCapture?: boolean;
    overBudget?: boolean;
  };

  optsWithHook.__sink = sink;

  optsWithHook.__onStep = (step: RunStep, tasks: RunTask[]) => {
    // Keep task goal map updated
    for (const t of tasks) {
      taskGoalMap.set(t.id, t.goal);
    }
    const taskGoal = taskGoalMap.get(step.taskId) ?? '';
    printStep(step, taskGoal, parsed.json);
  };

  // Pass --no-memory so the orchestrator skips genome injection.
  // Orchestrator checks: (cfg.genome?.injectOnRun ?? true) && !opts.noMemory
  if (parsed.noMemory) {
    optsWithHook.noMemory = true;
  }

  // Pass --no-capture so captureFromRun skips genome auto-capture for this run.
  if (parsed.noCapture) {
    optsWithHook.noCapture = true;
  }

  // Pass --over-budget so checkGovernance lets an over-cap run proceed (M19).
  if (parsed.overBudget) {
    optsWithHook.overBudget = true;
  }

  let state: RunState;
  try {
    state = await runGoal(goal, cfg, optsWithHook);
  } catch (err) {
    if (isCloudRefusalError(err)) {
      printCloudRefusal(err as Error, parsed.json);
      return 3;
    }
    const msg = cliErrorMessage(err);
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ ok: false, status: 'error', error: msg }, null, 2) + '\n');
    }
    reportCliError(
      `Run failed: ${msg}. Run \`phm doctor\` to check provider and config health, or \`phm --debug run "<goal>"\` for a stack trace.`,
      err,
    );
    return 1;
  }

  // Output
  if (parsed.json) {
    process.stdout.write(JSON.stringify(state, null, 2) + '\n');
  } else {
    printRunSummary(state);
  }

  // Exit code
  if (state.status === 'done') return 0;
  if (state.status === 'aborted') return 1;
  if (state.status === 'failed') return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// `ashlr runs` — list past runs
// ---------------------------------------------------------------------------

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const s  = Math.floor(ms / 1000);
  const m  = Math.floor(s  / 60);
  const h  = Math.floor(m  / 60);
  const d  = Math.floor(h  / 24);
  if (d > 0)  return `${d}d ago`;
  if (h > 0)  return `${h}h ago`;
  if (m > 0)  return `${m}m ago`;
  return `${s}s ago`;
}

/**
 * `ashlr runs [--json]` — list past runs.
 */
export async function cmdRuns(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    printRunsHelp();
    return 0;
  }
  const usageError = unknownOptionError('runs', args, { flags: ['--json'] });
  const operand = args.find(arg => !arg.startsWith('-'));
  if (usageError || operand) {
    // `phm runs show <id>` is a common guess; one run's detail lives under `phm run show`.
    reportCliError(usageError ?? `\`phm runs\` takes no arguments (got "${operand}"). To see one run, use \`phm run show <id>\`; \`phm runs\` lists them all.`);
    return 2;
  }
  const jsonMode = args.includes('--json');

  let listRuns: () => RunState[];
  try {
    const mod = await importOrchestrator();
    listRuns = mod.listRuns;
  } catch (err) {
    return reportOrchestratorUnavailable('runs', err);
  }

  const runs = listRuns();

  if (jsonMode) {
    process.stdout.write(JSON.stringify(runs, null, 2) + '\n');
    return 0;
  }

  if (runs.length === 0) {
    console.log('');
    console.log(`  ${dim('No past runs found.')} Start one with ${bold('ashlr run "<goal>"')}.`);
    console.log('');
    return 0;
  }

  const idW     = Math.max(4, ...runs.map(r => r.id.length));
  const statusW = 8;
  const tokW    = 8;
  const timeW   = 8;
  const goalW   = 48;

  console.log('');
  console.log(bold('  ashlr runs') + gray(`  — ${runs.length} run(s)`));
  console.log('');
  console.log(
    `  ${bold(pad('ID', idW))}  ${bold(pad('Status', statusW))}  ` +
    `${bold(pad('Tokens', tokW, 'right'))}  ${bold(pad('When', timeW))}  ${bold('Goal')}`,
  );
  console.log(
    `  ${'─'.repeat(idW)}  ${'─'.repeat(statusW)}  ${'─'.repeat(tokW)}  ${'─'.repeat(timeW)}  ${'─'.repeat(goalW)}`,
  );

  for (const r of runs) {
    const totalTokens = r.usage.tokensIn + r.usage.tokensOut;
    const goalTrunc   = r.goal.length > goalW ? r.goal.slice(0, goalW - 1) + '…' : r.goal;
    const when        = relativeTime(r.createdAt);

    console.log(
      `  ${pad(dim(r.id), idW)}  ${pad(isStaleRunning(r) ? yellow('stale') : statusColor(r.status), statusW)}  ` +
      `${pad(totalTokens.toLocaleString(), tokW, 'right')}  ${pad(gray(when), timeW)}  ${goalTrunc}`,
    );
  }

  console.log('');
  if (runs.some(r => isStaleRunning(r))) {
    console.log(dim('  stale = running with no update for 30+ min; its process likely crashed or was killed.'));
  }
  console.log(dim(`  Use 'ashlr run show <id>' to see details.`));
  console.log('');

  return 0;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printRunsHelp(): void {
  console.log('');
  console.log(bold('  ashlr runs') + dim(' - list past runs'));
  console.log('');
  console.log('  ' + bold('Usage:'));
  console.log('');
  console.log(`    ${cyan('ashlr runs [--json]')}   ${dim('list past runs (newest first); details via `ashlr run show <id>`')}`);
  console.log('');
}

function printRunHelp(): void {
  console.log('');
  console.log(bold('  ashlr run') + dim(' — local-first agent orchestrator'));
  console.log('');
  console.log('  ' + bold('Usage:'));
  console.log('');
  console.log(`    ashlr run ${cyan('"<goal>"')} [options]`);
  console.log(`    ashlr run show ${cyan('<id>')}`);
  console.log(`    ashlr runs [--json]`);
  console.log('');
  console.log('  ' + bold('Options:'));
  console.log('');

  const opts: [string, string][] = [
    ['--budget N',              `Max total tokens (in+out) before aborting (default: ${DEFAULT_MAX_TOKENS}).`],
    ['--max-steps N',           `Max agent steps before aborting (default: ${DEFAULT_MAX_STEPS}).`],
    ['--parallel N',            `Max independent tasks to run concurrently (default: ${DEFAULT_PARALLEL}).`],
    ['--engine <e>',            `Registered engine id (default: builtin); additional providers must be enabled in foundry.allowedBackends.`],
    ['--sandbox-engine',        `Run a registered CLI or API engine in a sandbox; its diff → inbox, never the live tree.`],
    ['--model <name>',          `Local model to use (default: smallest/fastest; or set ASHLR_MODEL).`],
    ['--model auto|<lane:model>', `One routed completion through the router gateway instead of a goal run (see phm router --help).`],
    ['--allow-cloud',           `Allow cloud provider if no local is available (requires API key).`],
    ['--no-tools',              `Disable MCP tool loading (faster; for simple goals).`],
    ['--no-memory',             `Skip genome recall injection into sub-agent prompts.`],
    ['--engineer',              `Give the local agent sandboxed edit tools (writes → inbox, never the live tree).`],
    ['--bash',                  `Reserved: refused until OS-enforced filesystem confinement is active.`],
    ['--resume <id>',           `Resume a previously aborted/incomplete run.`],
    ['--json',                  `Emit RunState JSON on stdout; progress goes to stderr.`],
    ['--stream',                `Stream live progress as it happens (default: on when stderr is a TTY).`],
    ['--no-stream',             `Disable live streaming; only print the final summary.`],
    ['--no-capture',            `Skip auto-capture of this run to the genome (M16 playbook).`],
  ];

  const optW = Math.max(...opts.map(([o]) => o.length));
  for (const [opt, desc] of opts) {
    console.log(`    ${cyan(pad(opt, optW))}  ${desc}`);
  }

  console.log('');
  console.log('  ' + bold('Examples:'));
  console.log('');
  console.log(`    ${gray('# Run a quick goal (local Ollama, no tools)')}`)
  console.log(`    ashlr run "Summarize the three most active repos" --no-tools`);
  console.log('');
  console.log(`    ${gray('# Full run with tight budget')}`)
  console.log(`    ashlr run "Audit for TODOs across dev-tools" --budget 8000 --max-steps 6`);
  console.log('');
  console.log(`    ${gray('# Run without genome memory injection')}`)
  console.log(`    ashlr run "One-off task" --no-memory`);
  console.log('');
  console.log(`    ${gray('# Resume an aborted run')}`)
  console.log(`    ashlr run --resume <id>`);
  console.log('');
  console.log(`    ${gray('# List past runs')}`)
  console.log(`    ashlr runs`);
  console.log('');
  console.log('  ' + bold('Safety:'));
  console.log('');
  console.log(`    ${dim('• LOCAL-FIRST: only Ollama / LM Studio by default.')}`);
  console.log(`    ${dim('• Budget is a HARD ceiling — exceeding it aborts cleanly.')}`);
  console.log(`    ${dim('• State persists to ~/.ashlr/runs/<id>.json (never touches repos).')}`);
  console.log(`    ${dim('• --no-memory disables genome context injection for this run.')}`);
  console.log(`    ${dim('• --no-capture disables genome auto-capture for this run.')}`);
  console.log('');
}
