#!/usr/bin/env node
/**
 * workflow-run-check.mjs — syntax-check the `run:` blocks of GitHub workflow
 * and composite-action YAML under the shell the runner resolves, closing the
 * gap the yaml syntax check leaves: it proves the file parses as YAML but
 * says nothing about the shell payload inside `run:`.
 *
 * For every step carrying a `run:` key the effective shell resolves the way
 * the runner does —
 *
 *   step.shell ?? job.defaults.run.shell ?? workflow.defaults.run.shell ??
 *   runner default (pwsh on Windows legs, bash elsewhere)
 *
 * — `${{ … }}` expressions are masked first (GitHub interpolates them before
 * the shell ever sees the text, so their content is not shell syntax), then
 * the remaining script is parsed with the matching grammar: `bash -n` for
 * bash/sh and PowerShell's Language.Parser.ParseFile for pwsh/powershell.
 * Nothing executes; the verdict is parse-only, matching the .sh/.ps1 checks.
 *
 * Honesty rules — unknown stays unknown, never a guessed verdict:
 *   - A step whose shell cannot be determined (an unresolvable `runs-on`
 *     expression, a self-hosted or mixed-OS matrix) is skipped and reported,
 *     never checked against the wrong grammar.
 *   - Steps whose `shell:` names an interpreter with no local grammar
 *     (python, node, custom commands) are skipped and reported.
 *   - `bash -n` is only a faithful oracle for the bash the local machine
 *     ships. GitHub runners use bash 5; where the local bash is older
 *     (macOS still ships 3.2) the bash-4-only constructs — `|&`, `&>>`,
 *     `>&>`, `;&`, `;;&`, `coproc NAME {`/`(` — cannot be proven locally, so
 *     those blocks skip instead of false-failing. Every other block still
 *     gets the parse.
 *   - pwsh/powershell blocks skip when no PowerShell host is installed.
 *   - A `run:` value that is a single `${{ … }}` expression has no static
 *     shell text and is skipped.
 *   - Files whose YAML does not parse are skipped here — the yaml syntax
 *     check owns that verdict.
 *
 * Usage: node scripts/workflow-run-check.mjs <workflow-or-action.yml>…
 * Prints FAIL lines for unparseable blocks, SKIP notes for what could not
 * be proven, and exits 1 on any failure. verify-changed.mjs spawns this as
 * the "workflow run-block check".
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from 'yaml';

const { parseAllDocuments } = pkg;

/** `${{ … }}` spans cannot nest a literal `}}`; non-greedy is the grammar. */
const GITHUB_EXPRESSION = /\$\{\{[\s\S]*?\}\}/g;
/** `runs-on: ${{ matrix.<prop> }}` — the only matrix indirection resolved. */
const MATRIX_REF = /^\$\{\{\s*matrix\.([A-Za-z_]\w*)\s*\}\}$/;
/**
 * Constructs GNU bash 4+ parses but bash 3.2's `bash -n` rejects — verified
 * against 3.2.57: `|&`, `&>>`, `>&>`, `;&`, `;;&`, and the `coproc` group
 * forms. (`&>` alone, `declare -A`, `mapfile`, `readarray`, `${var^^}`,
 * `wait -n` and `**` all still parse under 3.2, so they stay checked.)
 */
const BASH4_ONLY_SYNTAX = /\|&|&>>|>&>|;;&|;&|\bcoproc\s+(?:[A-Za-z_]\w*\s+)?[({]/;

const BASH_SHELLS = new Set(['bash', 'sh']);
const PWSH_SHELLS = new Set(['pwsh', 'powershell']);
/** Interpreters GitHub accepts that have no parse-only grammar here. */
const SKIP_SHELL_NAMES = new Set([
  'python', 'python3', 'node', 'nodejs', 'ruby', 'perl', 'cmd', 'bat', 'custom', 'deno', 'bun',
]);

/** Replace every `${{ … }}` expression with a token valid in bash and pwsh. */
export function maskGithubExpressions(script) {
  return script.replace(GITHUB_EXPRESSION, 'PHANTOM_GH_EXPR');
}

export function usesBash4OnlySyntax(script) {
  return BASH4_ONLY_SYNTAX.test(script);
}

function oneLine(text, cap = 80) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
}

/** Interpreter basename → shell kind, or null when unrecognized. */
function shellKindFromName(raw) {
  let name = String(raw ?? '').trim().toLowerCase();
  name = name.replace(/\.(?:exe|cmd|bat)$/, '');
  name = name.split(/[\\/]/).pop() ?? name;
  if (BASH_SHELLS.has(name)) return 'bash';
  if (PWSH_SHELLS.has(name)) return 'pwsh';
  return null;
}

/**
 * Classify a `shell:` value. GitHub's custom-shell syntax is
 * "<interpreter> <flags> {0}"; the interpreter is the first token before
 * the {0} placeholder, and a bare keyword is the builtin set. Anything else
 * — python/node/custom commands, expressions — reports an honest skip.
 */
export function classifyShellSpec(spec) {
  const text = String(spec ?? '').trim();
  if (text === '') return { kind: 'skip', reason: 'empty shell value' };
  const head = text.split('{0}')[0].trim();
  const first = (head.split(/\s+/)[0] ?? '').replace(/^["']+|["']+$/g, '');
  const kind = shellKindFromName(first);
  if (kind !== null) return { kind };
  const name = first.toLowerCase();
  if (SKIP_SHELL_NAMES.has(name) || /^(?:python|node|ruby|perl|deno|bun)\d*$/.test(name)) {
    return { kind: 'skip', reason: `shell interpreter '${name}' has no local parse check` };
  }
  return { kind: 'skip', reason: `unrecognized shell '${oneLine(text, 48)}'` };
}

/** Literal runner label → 'windows' | 'posix' | null (indeterminate). */
function literalRunnerOs(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === '') return null;
  if (text.includes('windows')) return 'windows';
  if (/ubuntu|macos|debian|linux/.test(text)) return 'posix';
  return null;
}

/** Collect the scalar values a `matrix.<prop>` reference can expand to. */
function matrixValues(matrix, prop) {
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) return null;
  const values = [];
  const direct = matrix[prop];
  if (Array.isArray(direct)) values.push(...direct);
  else if (direct !== undefined && direct !== null) values.push(direct);
  if (Array.isArray(matrix.include)) {
    for (const entry of matrix.include) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry[prop] !== undefined) {
        values.push(entry[prop]);
      }
    }
  }
  return values.length > 0 ? values : null;
}

/**
 * Resolve a job's `runs-on` to 'windows' | 'posix' | null. Literal labels
 * classify directly; a bare `${{ matrix.<prop> }}` expands through the
 * job's strategy.matrix (array or include list). Anything else — other
 * expressions, self-hosted labels, mixed-OS legs — is indeterminate
 * because the per-leg default shell differs.
 */
export function resolveRunsOn(runsOn, matrix) {
  const entries = Array.isArray(runsOn) ? runsOn : [runsOn];
  const kinds = new Set();
  for (const entry of entries) {
    if (entry === undefined || entry === null) return null;
    const text = String(entry).trim();
    const ref = MATRIX_REF.exec(text);
    let values;
    if (ref !== null) {
      values = matrixValues(matrix, ref[1]);
      if (values === null) return null;
    } else if (text.includes('${{')) {
      return null;
    } else {
      values = [text];
    }
    for (const value of values) {
      const os = literalRunnerOs(value);
      if (os === null) return null;
      kinds.add(os);
    }
  }
  if (kinds.size !== 1) return null;
  return kinds.has('windows') ? 'windows' : 'posix';
}

/**
 * Effective shell for one `run:` step: explicit `shell:` (step, then job
 * defaults, then workflow defaults) wins; otherwise the runner default —
 * pwsh on Windows legs, bash elsewhere — or an honest skip when the runner
 * OS cannot be determined.
 */
export function resolveStepShell(step, jobShell, workflowShell, runnerOs) {
  const spec = step?.shell ?? jobShell ?? workflowShell;
  if (spec !== undefined && spec !== null) return classifyShellSpec(spec);
  if (runnerOs === 'windows') return { kind: 'pwsh' };
  if (runnerOs === 'posix') return { kind: 'bash' };
  return { kind: 'skip', reason: 'no shell: and runner OS indeterminate' };
}

function runBlockFromStep(file, scope, step, index, jobShell, workflowShell, runnerOs) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
  const run = step.run;
  if (run === undefined || run === null || typeof run === 'object') return null;
  const script = String(run);
  if (script.trim() === '') return null;
  const label = typeof step.name === 'string' && step.name.trim() !== ''
    ? step.name.trim()
    : `step ${index + 1}`;
  return {
    file,
    scope,
    step: oneLine(label),
    script,
    shell: resolveStepShell(step, jobShell, workflowShell, runnerOs),
  };
}

/**
 * Extract every `run:` block from one workflow or composite-action document.
 * Returns { blocks } or { error } when the YAML itself does not parse —
 * the yaml syntax check owns that verdict, so the file is skipped here.
 */
export function extractRunBlocks(file, text) {
  const docs = [];
  const errors = [];
  for (const doc of parseAllDocuments(text)) {
    if (doc.errors.length > 0) errors.push(...doc.errors);
    else docs.push(doc);
  }
  if (errors.length > 0) {
    return { error: oneLine(errors[0]?.message ?? 'YAML parse error') };
  }
  const blocks = [];
  for (const doc of docs) {
    const root = doc.toJS();
    if (!root || typeof root !== 'object' || Array.isArray(root)) continue;
    const jobs = root.jobs;
    if (jobs && typeof jobs === 'object' && !Array.isArray(jobs)) {
      const workflowShell = root.defaults?.run?.shell;
      for (const [jobId, job] of Object.entries(jobs)) {
        if (!job || typeof job !== 'object' || Array.isArray(job)) continue;
        const steps = job.steps;
        if (!Array.isArray(steps)) continue;
        const jobShell = job.defaults?.run?.shell;
        const runnerOs = resolveRunsOn(job['runs-on'], job.strategy?.matrix);
        steps.forEach((step, index) => {
          const block = runBlockFromStep(file, `job '${oneLine(jobId, 48)}'`, step, index, jobShell, workflowShell, runnerOs);
          if (block !== null) blocks.push(block);
        });
      }
      continue;
    }
    const runs = root.runs;
    if (runs && typeof runs === 'object' && !Array.isArray(runs) && Array.isArray(runs.steps)) {
      runs.steps.forEach((step, index) => {
        const block = runBlockFromStep(file, 'action', step, index, undefined, undefined, null);
        if (block !== null) blocks.push(block);
      });
    }
  }
  return { blocks };
}

/** Read and extract every selected file; file-level parse failures become notes. */
export function collectRunBlocks(files, readFile = (path) => readFileSync(path, 'utf8')) {
  const blocks = [];
  const fileNotes = [];
  for (const file of files) {
    let text;
    try {
      text = readFile(file);
    } catch (error) {
      fileNotes.push({ file, reason: `unreadable: ${oneLine(error?.message ?? error)}` });
      continue;
    }
    const result = extractRunBlocks(file, text);
    if (result.error !== undefined) {
      fileNotes.push({ file, reason: `YAML parse failed (${result.error}); the yaml syntax check owns this verdict` });
      continue;
    }
    blocks.push(...result.blocks);
  }
  return { blocks, fileNotes };
}

function probeBash(spawn) {
  const probe = spawn('bash', ['--version'], { encoding: 'utf8', timeout: 15000 });
  if (probe.error || probe.signal || probe.status !== 0) return { ok: false };
  const match = /version (\d+)\.(\d+)/.exec(probe.stdout ?? '');
  // An unparseable version string is treated as pre-4: the skip-scan then
  // guards every block bash-4-only syntax could false-fail.
  return { ok: true, major: match ? Number(match[1]) : 0, version: match ? `${match[1]}.${match[2]}` : 'unknown' };
}

function probePwsh(spawn) {
  for (const exe of ['pwsh', 'powershell']) {
    const probe = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      encoding: 'utf8', timeout: 15000,
    });
    if (!probe.error && !probe.signal && probe.status === 0) return { ok: true, exe };
  }
  return { ok: false };
}

/**
 * Parse-only PowerShell grammar check — the same Language.Parser.ParseFile
 * step verify-changed applies to .ps1 files. The target travels in
 * PHANTOM_VERIFY_PS1_FILE so any repo path reaches the host verbatim; parse
 * errors print `line:column: message` and exit 1.
 */
const PWSH_PARSE_CHECK = [
  '$path = $env:PHANTOM_VERIFY_PS1_FILE',
  'if (-not $path) { exit 2 }',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$tokens = $null',
  '$errors = $null',
  'try {',
  '  [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.Message)',
  '  exit 1',
  '}',
  '$failed = $false',
  'if ($null -ne $errors) {',
  '  foreach ($parseError in $errors) {',
  '    [Console]::Error.WriteLine((\'{0}:{1}:{2}: {3}\' -f $parseError.Extent.File, $parseError.Extent.StartLineNumber, $parseError.Extent.StartColumnNumber, $parseError.Message))',
  '    $failed = $true',
  '  }',
  '}',
  'if ($failed) { exit 1 }',
  'exit 0',
].join('\n');

function spawnEnv() {
  const env = { ...process.env };
  // BASH_ENV/ENV would be sourced before the parsed script and could inject
  // syntax the run block never had; -n executes nothing but bash still reads
  // them, so strip both for a clean grammar oracle.
  delete env.BASH_ENV;
  delete env.ENV;
  return env;
}

function truncateDetail(text, cap = 600) {
  return text.length > cap ? `${text.slice(0, cap - 1)}…` : text;
}

function failureDetail(result) {
  const text = [result.stderr, result.stdout, result.error?.message]
    .filter((part) => typeof part === 'string' && part.trim() !== '')
    .join('\n')
    .trim();
  if (text === '') return 'interpreter failed without diagnostics';
  return truncateDetail(text.split('\n').slice(0, 6).join('\n'));
}

/**
 * Run the interpreter verdicts for extracted blocks. Returns
 * { failures: [{block, detail}], skips: [{block, reason}], checked } —
 * `checked` counts blocks that reached a real parse.
 */
export function executeRunChecks(blocks, { spawn = spawnSync } = {}) {
  const failures = [];
  const skips = [];
  const env = spawnEnv();
  let checked = 0;
  const bashBlocks = [];
  const pwshBlocks = [];
  for (const block of blocks) {
    const script = block.script.trim();
    // A body that is nothing but `${{ … }}` expressions has no static shell
    // text to prove; static fragments around expressions still get checked.
    if (script.replace(GITHUB_EXPRESSION, '').trim() === '') {
      skips.push({ block, reason: 'run body is GitHub expressions only — no static shell text' });
      continue;
    }
    const masked = maskGithubExpressions(script);
    if (block.shell.kind === 'skip') {
      skips.push({ block, reason: block.shell.reason });
      continue;
    }
    if (block.shell.kind === 'bash') bashBlocks.push({ block, masked });
    else pwshBlocks.push({ block, masked });
  }

  if (bashBlocks.length > 0) {
    const bash = probeBash(spawn);
    if (!bash.ok) {
      for (const { block } of bashBlocks) skips.push({ block, reason: 'bash is unavailable or did not run' });
    } else {
      const guardOldBash = bash.major < 4;
      for (const { block, masked } of bashBlocks) {
        if (guardOldBash && usesBash4OnlySyntax(masked)) {
          skips.push({ block, reason: `bash-4-only syntax the local bash ${bash.version} cannot prove` });
          continue;
        }
        const result = spawn('bash', ['-n'], {
          input: masked, encoding: 'utf8', timeout: 20000, env,
        });
        checked += 1;
        if (result.error || result.signal || result.status !== 0) {
          failures.push({ block, detail: failureDetail(result) });
        }
      }
    }
  }

  if (pwshBlocks.length > 0) {
    const pwsh = probePwsh(spawn);
    if (!pwsh.ok) {
      for (const { block } of pwshBlocks) skips.push({ block, reason: 'pwsh/powershell is unavailable or did not run' });
    } else {
      const dir = mkdtempSync(join(tmpdir(), 'workflow-run-ps1-'));
      try {
        for (const [index, { block, masked }] of pwshBlocks.entries()) {
          const path = join(dir, `step-${index}.ps1`);
          writeFileSync(path, masked, 'utf8');
          const result = spawn(pwsh.exe, ['-NoProfile', '-NonInteractive', '-Command', PWSH_PARSE_CHECK], {
            cwd: dir, encoding: 'utf8', timeout: 60000,
            env: { ...process.env, PHANTOM_VERIFY_PS1_FILE: path },
          });
          checked += 1;
          if (result.error || result.signal || result.status !== 0) {
            // ParseFile diagnostics lead with the temp path; strip it so the
            // report reads `line:column: message` under the step's own label.
            const detail = String(result.stderr ?? result.error?.message ?? 'parse failed')
              .split('\n')
              .map((line) => (line.startsWith(`${path}:`) ? line.slice(path.length + 1) : line))
              .join('\n')
              .trim();
            failures.push({ block, detail: truncateDetail(detail === '' ? 'parse failed without diagnostics' : detail) });
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  return { failures, skips, checked };
}

function blockLabel(block) {
  return `${block.file} (${block.scope}, '${block.step}')`;
}

/** Group skip entries by file/scope/reason for a bounded honest report. */
function skipLines(skips) {
  const groups = new Map();
  for (const { block, reason } of skips) {
    const key = `${block.file}${block.scope}${reason}`;
    const entry = groups.get(key) ?? { file: block.file, scope: block.scope, reason, count: 0 };
    entry.count += 1;
    groups.set(key, entry);
  }
  return [...groups.values()].map(
    (entry) => `SKIP ${entry.file} (${entry.scope}): ${entry.count} run step(s) skipped — ${entry.reason}`,
  );
}

/** Full check over the given paths; returns the process exit code. */
export function main(argv = process.argv.slice(2)) {
  // Every argument is a file path — a dash-leading workflow name is still a
  // file, and an unknown flag surfaces as an unreadable-file SKIP note.
  const files = argv;
  if (files.length === 0) {
    console.log('PASS workflow run-block check skipped: no files');
    return 0;
  }
  const { blocks, fileNotes } = collectRunBlocks(files);
  for (const note of fileNotes) console.log(`SKIP ${note.file}: ${note.reason}`);
  if (blocks.length === 0) {
    console.log('PASS workflow run-block check skipped: no run: steps');
    return 0;
  }
  const { failures, skips, checked } = executeRunChecks(blocks);
  for (const { block, detail } of failures) {
    console.log(`FAIL workflow run-block check: ${blockLabel(block)}`);
    for (const line of detail.split('\n')) console.log(`  ${line}`);
  }
  for (const line of skipLines(skips)) console.log(line);
  if (failures.length > 0) return 1;
  console.log(`PASS workflow run-block check (${checked} run step(s) checked, ${skips.length} skipped)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
