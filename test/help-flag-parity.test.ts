/**
 * Help flag parity — the hand-maintained help summaries must carry every
 * `--flag` the command's own usage text advertises. The bus read filters
 * (`--repo`, `--id`, `--key`, `--frame`, …) landed across several iterations;
 * each one drifted a summary line until this suite pinned the vocabulary.
 *
 * Surfaces checked:
 *  - `ashlr agents --help` (agents-bus-contract HELP — chat/messages/
 *    conversations lines are derived from the usage constants, and this
 *    suite proves the derivation keeps the flags).
 *  - AGENT_COMMANDS entries in src/cli/help.ts.
 *  - HELP_ENTRIES rows in src/cli/help.ts.
 *
 * Pure data tests: no HOME mutation, no subprocesses.
 */

import { describe, it, expect } from 'vitest';

import { AGENT_COMMANDS, HELP_ENTRIES } from '../src/cli/help.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';
import { AGENTS_CHAT_USAGE } from '../src/cli/agents-chat.js';
import { AGENTS_MESSAGES_USAGE } from '../src/cli/agents-messages.js';
import { AGENTS_CONVERSATIONS_USAGE } from '../src/cli/agents-conversations.js';
import { MESSAGES_USAGE } from '../src/cli/messages.js';
import { BUS_RECENT_USAGE } from '../src/cli/bus-recent.js';
import { BUS_USAGE } from '../src/cli/bus.js';
import { AGENTNET_USAGE } from '../src/cli/agentnet.js';

/** Every `--flag` token a usage/summary string advertises. */
const flags = (text: string): Set<string> =>
  new Set([...text.matchAll(/--[a-z][a-z0-9-]*/g)].map((m) => m[0]));

/** The first usage line of a `Usage: phm …` constant (or whole string when
 * the constant is a single line without the `Usage:` prefix). */
const firstUsageLine = (usage: string): string => usage.split('\n')[0]!;

/** One line of a multi-command usage constant, matched by verb prefix. */
const usageLine = (usage: string, prefix: string): string => {
  const line = usage.split('\n').find((l) => l.trimStart().startsWith(prefix));
  if (line === undefined) throw new Error(`no usage line starting with ${prefix}`);
  return line;
};

/** The `phm bus inbox` filter block inside the multi-command BUS_USAGE. */
const busInboxUsage = (): string => {
  const start = BUS_USAGE.indexOf('inbox --to');
  const end = BUS_USAGE.indexOf('ack <id>');
  if (start < 0 || end < 0 || end <= start) throw new Error('BUS_USAGE inbox block not found');
  return BUS_USAGE.slice(start, end);
};

const agentCommand = (prefix: string) => {
  const entry = AGENT_COMMANDS.find((c) => c.usage.startsWith(prefix));
  if (entry === undefined) throw new Error(`no AGENT_COMMANDS entry starting with ${prefix}`);
  return entry.usage;
};

const helpEntry = (prefix: string) => {
  const entry = HELP_ENTRIES.find((e) => e.cmd.startsWith(prefix));
  if (entry === undefined) throw new Error(`no HELP_ENTRIES entry starting with ${prefix}`);
  return entry.cmd;
};

/** Every flag the authoritative usage advertises must appear in the summary. */
const expectFlagsCovered = (summary: string, authoritative: string, label: string): void => {
  const missing = [...flags(authoritative)].filter((f) => !flags(summary).has(f));
  expect(missing, `${label} is missing flags the usage text advertises: ${missing.join(', ')}`).toEqual([]);
};

describe('help flag parity — agents --help surface', () => {
  it('prints every usage flag for chat, messages and conversations', async () => {
    const lines: string[] = [];
    const code = await runAgentsCli([], (text) => lines.push(text), () => undefined);
    expect(code).toBe(0);
    const help = lines.join('\n');

    // Each derived line carries the same flag vocabulary as its usage const.
    const agentsLines = help.split('\n').filter((l) => l.startsWith('ashlr agents '));
    const coverage: Array<[string, string]> = [
      ['ashlr agents chat', AGENTS_CHAT_USAGE],
      ['ashlr agents messages', AGENTS_MESSAGES_USAGE],
      ['ashlr agents conversations', AGENTS_CONVERSATIONS_USAGE],
    ];
    for (const [prefix, usage] of coverage) {
      const line = agentsLines.find((l) => l.startsWith(prefix));
      expect(line, `agents --help has no line starting with ${prefix}`).toBeDefined();
      expectFlagsCovered(line!, firstUsageLine(usage), `agents --help ${prefix}`);
    }
  });
});

describe('help flag parity — AGENT_COMMANDS entries', () => {
  it.each<[string, string]>([
    ['phm bus inbox', busInboxUsage()],
    ['phm bus recent', BUS_RECENT_USAGE],
    ['phm messages', MESSAGES_USAGE],
    ['phm agentnet peers read', usageLine(AGENTNET_USAGE, 'phm agentnet peers read')],
    ['phm agentnet peers dispatch', usageLine(AGENTNET_USAGE, 'phm agentnet peers dispatch')],
    ['ashlr agents messages', AGENTS_MESSAGES_USAGE],
    ['ashlr agents conversations', AGENTS_CONVERSATIONS_USAGE],
  ])('%s carries every flag its usage text advertises', (prefix, usage) => {
    expectFlagsCovered(agentCommand(prefix), firstUsageLine(usage), prefix);
  });
});

describe('help flag parity — HELP_ENTRIES rows', () => {
  it.each<[string, string]>([
    ['messages ', MESSAGES_USAGE],
    ['bus recent ', BUS_RECENT_USAGE],
  ])('%s carries every flag its usage text advertises', (prefix, usage) => {
    expectFlagsCovered(helpEntry(prefix), firstUsageLine(usage), prefix);
  });
});
