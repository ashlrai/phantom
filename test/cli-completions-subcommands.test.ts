/**
 * Shell completion offers the verbs each command really dispatches.
 *
 * `phm completions bash|zsh` lists second-word verbs per command. Several
 * dispatched verbs were missing (`mirror release`, `devin seat`,
 * `inbox submit`, `authority resident`, `daemon pause|resume|doctor`,
 * `universe controller|console|resources|firm|preparation-measurement*`,
 * `mcp ecosystem|run`, `models list`, `notify session`), so tab completion hid
 * them. Where a CLI module keeps an explicit `known` verb list, this test reads
 * it straight from the source so the two cannot drift again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TOP_LEVEL_COMMANDS, cmdCompletions } from '../src/cli/completions.js';
import { escapeRegExp } from '../src/core/util/escape-regexp.js';

const CLI_DIR = join(__dirname, '..', 'src', 'cli');

async function script(shell: 'bash' | 'zsh'): Promise<string> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    expect(await cmdCompletions([shell])).toBe(0);
  } finally {
    write.mockRestore();
  }
  return chunks.join('');
}

/** The verbs bash completion offers after `phm <cmd>`. */
function bashVerbs(text: string, cmd: string): string[] {
  const escaped = escapeRegExp(cmd);
  const match = new RegExp(`^\\s+${escaped}\\) COMPREPLY=\\( \\$\\(compgen -W "([^"]*)"`, 'm').exec(text);
  return match ? match[1]!.split(' ') : [];
}

/** The `const known = [...]` verb list of a CLI module. */
function knownVerbs(file: string): string[] {
  const source = readFileSync(join(CLI_DIR, file), 'utf8');
  const match = /const known = \[([^\]]*)\]/.exec(source);
  expect(match, `${file} has no \`const known = [...]\` list`).not.toBeNull();
  return [...match![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('completions offer every dispatched verb', () => {
  const expected: Record<string, string[]> = {
    app: ['update', 'status', 'steer', '--text', 'restart', '--json'],
    desktop: ['install', '--upgrade', '--rollback', '--require-app', '--to', '--apply'],
    mirror: ['release'],
    devin: ['seat'],
    inbox: ['submit'],
    authority: ['resident'],
    daemon: ['pause', 'resume', 'doctor'],
    fleet: [
      'bus-hops', 'stray-slots', 'stray-stop', 'stranded', 'kept-worktrees', 'pace', 'lane-truth',
      'queue-parked', 'guardian-compact', 'guardian-retry', 'main-repair-time', 'intent-sweep',
      'guidance', 'merge-recover', 'lane-reward', 'waste-risk', 'repin-queue', 'open-prs',
      'empty-causes', 'chief-of-staff', 'dispatch-events', 'bus-thread', 'bus-follow',
      'work-trace', 'slack-evidence', 'email-outbox-await', 'email-outbox-batch-await',
      'comms-readiness', 'ci-resume-inputs', 'ci-receipt-await', 'ci-receipt-await-batch',
      'release-candidate', 'path-history', 'path-cochanges', 'job-history-batch',
      'job-current', 'job-current-batch', 'job-current-snapshot', 'job-patch',
    ],
    graph: ['node', 'neighbors', 'export', 'cycles', 'path'],
    nodes: ['offload', '--discover'],
    agents: ['mesh', 'edges'],
    bets: ['suggest', 'explain'],
    channels: ['reply-state'],
    ci: ['risk-tier'],
    comms: ['leader-network'],
    knowledge: ['context-pack', 'edit-preflight'],
    leader: ['seat'],
    metrics: ['rate', 'merges'],
    reflect: ['harness-digest'],
    usage: ['pace', 'producers'],
    queue: ['top', 'lane', 'drop', 'supply', 'autofill', 'yield', 'wait', 'batches', 'visits-sync', 'coalesce', 'supersede', 'dupcheck', 'dedupe'],
    universe: [
      'controller', 'console', 'resources', 'firm', 'preparation-measurement',
      'preparation-measurement-capture', 'preparation-measurement-compare',
      'preparation-measurement-calibrate',
    ],
    mcp: ['ecosystem', 'run', 'context', 'docs'],
    models: ['list'],
    notify: ['session'],
    org: ['show', 'join', 'plan', 'init', 'leave'],
    team: ['list', 'add', 'show', 'view', 'join', 'invite', 'remove', 'role', 'link', 'approve', 'deny', 'claim', 'release', 'say', 'export', 'import'],
    onboard: ['--ecosystem', '--rollback', '--yes', '--json', '--locus-firm'],
    map: ['edges', 'replay'],
    node: ['self-update', 'light'],
    route: ['explain', 'decide', 'failover', 'fit'],
  };

  it.each(Object.entries(expected))('bash completes `phm %s` verbs', async (cmd, verbs) => {
    const offered = bashVerbs(await script('bash'), cmd);
    for (const verb of verbs) expect(offered, `phm ${cmd} ${verb}`).toContain(verb);
  });

  it('zsh offers the same verbs', async () => {
    const text = await script('zsh');
    expect(text).toMatch(/mirror\) _values 'subcommand' [^;]*'release'/);
    expect(text).toMatch(/devin\) _values 'subcommand' [^;]*'seat'/);
    expect(text).toMatch(/inbox\) _values 'subcommand' [^;]*'submit'/);
    expect(text).toMatch(/fleet\) _values 'subcommand' [^;]*'bus-hops'/);
  });

  it('keeps TOP_LEVEL_COMMANDS and every bash subcommand list free of duplicates', async () => {
    const topDupes = TOP_LEVEL_COMMANDS.filter((cmd, i) => TOP_LEVEL_COMMANDS.indexOf(cmd) !== i);
    expect(topDupes, 'duplicate top-level commands in completions.ts').toEqual([]);
    const bash = await script('bash');
    const subDupes: string[] = [];
    for (const m of bash.matchAll(/^\s+([\w-]+)\) COMPREPLY=\( \$\(compgen -W "([^"]*)"/gm)) {
      const words = m[2]!.split(' ').filter(Boolean);
      const seen = new Set<string>();
      for (const word of words) {
        if (seen.has(word)) subDupes.push(`${m[1]}:${word}`);
        seen.add(word);
      }
    }
    expect(subDupes, 'duplicate subcommands in completions.ts').toEqual([]);
  });

  it.each([
    ['devin', 'devin.ts'],
    ['cloud', 'cloud.ts'],
  ])('`phm %s` completion matches the verbs %s accepts', async (cmd, file) => {
    const offered = bashVerbs(await script('bash'), cmd);
    // `ls` is an undocumented alias of `list`; completing both adds noise.
    const missing = knownVerbs(file).filter((verb) => verb !== 'ls' && !offered.includes(verb));
    expect(missing, `completions.ts is missing ${cmd} verbs`).toEqual([]);
  });
});
