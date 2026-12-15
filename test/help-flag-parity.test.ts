/**
 * Help flag parity: hand-maintained help summaries must carry every `--flag`
 * the command's own usage text advertises. Pure data; no HOME, no subprocess.
 */
import { describe, it, expect } from 'vitest';
import { AGENT_COMMANDS, HELP_ENTRIES } from '../src/cli/help.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';
import { AGENTS_CHAT_USAGE } from '../src/cli/agents-chat.js';
import { AGENTS_MESSAGES_USAGE } from '../src/cli/agents-messages.js';
import { AGENTS_CONVERSATIONS_USAGE } from '../src/cli/agents-conversations.js';
import { MESSAGES_USAGE } from '../src/cli/messages.js';
import { BUS_USAGE } from '../src/cli/bus.js';
import { AGENTNET_USAGE } from '../src/cli/agentnet.js';

const flags = (text: string): Set<string> =>
  new Set([...text.matchAll(/--[a-z][a-z0-9-]*/g)].map((m) => m[0]));

const missing = (usage: string, summary: string): string[] => {
  const have = flags(summary);
  return [...flags(usage)].filter((f) => !have.has(f));
};

const agentCommand = (prefix: string): string => {
  const e = AGENT_COMMANDS.find((c) => c.usage.startsWith(prefix));
  if (e === undefined) throw new Error(`no AGENT_COMMANDS entry ${prefix}`);
  return e.usage;
};
const usageLine = (usage: string, prefix: string): string => {
  const l = usage.split('\n').find((x) => x.startsWith(prefix));
  if (l === undefined) throw new Error(`no usage line ${prefix}`);
  return l;
};

describe('help flag parity', () => {
  it('ashlr agents --help carries every chat/messages/conversations flag', async () => {
    const lines: string[] = [];
    expect(await runAgentsCli(['--help'], (l: string) => lines.push(l))).toBe(0);
    const help = lines.join('\n');
    for (const [name, usage] of [
      ['chat', AGENTS_CHAT_USAGE], ['messages', AGENTS_MESSAGES_USAGE],
      ['conversations', AGENTS_CONVERSATIONS_USAGE],
    ] as const) {
      expect(missing(usage.split('\n')[0]!, usageLine(help, `ashlr agents ${name}`)), name).toEqual([]);
    }
  });

  it('AGENT_COMMANDS usage lines carry the flags their own CLI usage advertises', () => {
    const inbox = BUS_USAGE.slice(BUS_USAGE.indexOf('inbox --to'), BUS_USAGE.indexOf('ack <id>'));
    expect(missing(inbox, agentCommand('phm bus inbox'))).toEqual([]);
    expect(missing(MESSAGES_USAGE.split('\n')[0]!, agentCommand('phm messages '))).toEqual([]);
    expect(missing(AGENTS_MESSAGES_USAGE.split('\n')[0]!, agentCommand('ashlr agents messages'))).toEqual([]);
    expect(missing(AGENTS_CONVERSATIONS_USAGE.split('\n')[0]!, agentCommand('ashlr agents conversations'))).toEqual([]);
    for (const verb of ['read', 'dispatch']) {
      expect(missing(usageLine(AGENTNET_USAGE, `phm agentnet peers ${verb}`), agentCommand(`phm agentnet peers ${verb}`)), verb).toEqual([]);
    }
  });

  it('the messages HELP_ENTRIES row carries every phm messages flag', () => {
    const row = HELP_ENTRIES.find((e) => e.cmd.startsWith('messages '));
    expect(row).toBeDefined();
    expect(missing(MESSAGES_USAGE.split('\n')[0]!, row!.cmd)).toEqual([]);
  });
});
