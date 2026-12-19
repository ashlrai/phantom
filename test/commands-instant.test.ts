import { describe, expect, it } from 'vitest';

import { HELP_ENTRIES } from '../src/cli/help.js';
import { buildCommandCatalog } from '../src/core/commands/catalog.js';
import {
  INSTANT_COMMAND_NAMES, INSTANT_MAX_CHARS, matchInstantCommand, normalizeUtterance, resolveInstantCommand,
} from '../src/core/commands/instant.js';
import { cliStep } from '../src/web-ui/routes/verse/shell/palette-commands.js';

const catalog = buildCommandCatalog(HELP_ENTRIES);

describe('instant command grammar', () => {
  it.each([
    ['status', 'status'],
    ['Status.', 'status'],
    ["How's the fleet doing?", 'fleet status'],
    ['fleet status', 'fleet status'],
    ["What's blocked?", 'approvals'],
    ['what needs my attention', 'approvals'],
    ['Merge ready PRs', 'prs arm-sweep'],
    ['merge all the ready pull requests please', 'prs arm-sweep'],
    ['arm auto-merge', 'prs arm-sweep'],
    ['triage PRs', 'prs triage'],
    ['Pause the fleet', 'fleet pause'],
    ['hey Phantom, stop the fleet now', 'fleet pause'],
    ['resume fleet', 'fleet resume'],
    ['Rerun CI', 'ci reruns'],
    ['re-run CI', 'ci reruns'],
    ["what\u2019s released", 'release status'],
    ['show me throughput', 'throughput'],
  ])('%j names %s', (text, name) => {
    expect(matchInstantCommand(text)?.name).toBe(name);
  });

  it.each([
    'pause the fleet after this merge',
    'status of PR 14496 on locus',
    'write a test for the merge queue',
    'merge PR 12',
    'what is blocked on the release and why',
    'stop',
    '',
    '   ',
    '!!!',
    'status '.repeat(30),
  ])('%j falls through to the model', (text) => {
    expect(matchInstantCommand(text)).toBeNull();
  });

  it('caps the utterance length and normalizes fillers', () => {
    expect(matchInstantCommand('x'.repeat(INSTANT_MAX_CHARS + 1))).toBeNull();
    expect(normalizeUtterance('  OK Phantom,   can you show me the STATUS please! ')).toBe('the status');
    expect(normalizeUtterance("Phantom please what's blocked")).toBe('whats blocked');
  });

  it('is fast: a thousand matches well under the model-free budget', () => {
    const start = performance.now();
    for (let i = 0; i < 1000; i++) matchInstantCommand(i % 2 ? 'pause the fleet' : 'write me a haiku about CI');
    expect(performance.now() - start).toBeLessThan(250);
  });
});

describe('instant commands stay behind the existing gates', () => {
  it('every name the grammar produces exists in the CLI catalog', () => {
    const names = new Set(catalog.map(c => c.name));
    expect(INSTANT_COMMAND_NAMES.filter(name => !names.has(name))).toEqual([]);
  });

  it.each(['pause the fleet', 'resume fleet', 'merge ready prs'])('%j resolves to a state-changing command the palette confirms first', (text) => {
    const command = resolveInstantCommand(text, catalog)!;
    expect(command.changesState).toBe(true);
    expect(cliStep(command)).toBe('confirm');
  });

  it.each(['status', "what's blocked", 'fleet status', 'release status'])('%j resolves to a read-only command', (text) => {
    const command = resolveInstantCommand(text, catalog)!;
    expect(command.changesState).toBe(false);
  });

  it('falls through when the installed catalog lacks the command or nothing matches', () => {
    expect(resolveInstantCommand('pause the fleet', catalog.filter(c => c.name !== 'fleet pause'))).toBeNull();
    expect(resolveInstantCommand('refactor the router', catalog)).toBeNull();
  });
});
