/**
 * `ashlr spec` CLI command.
 *
 * Subcommands:
 *   new "<goal>" [--project <path>] [--json]   Draft a new end-state spec (versioned).
 *   list [--project <path>] [--json]            List all specs, newest version per id.
 *   show <id> [--json]                          Show the highest version of a spec.
 *   refine <id> "<note>" [--json]               Produce v+1 incorporating the note.
 *
 * Exit codes:
 *   0  success
 *   1  error / not-found
 *   2  bad usage
 */

import type { SpecArtifact, AshlrConfig } from '../core/types.js';
import { pad, makeColors, isTty } from './ui.js';
import { cliErrorMessage } from './errors.js';
import { scrubSecrets } from '../core/util/scrub-secrets.js';

// ---------------------------------------------------------------------------
// Lazy imports — spec-store is built by another M12 agent
// ---------------------------------------------------------------------------

type SpecStoreMod = {
  authorSpec: (goal: string, cfg: AshlrConfig, opts?: { project?: string }) => Promise<SpecArtifact>;
  listSpecs:  (project?: string) => SpecArtifact[];
  loadSpec:   (id: string, project?: string) => { meta: SpecArtifact; body: string } | null;
  refineSpec: (id: string, note: string, cfg: AshlrConfig, project?: string) => Promise<SpecArtifact>;
};

async function importSpecStore(): Promise<SpecStoreMod> {
  return import('../core/spec/spec-store.js') as Promise<SpecStoreMod>;
}

async function importConfig() {
  return import('../core/config.js') as Promise<{
    loadConfig: () => AshlrConfig;
  }>;
}

// ---------------------------------------------------------------------------
// ANSI helpers (non-TTY safe)
// ---------------------------------------------------------------------------

const cl = makeColors(isTty());
const { bold, dim, red, green, yellow, cyan, gray, blue } = cl;

const STACK_FRAME = /^\s+at /;

function writeCliError(message: string, error?: unknown): void {
  process.stderr.write(red('error: ') + message + '\n');
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) process.stderr.write(scrubSecrets(frames.join('\n')) + '\n');
  }
}

function reportSpecFailure(action: string, subcommand: string, error: unknown): number {
  writeCliError(
    `Could not ${action} (${cliErrorMessage(error)}). ` +
    `Run \`phm doctor\` to check provider/storage health, or \`phm --debug spec ${subcommand}\` for a stack trace.`,
    error,
  );
  return 1;
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

type SpecSubcmd =
  | { sub: 'new';    goal: string;  project?: string; json: boolean }
  | { sub: 'list';   project?: string; json: boolean }
  | { sub: 'show';   id: string;   project?: string; json: boolean }
  | { sub: 'refine'; id: string;   note: string; project?: string; json: boolean }
  | { sub: 'help' }
  | { sub: 'error';  message: string };

function parseSpecArgs(args: string[]): SpecSubcmd {
  const first = args[0];

  if (!first || first === '--help' || first === '-h' || first === 'help') {
    return { sub: 'help' };
  }

  // `spec <verb> --help` / `-h` explains itself: never draft, load or refine a
  // spec (`spec new -h` used to author a spec whose goal was "-h" and call the
  // model). A --project value is an operand, not a help request.
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--project' || a === '-p') { i++; continue; }
    if (a === '--help' || a === '-h') return { sub: 'help' };
  }

  const parseFlags = (
    rest: string[],
    maxPositionals: number,
  ): { positionals: string[]; project?: string; json: boolean } | { error: string } => {
    const positionals: string[] = [];
    let project: string | undefined;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '--project' || a === '-p') {
        project = rest[++i];
        if (!project) {
          return { error: '--project requires a directory path. Run `phm spec ' + first + ' --project <path>` or `phm spec help`.' };
        }
      } else if (a === '--json') {
        json = true;
      } else if (positionals.length < maxPositionals && !a.startsWith('--')) {
        positionals.push(a);
      } else {
        return { error: `Unknown flag or argument: ${a}. Run \`phm spec help\` to see valid options.` };
      }
    }
    return { positionals, project, json };
  };

  if (first === 'new') {
    const parsed = parseFlags(args.slice(1), 1);
    if ('error' in parsed) return { sub: 'error', message: parsed.error };
    const goal = parsed.positionals[0];
    if (!goal) return { sub: 'error', message: '`phm spec new` requires a goal. Run `phm spec new "<goal>"` (or `phm spec help`).' };
    return { sub: 'new', goal, project: parsed.project, json: parsed.json };
  }

  if (first === 'list') {
    const parsed = parseFlags(args.slice(1), 0);
    if ('error' in parsed) return { sub: 'error', message: parsed.error };
    return { sub: 'list', project: parsed.project, json: parsed.json };
  }

  if (first === 'show') {
    const parsed = parseFlags(args.slice(1), 1);
    if ('error' in parsed) return { sub: 'error', message: parsed.error };
    const id = parsed.positionals[0];
    if (!id) return { sub: 'error', message: '`phm spec show` requires a spec id. Run `phm spec list` to see ids, then `phm spec show <id>`.' };
    return { sub: 'show', id, project: parsed.project, json: parsed.json };
  }

  if (first === 'refine') {
    const parsed = parseFlags(args.slice(1), 2);
    if ('error' in parsed) return { sub: 'error', message: parsed.error };
    const [id, note] = parsed.positionals;
    if (!id || !note) {
      return { sub: 'error', message: '`phm spec refine` requires a spec id and refinement note. Run `phm spec list` to find an id, then `phm spec refine <id> "<note>"`.' };
    }
    return { sub: 'refine', id, note, project: parsed.project, json: parsed.json };
  }

  return {
    sub: 'error',
    message: `Unknown subcommand: ${first}. Valid subcommands are new, list, show, and refine. Run \`phm spec help\` for usage.`,
  };
}

// ---------------------------------------------------------------------------
// Renderers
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
  return `${Math.max(0, s)}s ago`;
}

function statusColor(status: SpecArtifact['status']): string {
  switch (status) {
    case 'active':   return green(status);
    case 'draft':    return yellow(status);
    case 'archived': return gray(status);
    default:         return String(status);
  }
}

/**
 * Extract the section headings present in a spec body (lines starting with `##`).
 * Returns at most 8 section names for the summary view.
 */
function extractSections(body: string): string[] {
  const sections: string[] = [];
  for (const line of body.split('\n')) {
    const m = line.match(/^#{1,3}\s+(.+)/);
    if (m) {
      sections.push(m[1]!.trim());
      if (sections.length >= 8) break;
    }
  }
  return sections;
}

function printSpecSummary(meta: SpecArtifact, body: string): void {
  const sections = extractSections(body);
  const totalTokensEst = Math.round(body.length / 4); // rough char→token estimate

  console.log('');
  console.log(bold('  ashlr spec') + gray(` — ${meta.id}`));
  console.log('');
  console.log(`  ${bold('Goal:')}    ${meta.goal}`);
  console.log(`  ${bold('Status:')}  ${statusColor(meta.status)}  ${dim('·')}  ${bold('Version:')} v${meta.version}`);
  console.log(`  ${bold('Path:')}    ${dim(meta.path)}`);
  if (meta.project) {
    console.log(`  ${bold('Project:')} ${cyan(meta.project)}`);
  }
  console.log(`  ${bold('Created:')} ${relativeTime(meta.createdAt)}  ${dim('·')}  ${bold('Updated:')} ${relativeTime(meta.updatedAt)}`);
  console.log(`  ${bold('Size:')}    ~${totalTokensEst.toLocaleString()} tokens`);

  if (sections.length > 0) {
    console.log('');
    console.log(`  ${bold('Sections:')}`);
    for (const s of sections) {
      console.log(`    ${dim('•')} ${s}`);
    }
  }

  console.log('');
  console.log(dim(`  Use 'ashlr spec show ${meta.id}' to view the full body.`));
  console.log('');
}

function printSpecList(specs: SpecArtifact[]): void {
  if (specs.length === 0) {
    console.log('');
    console.log(`  ${dim('No specs found.')} Create one with ${bold('ashlr spec new "<goal>"')}.`);
    console.log('');
    return;
  }

  const idW     = Math.max(4, ...specs.map(s => s.id.length));
  const statusW = 8;
  const verW    = 4;
  const timeW   = 8;
  const goalW   = 50;

  console.log('');
  console.log(bold('  ashlr specs') + gray(`  — ${specs.length} spec(s)`));
  console.log('');
  console.log(
    `  ${bold(pad('ID', idW))}  ${bold(pad('Status', statusW))}  ` +
    `${bold(pad('Ver', verW))}  ${bold(pad('Updated', timeW))}  ${bold('Goal')}`,
  );
  console.log(
    `  ${'─'.repeat(idW)}  ${'─'.repeat(statusW)}  ${'─'.repeat(verW)}  ${'─'.repeat(timeW)}  ${'─'.repeat(goalW)}`,
  );

  for (const s of specs) {
    const goalTrunc = s.goal.length > goalW ? s.goal.slice(0, goalW - 1) + '…' : s.goal;
    const when      = relativeTime(s.updatedAt);
    const ver       = `v${s.version}`;

    console.log(
      `  ${pad(dim(s.id), idW)}  ${pad(statusColor(s.status), statusW)}  ` +
      `${pad(blue(ver), verW)}  ${pad(gray(when), timeW)}  ${goalTrunc}`,
    );
  }

  console.log('');
  console.log(dim(`  Use 'ashlr spec show <id>' to view a spec.`));
  console.log('');
}

function printSpecFull(meta: SpecArtifact, body: string): void {
  console.log('');
  console.log(bold('  ashlr spec') + gray(` — ${meta.id}  v${meta.version}`));
  console.log('');
  console.log(`  ${bold('Goal:')}    ${meta.goal}`);
  console.log(`  ${bold('Status:')}  ${statusColor(meta.status)}`);
  console.log(`  ${bold('Path:')}    ${dim(meta.path)}`);
  if (meta.project) {
    console.log(`  ${bold('Project:')} ${cyan(meta.project)}`);
  }
  console.log(`  ${bold('Updated:')} ${relativeTime(meta.updatedAt)}`);
  console.log('');
  console.log(dim('  ─'.repeat(40)));
  console.log('');

  // Print body indented
  for (const line of body.split('\n')) {
    console.log(`  ${line}`);
  }

  console.log('');
}

function printSpecHelp(): void {
  console.log('');
  console.log(bold('  ashlr spec') + dim(' — author, version, and refine end-state specs'));
  console.log('');
  console.log('  ' + bold('Usage:'));
  console.log('');
  console.log(`    ashlr spec ${cyan('new')} ${cyan('"<goal>"')} [--project <path>] [--json]`);
  console.log(`    ashlr spec ${cyan('list')} [--project <path>] [--json]`);
  console.log(`    ashlr spec ${cyan('show')} ${cyan('<id>')} [--project <path>] [--json]`);
  console.log(`    ashlr spec ${cyan('refine')} ${cyan('<id>')} ${cyan('"<note>"')} [--project <path>] [--json]`);
  console.log('');
  console.log('  ' + bold('Subcommands:'));
  console.log('');

  const cmds: [string, string][] = [
    ['new "<goal>" [--project <path>]', 'Draft a structured end-state spec (versioned v1).'],
    ['list [--project <path>]',         'List all specs, newest version per id.'],
    ['show <id> [--project <path>]',     'Display the full spec body (highest version).'],
    ['refine <id> "<note>" [--project <path>]', 'Produce v+1 incorporating the refinement note.'],
  ];

  const cmdW = Math.max(...cmds.map(([c]) => c.length));
  for (const [cmd, desc] of cmds) {
    console.log(`    ${cyan(pad(cmd, cmdW))}  ${desc}`);
  }

  console.log('');
  console.log('  ' + bold('Options:'));
  console.log('');
  console.log(`    ${cyan('--project <path>')}  Scope spec to a specific project directory.`);
  console.log(`    ${cyan('--json')}            Emit JSON on stdout.`);
  console.log('');
  console.log('  ' + bold('Examples:'));
  console.log('');
  console.log(`    ${gray('# Draft a new spec for a project')}`);
  console.log(`    ashlr spec new "Build a CLI tool that organizes dotfiles" --project ~/dotfiles`);
  console.log('');
  console.log(`    ${gray('# List all known specs')}`);
  console.log(`    ashlr spec list`);
  console.log('');
  console.log(`    ${gray('# Refine an existing spec with new context')}`);
  console.log(`    ashlr spec refine abc123 "Add a phase for cross-platform support"`);
  console.log('');
  console.log('  ' + bold('Notes:'));
  console.log('');
  console.log(`    ${dim('• Specs are stored versioned — refine never overwrites prior versions.')}`);
  console.log(`    ${dim('• Project specs: <project>/.ashlr/specs/; Global specs: ~/.ashlr/specs/')}`);
  console.log(`    ${dim('• Models run LOCAL-FIRST (Ollama / LM Studio).')}`);
  console.log('');
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * `ashlr spec` command handler.
 * Returns process exit code (0 = success, 1 = error, 2 = usage error).
 */
export async function cmdSpec(args: string[]): Promise<number> {
  const parsed = parseSpecArgs(args);

  // ── help ─────────────────────────────────────────────────────────────────
  if (parsed.sub === 'help') {
    printSpecHelp();
    return 0;
  }

  // ── usage error ──────────────────────────────────────────────────────────
  if (parsed.sub === 'error') {
    writeCliError(parsed.message);
    return 2;
  }

  // Load config (required for model calls in new/refine)
  let cfg: AshlrConfig;
  try {
    const { loadConfig } = await importConfig();
    cfg = loadConfig();
  } catch (err) {
    writeCliError(
      `Could not load Phantom configuration (${cliErrorMessage(err)}). ` +
      'Fix or move aside ~/.ashlr/config.json (under $ASHLR_HOME when set), then verify with `phm config list` or `phm doctor`.',
      err,
    );
    return 1;
  }

  // Load spec store
  let store: SpecStoreMod;
  try {
    store = await importSpecStore();
  } catch (err) {
    writeCliError(
      `\`phm spec ${parsed.sub}\` could not load the spec store, so this Phantom install looks incomplete or out of date. ` +
      `Run \`phm update\` (from a source checkout: \`npm ci && npm run build\`), or \`phm --debug spec ${parsed.sub}\` for a stack trace.`,
      err,
    );
    return 1;
  }

  // ── new ──────────────────────────────────────────────────────────────────
  if (parsed.sub === 'new') {
    process.stderr.write(dim('  Drafting spec…') + '\n');

    let artifact: SpecArtifact;
    try {
      artifact = await store.authorSpec(parsed.goal, cfg, { project: parsed.project });
    } catch (err) {
      return reportSpecFailure('author spec', 'new', err);
    }

    if (parsed.json) {
      process.stdout.write(JSON.stringify(artifact, null, 2) + '\n');
      return 0;
    }

    // Human-readable summary — load body for section listing
    const loaded = store.loadSpec(artifact.id, parsed.project);
    if (loaded) {
      printSpecSummary(loaded.meta, loaded.body);
    } else {
      // Fallback if loadSpec doesn't find it immediately
      console.log('');
      console.log(bold('  Spec created:') + gray(` ${artifact.id} v${artifact.version}`));
      console.log(`  ${bold('Path:')} ${dim(artifact.path)}`);
      console.log('');
    }

    return 0;
  }

  // ── list ─────────────────────────────────────────────────────────────────
  if (parsed.sub === 'list') {
    let specs: SpecArtifact[];
    try {
      specs = store.listSpecs(parsed.project);
    } catch (err) {
      return reportSpecFailure('list specs', 'list', err);
    }

    if (parsed.json) {
      process.stdout.write(JSON.stringify(specs, null, 2) + '\n');
      return 0;
    }

    printSpecList(specs);
    return 0;
  }

  // ── show ─────────────────────────────────────────────────────────────────
  if (parsed.sub === 'show') {
    let loaded: { meta: SpecArtifact; body: string } | null;
    try {
      loaded = store.loadSpec(parsed.id, parsed.project);
    } catch (err) {
      return reportSpecFailure(`load spec "${parsed.id}"`, `show ${parsed.id}`, err);
    }

    if (!loaded) {
      const msg = `Spec not found: ${parsed.id}`;
      if (parsed.json) {
        process.stdout.write(JSON.stringify({ error: msg }) + '\n');
      } else {
        const listCmd = parsed.project ? `phm spec list --project "${parsed.project}"` : 'phm spec list';
        writeCliError(`${msg} (no matching spec in ${parsed.project ? `${parsed.project}/.ashlr/specs` : '~/.ashlr/specs'}). Run \`${listCmd}\` to list available specs.`);
      }
      return 1;
    }

    if (parsed.json) {
      process.stdout.write(JSON.stringify({ meta: loaded.meta, body: loaded.body }, null, 2) + '\n');
      return 0;
    }

    printSpecFull(loaded.meta, loaded.body);
    return 0;
  }

  // ── refine ───────────────────────────────────────────────────────────────
  if (parsed.sub === 'refine') {
    // Verify the spec exists before making the model call
    let existing: { meta: SpecArtifact; body: string } | null;
    try {
      existing = store.loadSpec(parsed.id, parsed.project);
    } catch (err) {
      return reportSpecFailure(`load spec "${parsed.id}"`, `refine ${parsed.id}`, err);
    }

    if (!existing) {
      const listCmd = parsed.project ? `phm spec list --project "${parsed.project}"` : 'phm spec list';
      writeCliError(
        `Spec not found: ${parsed.id} (cannot refine a spec that does not exist in ${parsed.project ? `${parsed.project}/.ashlr/specs` : '~/.ashlr/specs'}). ` +
        `Run \`${listCmd}\` to list available specs.`,
      );
      return 1;
    }

    process.stderr.write(
      dim(`  Refining spec ${parsed.id} v${existing.meta.version} → v${existing.meta.version + 1}…`) + '\n',
    );

    let artifact: SpecArtifact;
    try {
      artifact = await store.refineSpec(parsed.id, parsed.note, cfg, parsed.project);
    } catch (err) {
      return reportSpecFailure(`refine spec "${parsed.id}"`, `refine ${parsed.id}`, err);
    }

    if (parsed.json) {
      process.stdout.write(JSON.stringify(artifact, null, 2) + '\n');
      return 0;
    }

    const loaded = store.loadSpec(artifact.id, parsed.project);
    if (loaded) {
      printSpecSummary(loaded.meta, loaded.body);
    } else {
      console.log('');
      console.log(bold('  Spec refined:') + gray(` ${artifact.id} v${artifact.version}`));
      console.log(`  ${bold('Path:')} ${dim(artifact.path)}`);
      console.log('');
    }

    return 0;
  }

  // Should be unreachable
  return 2;
}
