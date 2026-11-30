import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadOwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { liveOwnerTransports, proveOwnerDirectMessage } from '../src/core/comms/owner-live-transport.js';
import { useAccountHomeForTest, useProcessHomeForTest } from '../src/core/real-home.js';

const owner = 'U0OWNER';
const ref = 'slack:T123:D123:1700000000.000100';

function probe(auth: Record<string, unknown>) {
  const methods: string[] = [];
  return { methods, call: async (method: string): Promise<Record<string, unknown>> => {
    methods.push(method);
    if (method === 'conversations.info') return { channel: { id: 'D123', is_im: true } };
    if (method === 'conversations.members') return { members: [owner, 'U0BOT'] };
    if (method === 'auth.test') return { user_id: 'U0BOT', ...auth };
    return {};
  } };
}

describe('owner Slack DM workspace proof', () => {
  it.each([
    [{ team_id: 'T123' }, true],
    [{ team_id: 'TOTHER' }, false],
    [{ team_id: null }, false],
    [{ team_id: '' }, false],
    [{ team_id: 123 }, false],
    [{ team_id: undefined }, false],
    [{ team_id: 'invalid' }, false],
    [{}, true],
  ])('checks auth workspace %j', async (auth, expected) => {
    expect(await proveOwnerDirectMessage(probe(auth).call, ref, owner)).toBe(expected);
  });

  it('refuses a different workspace before posting', async () => {
    const home = mkdtempSync(join(tmpdir(), 'owner-slack-workspace-'));
    try {
      vi.stubEnv('HOME', home);
      useProcessHomeForTest();
      const config = join(home, '.ashlr');
      mkdirSync(join(config, 'comms'), { recursive: true });
      writeFileSync(join(config, 'agent-network.toml'), `[mason]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[team]\nidentities = [{ channel = "slack", id = "${owner}" }]\n[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n`);
      writeFileSync(join(config, 'comms.toml'), 'confirmedByMason = true\n');
      writeFileSync(join(config, 'comms', 'owner-adapters.toml'), '[slack]\nsecretHandle = "phm_SLACK_BOT_TOKEN"\n');
      const slack = probe({ team_id: 'TOTHER' });
      const transport = liveOwnerTransports(loadOwnerThreadSettings(config), '/unused', { slackCall: slack.call }).slack!;
      expect((await transport.deliver({ ownerId: owner, channelRef: ref, idempotencyKey: 'reply-1', text: 'update' })).status).toBe('refused');
      expect(slack.methods).toContain('auth.test');
      expect(slack.methods).not.toContain('chat.postMessage');
    } finally {
      useAccountHomeForTest();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
