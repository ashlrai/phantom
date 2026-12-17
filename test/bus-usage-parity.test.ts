/**
 * Bus-read usage parity: every condensed usage row the discovery surfaces
 * carry must name the same flag set the read's authoritative usage constant
 * accepts.
 *
 * Each agent-bus timeline read has one authoritative usage string — the
 * `Usage:` block its --help prints — and several summary rows that repeat the
 * flag set for discoverability: the `phm docs --agent` cheat sheet
 * (AGENT_COMMANDS), the `phm help` table (HELP_ENTRIES) and the
 * `ashlr agents --help` contract block (agents-bus-contract.ts). A filter
 * added to the parser but not to a summary row leaves agents reading stale
 * docs, so this suite fails when the flag sets diverge in either direction.
 * Offline: reads the checkout only.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_COMMANDS, HELP_ENTRIES } from '../src/cli/help.js';
import { MESSAGES_USAGE } from '../src/cli/messages.js';
import { BUS_RECENT_USAGE } from '../src/cli/bus-recent.js';
import { AGENTS_MESSAGES_USAGE } from '../src/cli/agents-messages.js';
import { AGENTS_CONVERSATIONS_USAGE } from '../src/cli/agents-conversations.js';
import { AGENTS_CHAT_USAGE } from '../src/cli/agents-chat.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';
import { AGENTNET_USAGE } from '../src/cli/agentnet.js';
import { BUS_USAGE } from '../src/cli/bus.js';

const ROOT = join(__dirname, '..');
const CONTRACT_SOURCE = readFileSync(join(ROOT, 'src', 'cli', 'agents-bus-contract.ts'), 'utf8');

function flagsOf(text: string): Set<string> {
  return new Set(text.match(/--[a-z][a-z-]*/g) ?? []);
}

function firstUsageLine(usage: string): string {
  return usage.split('\n', 1)[0]!;
}

function agentCommandUsage(prefix: string): string {
  const row = AGENT_COMMANDS.find((c) => c.usage.startsWith(prefix));
  if (!row) throw new Error(`no AGENT_COMMANDS row starting with ${prefix}`);
  return row.usage;
}

function helpEntryCmd(prefix: string): string {
  const row = HELP_ENTRIES.find((e) => e.cmd.startsWith(prefix));
  if (!row) throw new Error(`no HELP_ENTRIES row starting with ${prefix}`);
  return row.cmd;
}

function usageLine(usage: string, prefix: string): string {
  const line = usage.split('\n').find((l) => l.startsWith(prefix));
  if (!line) throw new Error(`no usage line starting with ${prefix}`);
  return line;
}

function expectFlagParity(name: string, authoritative: string, surfaces: Record<string, string>): void {
  const want = flagsOf(firstUsageLine(authoritative));
  for (const [label, usage] of Object.entries(surfaces)) {
    const got = flagsOf(usage);
    const missing = [...want].filter((f) => !got.has(f)).sort();
    const extra = [...got].filter((f) => !want.has(f)).sort();
    expect(missing, `${name}: ${label} drops flags the read accepts`).toEqual([]);
    expect(extra, `${name}: ${label} names flags the read rejects`).toEqual([]);
  }
}

describe('bus read usage parity', () => {
  it('phm messages surfaces name every MESSAGES_USAGE flag', () => {
    expectFlagParity('phm messages', MESSAGES_USAGE, {
      'docs --agent': agentCommandUsage('phm messages ['),
      'help table': helpEntryCmd('messages ['),
    });
  });

  it('phm bus recent surfaces name every BUS_RECENT_USAGE flag', () => {
    expectFlagParity('phm bus recent', BUS_RECENT_USAGE, {
      'docs --agent': agentCommandUsage('phm bus recent ['),
      'help table': helpEntryCmd('bus recent ['),
    });
  });

  it('documents every bus inbox and peer read or dispatch flag', () => {
    const inbox = BUS_USAGE.slice(BUS_USAGE.indexOf('inbox --to'), BUS_USAGE.indexOf('ack <id>'));
    expectFlagParity('phm bus inbox', `${firstUsageLine(BUS_USAGE)} ${inbox.replaceAll('\n', ' ')}`, {
      'docs --agent': agentCommandUsage('phm bus inbox '),
    });
    for (const verb of ['read', 'dispatch']) {
      const command = `phm agentnet peers ${verb}`;
      expectFlagParity(command, usageLine(AGENTNET_USAGE, `${command} `), {
        'docs --agent': agentCommandUsage(`${command} `),
      });
    }
  });

  it('prints the chat flags and the mesh filters in agents help', async () => {
    const lines: string[] = [];
    expect(await runAgentsCli(['--help'], (line) => lines.push(line))).toBe(0);
    const help = lines.join('\n');
    expectFlagParity('agents chat', AGENTS_CHAT_USAGE, {
      'agents --help contract': usageLine(help, 'ashlr agents chat '),
    });
    const mesh = usageLine(help, 'ashlr agents mesh status ');
    expect([...flagsOf(mesh)]).toEqual(expect.arrayContaining(['--provider', '--lane', '--status', '--contains']));
  });

  it('agents messages surfaces name every AGENTS_MESSAGES_USAGE flag', () => {
    expectFlagParity('agents messages', AGENTS_MESSAGES_USAGE, {
      'docs --agent': agentCommandUsage('ashlr agents messages ['),
      'agents --help contract': usageLine(CONTRACT_SOURCE, 'ashlr agents messages ['),
    });
  });

  it('agents conversations surfaces name every AGENTS_CONVERSATIONS_USAGE flag', () => {
    expectFlagParity('agents conversations', AGENTS_CONVERSATIONS_USAGE, {
      'docs --agent': agentCommandUsage('ashlr agents conversations ['),
      'agents --help contract': usageLine(CONTRACT_SOURCE, 'ashlr agents conversations ['),
    });
  });
});
