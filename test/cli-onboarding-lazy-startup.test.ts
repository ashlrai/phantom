/** Observe actual source-CLI module loading in fresh processes, without provider or service work. */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { stripAnsi } from '../src/cli/ui.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures: string[] = [];
describe('installed version startup', () => {
  it.each([['--version'], ['-v'], ['version'], ['--_worker', 'version']])('prints %j without a build', (...args) => {
    const home = mkdtempSync(join(tmpdir(), 'phantom-version-')); fixtures.push(home);
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'package.json'), JSON.stringify({ type: 'module', version: '7.8.9' }));
    copyFileSync(join(root, 'bin', 'ashlr'), join(home, 'bin', 'ashlr'));
    const result = spawnSync(process.execPath, [join(home, 'bin', 'ashlr'), ...args], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, ASHLR_VERSION: '' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('7.8.9\n');
    expect(result.stderr).toBe('');
  });
});
afterEach(() => { for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true }); });
function run(args: string[], mode: 'block' | 'dispatch' | 'throw' | 'import-failure' | 'lazy-import-failure' = 'dispatch') {
  const home = mkdtempSync(join(tmpdir(), 'phantom-cli-lazy-')); fixtures.push(home);
  const observer = join(home, 'observe.mjs');
  const selectedModule = args[0] === 'setup' ? 'setup.ts' : 'doctor-init.ts';
  // Synchronous loader hooks observe both the initial graph and later literal
  // imports. Fixture command handlers never access providers, stores or services.
  writeFileSync(observer, `import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from ${JSON.stringify(import.meta.resolve('typescript'))};
// Keep source imports and fresh-process execution, without tsx's native esbuild
// service. Resolve NodeNext .js specifiers to their source .ts siblings.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('.js') && specifier.startsWith('.') && context.parentURL) {
      const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(source)) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
  const name = url.split('/').at(-1);
  if (${JSON.stringify(mode)} === 'lazy-import-failure' && name === 'update.ts') {
    throw Error('fixture dependency mismatch ' + ['token', 'fixture-only-value'].join('=') + '\\r\\nsecond line');
  }
  if (name !== 'doctor-init.ts' && name !== 'setup.ts') {
    if (!url.endsWith('.ts')) return nextLoad(url, context);
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(
      readFileSync(fileURLToPath(url), 'utf8'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
    ).outputText };
  }
  if (${JSON.stringify(mode)} === 'block') throw Error('Unrelated onboarding module loaded');
  if (name !== ${JSON.stringify(selectedModule)}) throw Error('Unselected onboarding module loaded');
  if (${JSON.stringify(mode)} === 'import-failure') throw Error('fixture import failure');
  const command = name === 'setup.ts' ? 'setup' : null;
  const body = ${JSON.stringify(mode)} === 'throw' ? "throw Error('fixture handler failure')" :
    "console.log(JSON.stringify({command: name, args})); return 17";
  const handler = name => 'export async function ' + name + '(args) {' +
    body.replace('command: name', 'command: ' + JSON.stringify(name)) + '}';
  return { format: 'module', shortCircuit: true, source: command ? handler('cmdSetup') : handler('cmdDoctor') + handler('cmdInit') };
}});`);
  return spawnSync(process.execPath, ['--import', observer, 'src/cli/index.ts', ...args], {
    cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, ASHLR_HOME: join(home, '.ashlr'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
}

describe('CLI loads onboarding only for the selected command', () => {
  it('serves help without evaluating doctor or setup dependencies', () => {
    const result = run(['help'], 'block');
    expect(result.error).toBeUndefined(); expect(result.status).toBe(0);
    expect(result.stderr).toBe(''); expect(result.stdout).toContain('Phantom');
  });
  it.each([['doctor', 'cmdDoctor'], ['init', 'cmdInit'], ['setup', 'cmdSetup']])(
    'preserves %s handler arguments and returned exit code', (command, handler) => {
      const result = run([command!, '--json', '--fixture']);
      expect(result.error).toBeUndefined(); expect(result.status).toBe(17); expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({ command: handler, args: ['--json', '--fixture'] });
    });
  it.each(['doctor', 'init', 'setup'])('keeps %s import failures in the common CLI error path', command => {
    const result = run([command], 'import-failure');
    expect(result.error).toBeUndefined(); expect(result.status).toBe(1); expect(result.stdout).toBe('');
    expect(stripAnsi(result.stderr)).toBe('error: fixture import failure\n');
    expect(result.stderr).not.toContain('module not yet built');
  });
  it.each(['doctor', 'init', 'setup'])('keeps %s failures in the common CLI error path', command => {
    const result = run([command], 'throw');
    expect(result.error).toBeUndefined(); expect(result.status).toBe(1); expect(result.stdout).toBe('');
    expect(stripAnsi(result.stderr)).toBe('error: fixture handler failure\n');
    expect(result.stderr).not.toContain('module not yet built');
  });
  // lazyCmd() loaders used to print a fixed "module not yet built" label, which
  // hid the real failure (for example a dependency missing an export).
  it('names the real import failure when a lazily loaded command cannot load', () => {
    const result = run(['update', '--help'], 'lazy-import-failure');
    expect(result.error).toBeUndefined(); expect(result.status).toBe(1); expect(result.stdout).toBe('');
    expect(stripAnsi(result.stderr)).toBe(
      'error: update command requires src/cli/update.ts.\n  cause: fixture dependency mismatch token=[REDACTED]\n');
  });
});
