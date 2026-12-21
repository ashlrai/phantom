/**
 * Regression: `config set --help` and `config set -h` must exit 0 and print
 * the usage line to stdout.  `config set editor --help` must stay exit 2.
 *
 * See test/cli-help-no-side-effects.test.ts for the comprehensive --help
 * contract that covers 600+ commands; this file is a focused, fast guard
 * around the specific CLI dispatcher bug fixed in src/cli/index.ts.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Replicate the existing test's CLI entry: use dist/ when fresh, otherwise
// source through tsx via --import.  This keeps the test accurate for both
// edited-and-unbuilt and built states.
function distIsFresh(): boolean {
  if (!existsSync(join(ROOT, 'dist', 'cli', 'index.js'))) return false;
  const srcRoot = join(ROOT, 'src');
  const skip = new Set([join(srcRoot, 'raycast'), join(srcRoot, 'web-ui')]);
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(full) && !walk(full)) return false;
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        const built = join(ROOT, 'dist', relative(srcRoot, full)).replace(/\.ts$/, '.js');
        if (!existsSync(built) || statSync(built).mtimeMs < statSync(full).mtimeMs) return false;
      }
    }
    return true;
  };
  return walk(srcRoot);
}

const USE_DIST = distIsFresh();
const ENTRY_ARGS: string[] = USE_DIST
  ? [join(ROOT, 'dist', 'cli', 'index.js')]
  : [
      '--import',
      pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href,
      join(ROOT, 'src', 'cli', 'index.ts'),
    ];

function run(argv: string[], setup?: (home: string) => void): ReturnType<typeof spawnSync> {
  const home = mkdtempSync(join(tmpdir(), 'config-set-help-'));
  try {
    setup?.(home);
    return spawnSync(process.execPath, [...ENTRY_ARGS, ...argv], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        USERPROFILE: home,
        ASHLR_HOME: join(home, '.ashlr'),
        ASHLR_TELEMETRY: '0',
        NO_COLOR: '1',
        NODE_NO_WARNINGS: '1',
      },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('config set --help exit code', () => {
  it('config set --help exits 0 and prints the usage line to stdout', () => {
    const out = run(['config', 'set', '--help']);
    expect(out.status, `stderr: ${String(out.stderr)}`).toBe(0);
    expect(out.stderr).toBe('');
    expect(out.stdout).toContain('Usage: ashlr config set <key> <value>');
  });

  it('config set -h exits 0 and prints the usage line to stdout', () => {
    const out = run(['config', 'set', '-h']);
    expect(out.status, `stderr: ${String(out.stderr)}`).toBe(0);
    expect(out.stderr).toBe('');
    expect(out.stdout).toContain('Usage: ashlr config set <key> <value>');
  });

  it('config set editor --help still exits 2', () => {
    const out = run(['config', 'set', 'editor', '--help']);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain('Usage: ashlr config set <key> <value>');
  });
});

describe('config error guidance', () => {
  it.each([
    [['get', 'unknownSetting'], 1, 'not found in config', 'phm config list'],
    [['set', '__proto__.field', 'value'], 2, 'reserves it for JavaScript internals', 'phm config set --help'],
    [['set', 'models', 'scalar'], 2, 'holds an object and requires --json', 'phm config --help'],
    [['set', 'editor', '--json', 'malformed-demo-value'], 2, 'received invalid JSON', 'phm config --help'],
    [['set', 'models', '--json', 'malformed-demo-value'], 2, 'received invalid JSON', 'phm config --help'],
    [['set', 'editor', '--json'], 2, '--json has no value', 'phm config --help'],
  ] as const)('explains %j without echoing values', (args, status, reason, command) => {
    const result = run(['config', ...args], home => {
      const dir = join(home, '.ashlr');
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, 'config.json'), '{"models":{"private":"stored-demo-value"}}', { mode: 0o600 });
    });
    expect(result.status).toBe(status);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain(command);
    expect(result.stderr).not.toMatch(/stored-demo-value|malformed-demo-value|^\s+at /m);
  });

  it.each([false, true])('only includes stack frames with the global --debug flag (%j)', debug => {
    const flags = debug ? ['--debug'] : [];
    const result = run([...flags, 'config', 'list'], home => writeFileSync(join(home, '.ashlr'), 'file blocks config directory'));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('error:');
    expect(result.stderr).toContain('.ashlr');
    expect(/^\s+at .*config/m.test(String(result.stderr))).toBe(debug);
  });
});

describe('core verb refusals say what is missing and what to run', () => {
  it('config get and set without a key or value', () => {
    const get = run(['config', 'get']);
    expect(get.status).toBe(2);
    expect(get.stderr).toContain('Missing the setting name: run `phm config list` to see settings, then e.g. `phm config get editor`.');
    const set = run(['config', 'set', 'editor']);
    expect(set.status).toBe(2);
    expect(set.stderr).toContain('Usage: ashlr config set <key> <value>. Missing the value for "editor": run `phm config get editor`');
    expect(String(get.stderr) + String(set.stderr)).not.toMatch(/\n\s+at /);
  });

  it('ls with an unknown category and go with no match name the index rebuild', () => {
    const ls = run(['ls', 'no-such-category']);
    expect(ls.status).toBe(1);
    expect(ls.stderr).toContain('No items found in category "no-such-category".');
    expect(ls.stderr).toContain('`phm index --refresh`');
    const go = run(['go', 'zzzz-no-such-item']);
    expect(go.status).toBe(1);
    expect(go.stderr).toContain('No items match "zzzz-no-such-item". The index may predate that folder');
    expect(go.stderr).toContain('Rebuild it with `phm index --refresh`, or browse everything with `phm ls`.');
    expect(String(ls.stderr) + String(go.stderr)).not.toMatch(/\n\s+at /);
  });
});
