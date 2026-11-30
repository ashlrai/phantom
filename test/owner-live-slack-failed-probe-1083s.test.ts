import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadOwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { liveOwnerTransports, proveOwnerDirectMessage } from '../src/core/comms/owner-live-transport.js';
import { useAccountHomeForTest, useProcessHomeForTest } from '../src/core/real-home.js';

const owner = 'U0OWNER';
const ref = 'slack:T123:D123:1700000000.000100';
const stages = ['conversations.info', 'conversations.members', 'auth.test'] as const;

function probe(failed?: string) {
  const methods: string[] = [];
  const responses: Record<string, Record<string, unknown>> = {
    'conversations.info': { channel: { id: 'D123', is_im: true } },
    'conversations.members': { members: [owner, 'U0BOT'] },
    'auth.test': { user_id: 'U0BOT' },
  };
  return { methods, call: async (method: string): Promise<Record<string, unknown>> => {
    methods.push(method);
    return { ...responses[method], ...(method === failed ? { ok: false } : {}) };
  } };
}

describe('failed Slack owner DM probes', () => {
  it.each(stages)('rejects an explicit failure from %s despite valid fields', async stage => {
    expect(await proveOwnerDirectMessage(probe(stage).call, ref, owner)).toBe(false);
  });

  it('accepts a valid proof without an ok field', async () => {
    expect(await proveOwnerDirectMessage(probe().call, ref, owner)).toBe(true);
  });

  it.each(stages)('refuses delivery before posting when %s fails', async stage => {
    const home = mkdtempSync(join(tmpdir(), 'owner-slack-failed-'));
    try {
      vi.stubEnv('HOME', home);
      useProcessHomeForTest();
      const config = join(home, '.ashlr');
      mkdirSync(join(config, 'comms'), { recursive: true });
      writeFileSync(join(config, 'agent-network.toml'), `[mason]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[team]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n`);
      writeFileSync(join(config, 'comms.toml'), 'confirmedByMason = true\n');
      writeFileSync(join(config, 'comms', 'owner-adapters.toml'), '[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n');
      const slack = probe(stage);
      const transport = liveOwnerTransports(loadOwnerThreadSettings(config), '/unused', { slackCall: slack.call }).slack!;
      expect((await transport.deliver({ ownerId: owner, channelRef: ref, idempotencyKey: 'reply-1', text: 'update' })).status).toBe('refused');
      expect(slack.methods).toContain(stage);
      expect(slack.methods).not.toContain('chat.postMessage');
    } finally {
      useAccountHomeForTest();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
