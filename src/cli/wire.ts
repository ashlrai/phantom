/**
 * `ashlr wire` — wire the Phantom CLI MCP gateway into editor config(s).
 *
 * Usage:
 *   ashlr wire [claude|codex|cursor|gemini|all]  [--config <path>]  [--json]
 *   ashlr wire status [claude|codex|cursor|gemini|all]  [--config <path>]  [--json]   (read-only)
 *
 * Defaults to detected editors when no target is specified.
 * Target-aware, backup-first, idempotent, LOCAL only.
 * `--config <path>` overrides the default config path for the first/only target.
 * Codex overrides must be named config.toml.
 *
 * Exit codes:
 *   0  all targets wired (or already up-to-date)
 *   1  one or more targets failed
 *   2  bad usage
 */

import { pad, makeColors, isTty } from './ui.js';
import { cliErrorMessage } from './errors.js';
import { scrubSecrets } from '../core/util/scrub-secrets.js';
import type { EditorTarget, WritableEditorTarget } from '../core/integrations/editors.js';

const { bold, dim, red, green, yellow, cyan, gray } = makeColors(isTty());

const STACK_FRAME = /^\s+at /;

function writeDebugFrames(error: unknown): void {
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) process.stderr.write(scrubSecrets(frames.join('\n')) + '\n');
  }
}

function writeCliError(message: string, error?: unknown): void {
  process.stderr.write(red('error: ') + message + '\n');
  writeDebugFrames(error);
}

// ---------------------------------------------------------------------------
// Lazy import — degrade cleanly when the install is incomplete
// ---------------------------------------------------------------------------

async function importEditors() {
  return import('../core/integrations/editors.js') as Promise<
    typeof import('../core/integrations/editors.js')
  >;
}

async function loadEditorsModule(
  command: 'wire' | 'wire status',
): Promise<Awaited<ReturnType<typeof importEditors>> | null> {
  try {
    return await importEditors();
  } catch (err) {
    writeCliError(
      `\`phm ${command}\` could not load editor integration, so this Phantom install looks incomplete or out of date. ` +
      `Run \`phm update\` (from a source checkout: \`npm ci && npm run build\`), or \`phm --debug ${command}\` for a stack trace.`,
      err,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

const VALID_TARGETS = ['claude', 'codex', 'cursor', 'gemini', 'all'] as const;
type WireTarget = typeof VALID_TARGETS[number];

interface ParsedWireArgs {
  targets: EditorTarget[];
  configPath?: string;
  json: boolean;
  usageError?: string;
}

function parseWireArgs(args: string[]): ParsedWireArgs {
  let explicitTarget: WireTarget | null = null;
  let configPath: string | undefined;
  let json = false;

  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;

    if (arg === '--json') {
      json = true;
    } else if (arg === '--config') {
      const val = args[++i];
      if (!val || val.startsWith('--')) {
        return {
          targets: [],
          json,
          usageError:
            `--config requires a file path; got ${val ?? '(missing)'}. ` +
            'Run `phm wire claude --config /path/to/.claude.json` or `phm wire --help`.',
        };
      }
      configPath = val;
    } else if (VALID_TARGETS.includes(arg as WireTarget)) {
      if (explicitTarget !== null) {
        return {
          targets: [],
          json,
          usageError:
            `multiple targets specified ("${explicitTarget}" and "${arg}"); \`phm wire\` accepts one target at a time. ` +
            `Run \`phm wire all\` or \`phm wire ${explicitTarget}\`.`,
        };
      }
      explicitTarget = arg as WireTarget;
    } else if (arg.startsWith('--')) {
      return { targets: [], json, usageError: `unknown flag: ${arg}. Run \`phm wire --help\` to see supported options.` };
    } else {
      return {
        targets: [],
        json,
        usageError:
          `unexpected argument "${arg}"; target must be one of claude, codex, cursor, gemini, or all. ` +
          'Run `phm wire --help` for usage.',
      };
    }
    i++;
  }

  if (configPath && (explicitTarget === null || explicitTarget === 'all')) {
    return {
      targets: [],
      configPath,
      json,
      usageError:
        '--config requires exactly one explicit target because Claude, Codex, Cursor, and Gemini use different registry formats. ' +
        'Run `phm wire claude --config <path>` or `phm wire codex --config <path>/config.toml`.',
    };
  }

  // Resolve targets; 'all' and default (no target) → detect
  if (explicitTarget === 'all' || explicitTarget === null) {
    // Will be filled in at runtime via detectEditors()
    return { targets: [] as EditorTarget[], configPath, json, usageError: undefined };
  }

  return { targets: [explicitTarget], configPath, json };
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printWireHelp(): void {
  console.log('');
  console.log(bold('  ashlr wire') + dim(' — wire the Phantom CLI MCP gateway into editor config(s)'));
  console.log('');
  console.log('  ' + bold('Usage:'));
  console.log('');
  console.log(`    ashlr wire ${cyan('[claude|codex|cursor|gemini|all]')} [options]`);
  console.log(`    ashlr wire status ${cyan('[claude|codex|cursor|gemini|all]')} [options]`);
  console.log('');
  console.log('  ' + bold('Options:'));
  console.log('');

  const opts: [string, string][] = [
    ['[target]',          'Editor to wire: claude, codex, cursor, gemini, or all. Defaults to detected editors.'],
    ['--config <path>',   'Override the target config path; Codex requires a config.toml path.'],
    ['--json',            'Emit results as JSON on stdout.'],
    ['status',            'Read-only wiring report for every client, detected or not.'],
    ['--claude-md',       'Print a CLAUDE.md snippet teaching agents the CLI-first ashlr usage (read-only).'],
  ];
  const w = Math.max(...opts.map(([o]) => o.length));
  for (const [opt, desc] of opts) {
    console.log(`    ${cyan(pad(opt, w))}  ${desc}`);
  }
  console.log('');
  console.log('  ' + bold('What it does:'));
  console.log('');
  console.log(`    ${dim('• Registers the "ashlr-hub" MCP gateway (same entry as mcp install); a duplicate legacy "ashlr" gateway entry is removed, other "ashlr" entries remain untouched.')}`);
  console.log(`    ${dim('• Uses codex mcp for config.toml; deep-merges supported JSON registries for Claude, Cursor, and Gemini CLI.')}`);
  console.log(`    ${dim('• Backs up an existing target config before any write.')}`);
  console.log(`    ${dim('• Idempotent: re-running with the same config is a no-op.')}`);
  console.log(`    ${dim('• LOCAL only: only writes the editor\'s own config file.')}`);
  console.log('');
  console.log('  ' + bold('Examples:'));
  console.log('');
  console.log(`    ${cyan('ashlr wire')}                     ${dim('# wire all detected editors')}`);
  console.log(`    ${cyan('ashlr wire claude')}              ${dim('# wire only Claude Code')}`);
  console.log(`    ${cyan('ashlr wire all --json')}          ${dim('# wire all, machine-readable output')}`);
  console.log(`    ${cyan('ashlr wire claude --config /tmp/.claude.json')}  ${dim('# test against a temp file')}`);
  console.log(`    ${cyan('ashlr wire codex --config /tmp/codex/config.toml')} ${dim('# isolated Codex config')}`);
  console.log('');
}

// ---------------------------------------------------------------------------
// cmdWire — main entry point
// ---------------------------------------------------------------------------

/**
 * `ashlr wire <claude|codex|cursor|gemini|all>` — wire MCP gateway into editor config(s).
 * Defaults to detected editors; backup-first, idempotent, local.
 * Returns a process exit code.
 */
export async function cmdWire(args: string[]): Promise<number> {
  const sub = args[0];

  // `--help`/`-h` anywhere (`wire claude --help`, `wire status -h`) prints
  // usage before any target is parsed or any config is read.
  if (sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printWireHelp();
    return 0;
  }

  // M31: `ashlr wire --claude-md` — print a ready-to-paste CLAUDE.md snippet
  // teaching agents the CLI-first ashlr usage. Read-only; writes nothing.
  if (args.includes('--claude-md')) {
    const { claudeMdSnippet } = await import('./help.js');
    process.stdout.write(claudeMdSnippet());
    return 0;
  }

  if (sub === 'status') return cmdWireStatus(args.slice(1));

  const parsed = parseWireArgs(args);

  if (parsed.usageError) {
    writeCliError(parsed.usageError);
    return 2;
  }

  const mod = await loadEditorsModule('wire');
  if (!mod) return 1;

  // Resolve targets: empty means use detectEditors()
  const resolvedTargets: EditorTarget[] =
    parsed.targets.length > 0
      ? parsed.targets
      : (mod.detectEditors() as WritableEditorTarget[]);

  if (resolvedTargets.length === 0) {
    if (parsed.json) {
      process.stdout.write(JSON.stringify({ wired: [], skipped: [], errors: [], detected: [] }, null, 2) + '\n');
    } else {
      console.log('');
      console.log(yellow('  No editors detected.'));
      console.log(dim('  Install Claude Code, Cursor, Codex, or Gemini CLI and try again.'));
      console.log(dim('  Or pass an explicit target: ashlr wire claude'));
      console.log('');
    }
    return 0;
  }

  if (!parsed.json) {
    console.log('');
    console.log(bold('  ashlr wire') + gray(`  — wiring ${resolvedTargets.join(', ')}`));
    console.log('');
  }

  const results: Array<{ target: string; ok: boolean; detail: string }> = [];

  for (const target of resolvedTargets) {
    const opts = parsed.configPath ? { configPath: parsed.configPath } : {};

    let result: { ok: boolean; detail: string };
    try {
      result = await mod.wireEditor(target, opts);
    } catch (err) {
      writeDebugFrames(err);
      result = {
        ok: false,
        detail: cliErrorMessage(err),
      };
    }

    results.push({ target, ...result });

    if (!parsed.json) {
      const icon = result.ok ? green('✓') : red('✗');
      const targetLabel = bold(target);
      const detailStr = result.ok ? dim(result.detail) : red(result.detail);
      console.log(`  ${icon}  ${targetLabel}  ${detailStr}`);
    }
  }

  if (parsed.json) {
    const wired   = results.filter(r => r.ok).map(r => r.target);
    const errors  = results.filter(r => !r.ok).map(r => ({ target: r.target, detail: r.detail }));
    process.stdout.write(JSON.stringify({ wired, errors, detected: resolvedTargets }, null, 2) + '\n');
  } else {
    console.log('');
    const allOk = results.every(r => r.ok);
    const anyFailed = results.some(r => !r.ok);
    if (allOk) {
      console.log(dim('  All editors wired. Verify with codex mcp list or claude mcp list, then restart the client if needed.'));
    } else if (anyFailed) {
      const failCount = results.filter(r => !r.ok).length;
      console.log(yellow(
        `  ${failCount} target(s) failed. Run \`phm wire status\` to inspect config paths and backups, ` +
        'or `phm doctor` to verify your setup.',
      ));
    }
    console.log('');
  }

  const exitCode = results.some(r => !r.ok) ? 1 : 0;
  return exitCode;
}

// ---------------------------------------------------------------------------
// wire status: read-only
// ---------------------------------------------------------------------------

async function cmdWireStatus(args: string[]): Promise<number> {
  const parsed = parseWireArgs(args);
  if (parsed.usageError) {
    writeCliError(parsed.usageError);
    return 2;
  }
  const mod = await loadEditorsModule('wire status');
  if (!mod) return 1;
  // Status reports every client, not just detected ones.
  const targets: EditorTarget[] =
    parsed.targets.length > 0 ? parsed.targets : [...mod.ALL_EDITOR_TARGETS];
  const rows = targets.map(target =>
    mod.inspectEditorWiring(target, parsed.configPath ? { configPath: parsed.configPath } : {}));

  if (parsed.json) {
    process.stdout.write(JSON.stringify({ clients: rows }, null, 2) + '\n');
  } else {
    console.log('');
    console.log(bold('  ashlr wire status') + gray('  (read-only)'));
    console.log('');
    for (const r of rows) {
      const state = r.error ? red('error')
        : !r.wired ? yellow('not wired')
        : r.matchesExpected ? green('wired')
        : yellow('wired, entry differs');
      console.log(`  ${bold(pad(r.target, 7))} ${state}  ${dim(r.configPath)}`);
      console.log(`    ${dim(`detected=${r.detected} config=${r.configFound} backup=${r.backupFound}`)}${r.error ? '  ' + red(r.error) : ''}`);
    }
    if (rows.some(r => r.error)) {
      console.log('');
      console.log(yellow('  Fix the broken config file above or restore its .bak backup, then re-run `phm wire status`.'));
    }
    console.log('');
  }
  return rows.some(r => r.error) ? 1 : 0;
}
