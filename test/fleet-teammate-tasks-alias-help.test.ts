import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmdFleetTeammateTasks } from '../src/cli/fleet-teammate-tasks.js';
import { cmdFleetImessageTasks } from '../src/cli/fleet-imessage-tasks.js';
import { extractVerbSummary } from '../src/core/fleet/fleet-verb-catalog.js';
import { defaultConfig } from '../src/core/config.js';

async function run(fn: typeof cmdFleetTeammateTasks, args: string[]) {
  const output = vi.fn();
  const code = await fn(args, { config: defaultConfig, output, list: () => ({ schema: 'imessage.teammate-tasks.v1', state: 'healthy', tasks: [] }) as never });
  return { code, lines: output.mock.calls.map((c) => c[0] as string) };
}

describe('phm fleet teammate-tasks alias', () => {
  it('names the alias once, then prints the single imessage-tasks usage', async () => {
    for (const flag of ['--help', '-h']) {
      const { code, lines } = await run(cmdFleetTeammateTasks, [flag]);
      expect(code).toBe(0);
      const text = lines.join('\n');
      expect(text.match(/^Usage: phm fleet teammate-tasks /gm)).toHaveLength(1);
      expect(text).toContain('Alias of phm fleet imessage-tasks');
      expect(text.match(/^Usage: phm fleet imessage-tasks /gm)).toHaveLength(1);
    }
  });

  it('keeps --help --json one parseable document, identical to imessage-tasks', async () => {
    const alias = await run(cmdFleetTeammateTasks, ['--help', '--json']);
    const target = await run(cmdFleetImessageTasks, ['--help', '--json']);
    expect(alias.code).toBe(0);
    expect(alias.lines).toHaveLength(1);
    expect(JSON.parse(alias.lines[0]!)).toEqual(JSON.parse(target.lines[0]!));
  });

  it('delegates real subcommands unchanged', async () => {
    const { code, lines } = await run(cmdFleetTeammateTasks, ['list', '--json']);
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ schema: 'imessage.teammate-tasks.v1' });
  });

  it('registers a plain command line as its catalog usage (docs/CLI-REFERENCE.md row)', () => {
    const source = readFileSync(join(__dirname, '..', 'src/cli/fleet-teammate-tasks.ts'), 'utf8');
    const { usage } = extractVerbSummary(source, 'teammate-tasks');
    expect(usage).toBe('phm fleet teammate-tasks <enqueue|cancel|dispatch|list|peers> [flags]');
  });
});
