import { resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  resourceCheckOptions,
  resourceCheckPath,
  ResourceCheckUsageError,
} from '../src/cli/resource-check-options.js';

/**
 * The strict argv grammar shared by the `phm resource-* check` verbs:
 * `check [--json] [<known option> <value>]...`, each at most once.
 */
const NAMES = ['--root', '--digest'];
const usageError = (args: string[], names = NAMES): string => {
  try { resourceCheckOptions(args, names); } catch (error) {
    expect(error).toBeInstanceOf(ResourceCheckUsageError);
    return (error as Error).message;
  }
  throw new Error('expected a usage error');
};

describe('resourceCheckOptions', () => {
  it('parses known options and --json in any order', () => {
    const parsed = resourceCheckOptions(['check', '--digest', 'abc', '--json', '--root', '/srv/pool'], NAMES);
    expect(parsed.help).toBe(false);
    expect(parsed.json).toBe(true);
    expect([...parsed.values]).toEqual([['--digest', 'abc'], ['--root', '/srv/pool']]);
  });

  it('accepts a bare check with no options', () => {
    const parsed = resourceCheckOptions(['check'], NAMES);
    expect(parsed).toEqual({ values: new Map(), json: false, help: false });
  });

  it.each(['--help', '-h'])('reports help for a lone %s without requiring check', (flag) => {
    expect(resourceCheckOptions([flag], NAMES)).toEqual({ values: new Map(), json: false, help: true });
  });

  it('requires the check subcommand first', () => {
    expect(usageError([])).toBe('Expected check subcommand');
    expect(usageError(['--root', '/srv/pool'])).toBe('Expected check subcommand');
    expect(usageError(['status'])).toBe('Expected check subcommand');
  });

  it('refuses an option the verb did not declare', () => {
    expect(usageError(['check', '--force'])).toBe('Unknown or duplicate check option');
    expect(usageError(['check', '--root', '/srv/pool'], ['--digest'])).toBe('Unknown or duplicate check option');
    expect(usageError(['check', 'stray'])).toBe('Unknown or duplicate check option');
  });

  it('refuses a repeated option rather than letting the last one win', () => {
    expect(usageError(['check', '--root', '/srv/a', '--root', '/srv/b'])).toBe('Unknown or duplicate check option');
    expect(usageError(['check', '--json', '--json'])).toBe('Duplicate check option');
  });

  it('refuses an option with no value, or with another flag where its value belongs', () => {
    expect(usageError(['check', '--root'])).toBe('Check option requires a value');
    expect(usageError(['check', '--root', '--json'])).toBe('Check option requires a value');
    expect(usageError(['check', '--root', ''])).toBe('Check option requires a value');
  });

  it('refuses control characters, oversized arguments and overlong argv', () => {
    expect(usageError(['check', '--root', '/srv/po\nol'])).toBe('Invalid check arguments');
    expect(usageError(['check', '--root', '/srv/\u001b[31m'])).toBe('Invalid check arguments');
    expect(usageError(['check', '--root', '/srv/\u0085'])).toBe('Invalid check arguments');
    expect(usageError(['check', '--root', `/${'a'.repeat(4096)}`])).toBe('Invalid check arguments');
    expect(usageError(['check', ...Array.from({ length: 20 }, () => '--json')])).toBe('Invalid check arguments');
  });

  it('accepts printable non-ASCII text and an argument at the size limit', () => {
    const atLimit = `/${'a'.repeat(4095)}`;
    const parsed = resourceCheckOptions(['check', '--root', atLimit, '--digest', 'pôle-日本'], NAMES);
    expect(parsed.values.get('--root')).toBe(atLimit);
    expect(parsed.values.get('--digest')).toBe('pôle-日本');
  });

  it('never echoes the offending argument in the error', () => {
    const marker = 'zz-untrusted-zz';
    for (const args of [[marker], ['check', `--${marker}`], ['check', '--root', `-${marker}`], ['check', `${marker}\u0007`]]) {
      expect(usageError(args)).not.toContain(marker);
    }
  });
});

describe('resourceCheckPath', () => {
  const pathOf = (value: string | undefined): string =>
    resourceCheckPath(new Map(value === undefined ? [] : [['--root', value]]), '--root');

  it('returns a canonical absolute path unchanged', () => {
    // Built with the host's own separator and root so the case holds on Windows too.
    const canonical = resolve(sep, 'srv', 'pool', 'state');
    expect(pathOf(canonical)).toBe(canonical);
  });

  it.each([
    ['a missing option', undefined],
    ['a relative path', 'srv/pool'],
    ['a dot-relative path', './pool'],
    ['a path with a parent segment', '/srv/pool/../other'],
    ['a path with a trailing slash', '/srv/pool/'],
    ['a path with a doubled separator', '/srv//pool'],
    ['the filesystem root', '/'],
  ])('refuses %s and names only the option', (_label, value) => {
    expect(() => pathOf(value)).toThrow(ResourceCheckUsageError);
    expect(() => pathOf(value)).toThrow('--root requires a canonical absolute non-root path');
  });
});
