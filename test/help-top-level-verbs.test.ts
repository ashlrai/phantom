/** Registry-derived top-level help, through the real source CLI in an empty home. */
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { HELP_ENTRIES } from '../src/cli/help.js';
import { buildCommandCatalog } from '../src/core/commands/catalog.js';
import { createHelpFixture, helpFixtureSnapshot, removeHelpFixture, runHelp } from './helpers/top-level-help.mjs';

const commands = [...new Set(buildCommandCatalog(HELP_ENTRIES).map(command => command.name.split(' ')[0]!))];
// Exact parsers refuse --help with usage and exit 2 (route answers --help with
// usage and exit 0 since src/cli/route.ts:142). The existing
// cli-help-no-side-effects suite pins the first three; owner-live also
// requires one of its documented verbs before it accepts any flags.
const strictUsage = new Set(['skills', 'signals', 'owner-live']);
const fixture = createHelpFixture();
afterAll(() => removeHelpFixture(fixture));

describe('top-level phm command --help', () => {
  for (const command of commands) {
    it(`should show help for ${command}`, () => {
      const before = helpFixtureSnapshot(fixture);
      const result = runHelp(fixture, [command, '--help']);
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status, result.output).toBe(strictUsage.has(command) ? 2 : 0);
      expect(result.output).toMatch(/usage:|phm |ashlr /i);
      expect(helpFixtureSnapshot(fixture)).toEqual(before);
      expect(existsSync(fixture.effects)).toBe(false);
    }, 35_000);
  }

  it('should validate the test setup works correctly', () => {
    expect(commands).toContain('help');
    expect(commands).toContain('fleet');
    expect(commands.every(command => /^[a-z][a-z0-9-]*$/.test(command))).toBe(true);
    const result = runHelp(fixture, ['--help']);
    expect(result.error).toBeUndefined();
    expect(result.status, result.output).toBe(0);
    expect(result.stdout).toContain('phm help');
  }, 35_000);
});

// The dispatcher once answered these with short stand-in usage that hid the
// command's own: `phm verify --help` named a bare `phm verify` that is a usage
// error, `phm checkpoint --help` hid save and handoff (and made the advertised
// `handoff --help` unreachable), and the trail, world, usage, fleet usage and
// comms owner-thread stand-ins dropped flags the docs teach. Each row names
// one argument only the command's own usage prints.
const ownUsage: ReadonlyArray<readonly [string[], string]> = [
  [['checkpoint', '--help'], 'save <source> <destination> <worktree>'],
  [['checkpoint', 'handoff', '--help'], 'phm checkpoint handoff list <runs-dir>'],
  [['trail', '--help'], 'release <claim-key> --token <hex>'],
  [['verify', '--help'], 'verify done --worktree <path>'],
  [['world', '--help'], 'phm world get <path> [--json] [--refresh]'],
  [['usage', '--help'], 'phm usage validate <file> [--json]'],
  [['fleet', 'usage', '--help'], 'usage add <pool> <pct> --at <timestamp>'],
  [['comms', 'thread', '--help'], '--before-at'],
  [['comms', 'send-owner', '-h'], '--idempotency-key <key>'],
  [['metrics', 'loop', '--help'], 'phm metrics loop [--since 24h]'],
  [['metrics', '--help'], 'phm metrics loop [--since 24h]'],
];

describe('phm command --help prints the command\'s own usage', () => {
  for (const [args, expected] of ownUsage) {
    it(`should print the full usage for ${args.join(' ')}`, () => {
      const before = helpFixtureSnapshot(fixture);
      const result = runHelp(fixture, args);
      expect(result.error).toBeUndefined();
      expect(result.status, result.output).toBe(0);
      expect(result.stdout).toContain(expected);
      expect(helpFixtureSnapshot(fixture)).toEqual(before);
      expect(existsSync(fixture.effects)).toBe(false);
    }, 35_000);
  }
});

describe('the documented --help exit codes', () => {
  // CLAUDE.md and docs/AGENT-OPERATIONS.md name the commands that answer
  // --help with usage and exit 2. Both named `phm improve`, which exits 0.
  for (const doc of ['CLAUDE.md', 'docs/AGENT-OPERATIONS.md']) {
    it(`should list exactly the strict commands in ${doc}`, () => {
      const text = readFileSync(new URL(`../${doc}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
      const list = /\(((?:`phm [a-z-]+`,? ?)+)\) print (?:the same )?usage and exit 2/.exec(text);
      expect(list, `${doc} no longer names the commands whose --help exits 2`).not.toBeNull();
      const named = [...list![1]!.matchAll(/`phm ([a-z-]+)`/g)].map(m => m[1]!);
      expect(named.sort()).toEqual([...strictUsage].sort());
    });
  }
});
