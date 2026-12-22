import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { inventoryCompanions, type CompanionId, type CompanionInventoryOptions } from '../core/companion-inventory.js';
import { didYouMean } from './completions.js';
import { shownToken } from './errors.js';

const PATH_OPTIONS = ['--root', '--bin-dir', '--secrets-bin', '--locus-bin', '--lexicon-bin'];

const HELP = `Usage: phm companions [--json] [--root <absolute-install-root>] [--bin-dir <absolute-dir>]\n  [--secrets-bin <absolute-file>] [--locus-bin <absolute-file>] [--lexicon-bin <absolute-file>]

Read-only inventory of separately installed Secrets, Locus and Lexicon.
Only --version and --help are run in disposable state with a scrubbed environment.
--root searches only <root>/bin; repeated --bin-dir options replace PATH discovery.
Explicit --*-bin paths take precedence. Multiple distinct candidates are refused.
No configuration, vault, provider, trust, MCP or service state is inspected.
Nothing is bundled, installed, registered or enabled. Exit 0: inventory completed;
missing/incompatible companions are reported individually. Exit 2: bad usage,
including a --root/--bin-dir that is not a directory or a --*-bin that does not exist.\n`;

function pathKind(p: string): 'directory' | 'file' | undefined {
  try {
    const st = statSync(p);
    return st.isDirectory() ? 'directory' : 'file';
  } catch {
    return undefined;
  }
}

/** A copy-pasteable absolute value for a path option. */
function pathExample(option: string): string {
  if (option === '--root') return '"$HOME/.local"';
  if (option === '--bin-dir') return '"$HOME/.local/bin"';
  const binary = option === '--secrets-bin' ? 'phantom' : option.slice(2, -4);
  return `"$(command -v ${binary})"`;
}

export async function cmdCompanions(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  const options: CompanionInventoryOptions = { binaries: {} };
  let json = false;
  const directories: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { json = true; continue; }
    if (!PATH_OPTIONS.includes(arg)) {
      const near = didYouMean(arg, ['--json', ...PATH_OPTIONS]);
      process.stderr.write(
        `Unknown companions argument: ${shownToken(arg)}.${near ? ` Did you mean ${near}?` : ''}\n` +
        'Run `phm companions --help` to see the supported options.\n',
      );
      return 2;
    }
    const value = args[++i];
    if (!value || !isAbsolute(value)) {
      process.stderr.write(
        `${arg} requires an absolute path${value ? `, got: ${shownToken(value)}` : ''}.\n` +
        (value && !value.startsWith('-') && !value.startsWith('~')
          ? `Re-run with the full path: phm companions ${arg} ${shownToken(resolve(value))}\n`
          : `Example: phm companions ${arg} ${pathExample(arg)}\n`),
      );
      return 2;
    }
    // A mistyped path would otherwise report every companion as missing.
    const kind = arg === '--root' || arg === '--bin-dir' ? 'directory' : 'file';
    if (pathKind(value) !== kind) {
      process.stderr.write(
        `${arg} ${shownToken(value)}: no such ${kind}, so every companion would report missing.\n` +
        (kind === 'file'
          ? 'Fix: pass the companion executable itself, or a folder of executables with --bin-dir.\n'
          : 'Fix: pass an existing folder (--root takes the install root that holds bin/, --bin-dir the folder of executables).\n'),
      );
      return 2;
    }
    if (arg === '--root') directories.push(join(value, 'bin'));
    else if (arg === '--bin-dir') directories.push(value);
    else options.binaries![arg.slice(2, -4) as CompanionId] = value;
  }
  if (directories.length > 256) {
    process.stderr.write('At most 256 companion search directories are supported.\n');
    return 2;
  }
  if (directories.length) options.searchPaths = directories;
  const report = await inventoryCompanions(options);
  if (json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    process.stdout.write('Phantom companions — separately installed; bundled: no\n');
    for (const tool of report.companions) {
      process.stdout.write(`${tool.name}: ${tool.status}${tool.version ? ` (${tool.version})` : ''}\n`);
      if (tool.path) process.stdout.write(`  ${tool.path}\n`);
      process.stdout.write(`  ${tool.guidance}\n  Reviewed release: ${tool.reviewedRelease.url}\n`);
    }
  }
  return 0;
}
