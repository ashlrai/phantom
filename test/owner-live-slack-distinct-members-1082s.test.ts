import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadOwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { liveOwnerTransports, proveOwnerDirectMessage } from '../src/core/comms/owner-live-transport.js';
import { useAccountHomeForTest, useProcessHomeForTest } from '../src/core/real-home.js';

const owner = 'U0OWNER';
const ref = 'slack:T123:D123:1700000000.000100';
function probe(members: unknown, auth: Record<string, unknown>) {
  const methods: string[] = [];
  return { methods, call: async (method: string): Promise<Record<string, unknown>> => {
    methods.push(method);
    if (method === 'conversations.info') return { channel: { id: 'D123', is_im: true } };
    if (method === 'conversations.members') return { members };
    if (method === 'auth.test') return auth;
    return {};
  } };
}

describe('owner Slack DM membership proof', () => {
  it.each([
    [[owner, owner], {}, false],
    [[owner, owner], { user_id: owner }, false],
    [[owner, 'U0BOT'], {}, false],
    [[owner, 'U0BOT'], { user_id: '' }, false],
    [[owner, 'U0BOT'], { user_id: 'U0BOT', bot_id: 4 }, false],
    [[owner, ' '], { user_id: ' ' }, false],
    [[owner, 'U0OTHER'], { user_id: 'U0BOT' }, false],
    [[owner, 'U0BOT'], { user_id: 'U0BOT' }, true],
    [['B0BOT', owner], { bot_id: 'B0BOT' }, true],
    [[owner, 'U0BOT'], { user_id: 'U0BOT', bot_id: 'B0BOT' }, true],
  ])('checks members %j and auth %j', async (members, auth, expected) => {
    expect(await proveOwnerDirectMessage(probe(members, auth).call, ref, owner)).toBe(expected);
  });

  it('refuses delivery before posting when duplicate membership is reported', async () => {
    const home = mkdtempSync(join(tmpdir(), 'owner-slack-proof-'));
    try {
      vi.stubEnv('HOME', home);
      useProcessHomeForTest();
      const config = join(home, '.ashlr');
      mkdirSync(join(config, 'comms'), { recursive: true });
      writeFileSync(join(config, 'agent-network.toml'), `[mason]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[team]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n`);
      writeFileSync(join(config, 'comms.toml'), 'confirmedByMason = true\n');
      writeFileSync(join(config, 'comms', 'owner-adapters.toml'), '[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n');
      const slack = probe([owner, owner], {});
      const transport = liveOwnerTransports(loadOwnerThreadSettings(config), '/unused', { slackCall: slack.call }).slack!;
      expect((await transport.deliver({ ownerId: owner, channelRef: ref, idempotencyKey: 'reply-1', text: 'update' })).status).toBe('refused');
      expect(slack.methods).toContain('conversations.members');
      expect(slack.methods).not.toContain('chat.postMessage');
    } finally {
      useAccountHomeForTest();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
