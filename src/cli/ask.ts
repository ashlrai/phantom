/**
 * CLI handler for `ashlr ask "<question>"`.
 *
 * Performs LOCAL RAG across the indexed portfolio and prints the synthesized
 * answer with cited sources. All code stays on-machine by default — cloud is
 * NEVER used unless --allow-cloud is explicitly passed AND a key exists.
 *
 * Usage:
 *   ashlr ask "<question>" [--repo <path>] [--allow-cloud] [--json]
 *   ashlr ask status [--jobs <path>] [--json]
 *
 * `status` reads the local metrics jobs ledger and prints the ask.status.v1
 * event stream derived from it (queued -> ... -> merged per ask job).
 *
 * Exit codes: 0 success, 1 error, 2 bad usage.
 */

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { pad, makeColors, isTty } from './ui.js';
import { cliErrorMessage, writeCliError } from './errors.js';
import { isEnrolled } from '../core/sandbox/policy.js';
import { deriveAskStatusEvents, type AskStatusEvent } from '../core/ask/status-stream.js';

// ─── Lazy imports (graceful degradation if M25 modules not yet built) ────────

type AskFn = (
  question: string,
  opts: { repo?: string; allowCloud: boolean },
) => Promise<import('../core/types.js').AskResult>;

let _ask: AskFn | null | undefined = undefined;

async function importAsk(): Promise<AskFn | null> {
  if (_ask === undefined) {
    try {
      const mod = (await import('../core/knowledge/ask.js')) as { ask: AskFn };
      _ask = mod.ask;
    } catch {
      _ask = null;
    }
  }
  return _ask ?? null;
}

// ─── Arg parsing ─────────────────────────────────────────────────────────────

interface ParsedAskArgs {
  question: string;
  repo: string | undefined;
  allowCloud: boolean;
  json: boolean;
  help: boolean;
  error: string | undefined;
}

function parseAskArgs(args: string[]): ParsedAskArgs {
  let question: string | undefined;
  let repo: string | undefined;
  let allowCloud = false;
  let json = false;
  let help = false;
  let error: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      help = true;
    } else if (a === '--allow-cloud') {
      allowCloud = true;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--repo') {
      const next = args[++i];
      if (!next || next.startsWith('--')) {
        error = '--repo requires a path argument, e.g. `phm ask --repo . "<question>"`';
        break;
      }
      repo = next;
    } else if (!a.startsWith('--')) {
      // Positional: the question
      if (question === undefined) {
        question = a;
      } else {
        // Multiple positional args — join them as the question
        question = question + ' ' + a;
      }
    } else {
      error = `Unknown flag: ${a} (ask accepts --repo <path>, --allow-cloud and --json; quote the question if it starts with --)`;
      break;
    }
  }

  if (!error && !help && !question) {
    error = 'A question is required. Run `phm ask "<question>"`, e.g. `phm ask "where is the config loaded?"`';
  }

  return { question: question ?? '', repo, allowCloud, json, help, error };
}

// ─── Help ─────────────────────────────────────────────────────────────────────

function printHelp(): void {
  const tty = isTty();
  const { bold, cyan, dim, gray } = makeColors(tty);
  const out = (s = '') => process.stdout.write(s + '\n');

  out('');
  out(bold('  ashlr ask') + dim(' — LOCAL RAG across the indexed portfolio'));
  out('');
  out('  ' + bold('Usage:'));
  out(`    ${cyan('ashlr ask "<question>"')} [--repo <path>] [--allow-cloud] [--json]`);
  out(`    ${cyan('ashlr ask status')} [--jobs <path>] [--json]`);
  out('');
  out('  ' + bold('Options:'));

  const opts: [string, string][] = [
    ['--repo <path>', 'Scope the search to a single enrolled repo (absolute path).'],
    ['--allow-cloud', 'Allow cloud model for synthesis if local is unavailable. SENDS CODE TO CLOUD.'],
    ['--json',        'Emit AskResult as JSON on stdout instead of human-readable output.'],
    ['--jobs <path>', 'status: metrics jobs ledger (default ~/.ashlr/metrics/jobs.jsonl).'],
    ['--help',        'Show this help.'],
  ];
  const w = Math.max(...opts.map(([f]) => f.length));
  for (const [flag, desc] of opts) {
    out(`    ${cyan(pad(flag, w))}  ${desc}`);
  }

  out('');
  out('  ' + bold('Examples:'));
  out(`    ${cyan('ashlr ask "how does the orchestrator handle retries"')}`);
  out(`    ${cyan('ashlr ask "what deps are shared across repos"')}`);
  out(`    ${cyan('ashlr ask "where is auth logic" --repo ~/projects/my-app')}`);
  out(`    ${cyan('ashlr ask "summarize the run pipeline" --json')}`);
  out(`    ${cyan('ashlr ask status --json')}`);
  out('');
  out('  ' + gray('Run `ashlr knowledge build` first to index enrolled repos.'));
  out('');
}

// ─── Human-readable output ───────────────────────────────────────────────────

function printAskHuman(result: import('../core/types.js').AskResult): void {
  const tty = isTty();
  const { bold, cyan, dim, green, yellow, gray } = makeColors(tty);
  const out = (s = '') => process.stdout.write(s + '\n');

  out('');
  out(bold('  Answer') + gray(` [${result.method} · ${result.local ? 'local' : 'cloud'}]`));
  out('');

  // Indent the answer body
  const lines = result.answer.split('\n');
  for (const line of lines) {
    out('  ' + line);
  }
  out('');

  if (result.sources.length === 0) {
    out(dim('  (no sources cited)'));
    out('');
    return;
  }

  out(bold('  Sources:'));
  const srcW = Math.max(
    ...result.sources.map(s => `${s.repo}:${s.file}`.length),
    12,
  );
  for (const src of result.sources) {
    const loc = `${src.repo}:${src.file}`;
    const lineRef = src.line > 0 ? yellow(`L${src.line}`) : dim('—');
    out(`    ${cyan(pad(loc, srcW))}  ${lineRef}`);
  }
  out('');

  if (!result.local) {
    out(green('  ') + yellow('Note: answer was synthesized using a CLOUD model (--allow-cloud was set).'));
    out('');
  }
}

// ─── ask status: the ask.status.v1 stream from metrics/jobs.jsonl ────────────

function defaultJobsPath(): string {
  return path.join(process.env.ASHLR_HOME ?? path.join(homedir(), '.ashlr'), 'metrics', 'jobs.jsonl');
}

const STATUS_USAGE = 'Usage: ashlr ask status [--jobs <path>] [--json]';

function askStatusError(message: string, why: string, fix: string): string {
  return `error: ${message}\nwhy: ${why}\nfix: ${fix}\n`;
}

function colorState(state: AskStatusEvent['state'], text: string, c: ReturnType<typeof makeColors>): string {
  if (state === 'merged') return c.green(text);
  if (state === 'failed' || state === 'reverted' || state === 'refused') return c.red(text);
  if (state === 'running' || state === 'verifying' || state === 'in_merge_queue') return c.yellow(text);
  return c.dim(text);
}

function printStatusHuman(events: AskStatusEvent[], source: string): void {
  const tty = isTty();
  const colors = makeColors(tty);
  const { bold, cyan, dim, gray } = colors;
  const out = (s = '') => process.stdout.write(s + '\n');

  out('');
  out(bold('  Ask status stream') + gray(`  ${source}`));
  out('');
  if (events.length === 0) {
    out(dim('  (no ask.status.v1 events derived)'));
    out('');
    return;
  }
  const stateW = Math.max(...events.map((e) => e.state.length), 7);
  const idW = Math.max(...events.map((e) => (e.job_id ?? e.ask_id).length));
  for (const e of events) {
    const extras: string[] = [];
    if (e.ask_id !== e.job_id) extras.push(`ask=${e.ask_id}`);
    if (e.pool !== null) extras.push(`pool=${e.pool}`);
    if (e.pr_url !== null) extras.push(e.pr_url);
    else if (e.pr !== null) extras.push(`pr=${e.pr}`);
    if (e.reason !== null) extras.push(`reason=${e.reason}`);
    if (e.wall_s !== null) extras.push(`wall=${e.wall_s}s`);
    out(`    ${dim(e.ts)}  ${colorState(e.state, pad(e.state, stateW), colors)}` +
      `  ${cyan(pad(e.job_id ?? e.ask_id, idW))}` +
      (extras.length ? `  ${dim(extras.join('  '))}` : ''));
  }
  out('');
}

/**
 * `ashlr ask status [--jobs <path>] [--json]` — derive the ask.status.v1 event
 * stream from the metrics jobs ledger. Local read only: no model, no network.
 */
async function cmdAskStatus(args: string[]): Promise<number> {
  let jobsPath: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') {
      process.stdout.write(STATUS_USAGE + '\n');
      return 0;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--jobs') {
      const next = args[++i];
      if (!next || next.startsWith('--')) {
        process.stderr.write(askStatusError(
          '--jobs requires a path argument',
          'The status command reads one jobs ledger file, so it needs the path after `--jobs`.',
          `Run \`${STATUS_USAGE}\` or omit \`--jobs\` to use ${defaultJobsPath()}.`,
        ));
        return 2;
      }
      jobsPath = next;
    } else {
      process.stderr.write(askStatusError(
        `Unknown flag: ${a}`,
        'The status subcommand accepts only `--jobs`, `--json`, and `--help`.',
        `Run \`${STATUS_USAGE}\` to see the supported flags.`,
      ));
      return 2;
    }
  }
  const source = jobsPath ?? defaultJobsPath();
  let events: AskStatusEvent[];
  try {
    events = deriveAskStatusEvents(await readFile(source, 'utf8'));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    process.stderr.write(missing
      ? askStatusError(
        `no metrics jobs ledger at ${source}`,
        'The ask status stream is derived from the jobs ledger, and that file is missing.',
        'Run `phm ask` first to create ask jobs, or point `--jobs` at an existing metrics/jobs.jsonl ledger.',
      )
      : askStatusError(
        'cannot derive ask status stream',
        'The jobs ledger exists, but Phantom could not parse or read it cleanly.',
        'Run `phm doctor`, then retry `ashlr ask status --jobs <path> --json` once the ledger is readable.',
      ));
    return 1;
  }
  if (json) {
    for (const event of events) process.stdout.write(JSON.stringify(event) + '\n');
  } else {
    printStatusHuman(events, source);
  }
  return 0;
}

// ─── Main export ─────────────────────────────────────────────────────────────

/**
 * `ashlr ask "<question>" [--repo <path>] [--allow-cloud] [--json]`
 *
 * LOCAL RAG over the indexed portfolio. Default path: local model only, all
 * code stays on-machine. --allow-cloud opts into cloud synthesis (prints a
 * clear warning before sending code off-machine).
 *
 * Exit codes: 0 success, 1 runtime error, 2 bad usage.
 */
export async function cmdAsk(args: string[]): Promise<number> {
  if (args[0] === 'status') return cmdAskStatus(args.slice(1));
  const parsed = parseAskArgs(args);

  if (parsed.help) {
    printHelp();
    return 0;
  }

  if (parsed.error) {
    process.stderr.write('error: ' + parsed.error + '\n');
    process.stderr.write('Run `phm ask --help` for usage.\n');
    return 2;
  }

  const tty = isTty();
  const { bold, yellow, red, dim, cyan } = makeColors(tty);

  // ── ENROLLMENT-SCOPED: reject a non-enrolled --repo before any retrieval ──
  // (docs/contracts/CONTRACT-M25.md invariant 3: ask is enrolled-repos-only.) Resolve to absolute
  // and validate; loadChunks would silently return [] otherwise.
  let scopedRepo: string | undefined = parsed.repo;
  if (parsed.repo !== undefined) {
    const abs = path.resolve(parsed.repo);
    if (!isEnrolled(abs)) {
      process.stderr.write(
        red('error: ') +
        `not enrolled: ${parsed.repo}\n` +
        '       ask is scoped to enrolled repos. Enroll it with `phm enroll add <path>`, then retry.\n',
      );
      return 1;
    }
    scopedRepo = abs;
  }

  // ── Privacy warning for --allow-cloud ────────────────────────────────────
  if (parsed.allowCloud && !parsed.json) {
    process.stderr.write(
      yellow('warning: ') +
      '--allow-cloud is set — repository code chunks MAY be sent to a cloud model for synthesis.\n' +
      '         Omit --allow-cloud to keep all code on-machine (default).\n',
    );
  }

  // ── Load the ask module ───────────────────────────────────────────────────
  const askFn = await importAsk();
  if (!askFn) {
    process.stderr.write(
      red('error: ') +
      '`phm ask` could not load its knowledge module, so this Phantom install looks incomplete or out of date.\n' +
      '       Run `phm update` (from a source checkout: `npm ci && npm run build`).\n',
    );
    return 1;
  }

  // ── Execute ───────────────────────────────────────────────────────────────
  let result: import('../core/types.js').AskResult;
  try {
    result = await askFn(parsed.question, {
      repo: scopedRepo,
      allowCloud: parsed.allowCloud,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    // Hint when nothing is indexed yet
    if (
      msg.toLowerCase().includes('no chunks') ||
      msg.toLowerCase().includes('not indexed') ||
      msg.toLowerCase().includes('empty')
    ) {
      process.stderr.write(
        red('error: ') + 'No knowledge indexed yet.\n' +
        dim('  Run ') + cyan('phm knowledge build') + dim(' to index enrolled repos first, then retry.\n'),
      );
      return 1;
    }

    writeCliError(
      `Ask could not answer (${cliErrorMessage(err)}). ` +
      'Check the local model with `phm doctor`, then retry (`phm --debug ask` for a stack trace).',
      err,
    );
    return 1;
  }

  // ── No chunks found: hint to build ───────────────────────────────────────
  if (result.sources.length === 0 && !result.answer.trim()) {
    if (parsed.json) {
      process.stdout.write(JSON.stringify(result) + '\n');
    } else {
      process.stderr.write(
        dim('No knowledge indexed') +
        (parsed.repo ? ` for repo: ${parsed.repo}` : '') + '.\n',
      );
      process.stderr.write(
        dim('  Run ') + cyan('ashlr knowledge build') +
        (parsed.repo ? ` --repo ${parsed.repo}` : '') +
        dim(' to index enrolled repos.\n'),
      );
    }
    return 1;
  }

  // ── Output ────────────────────────────────────────────────────────────────
  if (parsed.json) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    // Hint when nothing is indexed but the module returned something
    if (result.sources.length === 0) {
      process.stderr.write(
        bold('Hint: ') +
        dim('no sources found — run ') +
        cyan('ashlr knowledge build') +
        dim(' to index enrolled repos.\n'),
      );
    }
    printAskHuman(result);
  }

  return 0;
}
