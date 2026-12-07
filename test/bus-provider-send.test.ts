import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUS_SEND_PROVIDERS, sendBusProviderMessage } from '../src/core/agents/bus-provider-send.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import type { TeamIdentity } from '../src/core/agents/channel-policy.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';
import { setPause } from '../src/core/comms/pause.js';

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), 'bus-provider-send-'));
  roots.push(root);
  return root;
};
const team: TeamIdentity[] = [{ channel: 'bus', id: 'agent-codex' }];
const allowed = { teamIdentities: team, confirmedByMason: true };
const noPolicy = () => { throw new Error('policy must not be read for an invalid request'); };
afterEach(() => {
  vi.unstubAllEnvs();
  setPause(false);
  rmSync(killSwitchPath(), { force: true });
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

describe('sendBusProviderMessage validation', () => {
  it('rejects malformed requests before any policy read or executor', async () => {
    const deps = { policy: noPolicy };
    expect(await sendBusProviderMessage({ provider: 'gpt', to: 'agent-codex', text: 'hi' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'bad id', text: 'hi', thread: 't' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: '   ', thread: 't' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: `a${'b'.repeat(17_000)}`, thread: 't' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: 'hi\0there', thread: 't' }, deps))
      .toMatchObject({ status: 'invalid' });
    // Codex requires --thread and refuses every other provider's coordinates.
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: 'hi' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: 'hi', thread: 't', task: 'x' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'codex', to: 'agent-codex', text: 'hi', thread: 't', org: 'org-a', session: 'devin-s' }, deps))
      .toMatchObject({ status: 'invalid' });
    // Devin takes --task or --org with --session, never mixed, never --thread.
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi', thread: 't' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi', org: 'org-a' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi', session: 'devin-s' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi', task: 't', org: 'org-a' }, deps))
      .toMatchObject({ status: 'invalid' });
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'hi', task: 't', session: 'devin-s' }, deps))
      .toMatchObject({ status: 'invalid' });
    // grok and claude have no send surface: coordinates are a usage error,
    // a bare send reaches the honest stub refusal.
    for (const provider of ['grok', 'claude'] as const) {
      expect(await sendBusProviderMessage({ provider, to: 'agent-codex', text: 'hi', thread: 't' }, deps))
        .toMatchObject({ status: 'invalid' });
      expect(await sendBusProviderMessage({ provider, to: 'agent-codex', text: 'hi' }, { policy: () => allowed }))
        .toMatchObject({ status: 'refused' });
    }
    expect(BUS_SEND_PROVIDERS).toEqual(['codex', 'devin', 'grok', 'claude']);
  });

  it('sends codex through exec only after the gate allows', async () => {
    const calls: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => { calls.push([...args]); return { code: 0 }; };
    const sent = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: 'hello', thread: 'thread-1' },
      { exec, policy: () => allowed });
    expect(sent).toMatchObject({ status: 'sent' });
    expect(calls).toEqual([['queue', '--thread', 'thread-1', '--message', 'hello']]);

    calls.length = 0;
    const drafted = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: 'hello', thread: 'thread-1' },
      { exec, policy: () => ({ teamIdentities: team, confirmedByMason: false }) });
    expect(drafted.status).toBe('drafted');
    expect(calls).toEqual([]);

    const refused = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-other', text: 'hello', thread: 'thread-1' },
      { exec, policy: () => allowed });
    expect(refused.status).toBe('refused');
    expect(calls).toEqual([]);
  });

  it('routes devin to the tracked sender or the REST client', async () => {
    const tracked: string[] = [];
    const rest: string[] = [];
    const deps = {
      client: { sendMessage: async (orgId: string, sessionId: string, message: string) => { rest.push(`${orgId}:${sessionId}:${message}`); } },
      sendTracked: async (taskId: string, text: string) => { tracked.push(`${taskId}:${text}`); return { ok: true }; },
      policy: () => allowed,
    };
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'ping', task: 'task-1' }, deps))
      .toMatchObject({ status: 'sent' });
    expect(tracked).toEqual(['task-1:ping']);
    expect(await sendBusProviderMessage({ provider: 'devin', to: 'agent-codex', text: 'ping', org: 'org-acme', session: 'devin-session' }, deps))
      .toMatchObject({ status: 'sent' });
    expect(rest).toEqual(['org-acme:devin-session:ping']);
  });

  it('fails closed when Devin has no stored connection for a REST send', async () => {
    const result = await sendBusProviderMessage(
      { provider: 'devin', to: 'agent-codex', text: 'ping', org: 'org-acme', session: 'devin-session' },
      { policy: () => allowed });
    expect(result.status).toBe('refused');
    expect(result.reason).toContain('closed');
  });

  it('refuses credential-shaped text and paused sends before any executor', async () => {
    let called = false;
    const exec = async () => { called = true; return { code: 0 }; };
    const secret = `ghp_${'a'.repeat(36)}`;
    const scrubbed = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: secret, thread: 't' },
      { exec, policy: () => allowed });
    expect(scrubbed.status).toBe('refused');
    expect(called).toBe(false);

    setPause(true);
    const paused = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: 'hi', thread: 't' },
      { exec, policy: () => allowed });
    expect(paused.status).toBe('refused');
    expect(paused.reason).toContain('paused');
    expect(called).toBe(false);
  });

  it('reads the real host send policy when none is injected', async () => {
    const root = temp();
    vi.stubEnv('HOME', root);
    mkdirSync(join(root, '.ashlr'), { recursive: true });
    writeFileSync(join(root, '.ashlr/agent-network.toml'),
      '[team]\nidentities = [{ channel = "bus", id = "agent-codex" }]\n', { mode: 0o600 });
    writeFileSync(join(root, '.ashlr/comms.toml'), 'confirmedByMason = true\n', { mode: 0o600 });
    const calls: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => { calls.push([...args]); return { code: 0 }; };
    const sent = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: 'hi', thread: 't-1' }, { exec });
    expect(sent.status).toBe('sent');
    expect(calls).toEqual([['queue', '--thread', 't-1', '--message', 'hi']]);

    // The same host without Mason's confirmation drafts instead of sending.
    rmSync(join(root, '.ashlr/comms.toml'));
    calls.length = 0;
    const drafted = await sendBusProviderMessage(
      { provider: 'codex', to: 'agent-codex', text: 'hi', thread: 't-1' }, { exec });
    expect(drafted.status).toBe('drafted');
    expect(calls).toEqual([]);
  });
});

describe('agents bus send argv', () => {
  const run = (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    return runAgentsBusUnified(argv, text => out.push(text), text => err.push(text))
      .then(code => ({ code, out, err }));
  };

  it('rejects a bad provider, missing flags and inapplicable coordinates as exit 2', async () => {
    expect((await run(['send', '--provider', 'gpt', '--to', 'a', '--text', 'x'])).code).toBe(2);
    expect((await run(['send', '--provider', 'codex', '--to', 'a', '--text', 'x'])).code).toBe(2);
    expect((await run(['send', '--provider', 'devin', '--to', 'a', '--text', 'x', '--task', 't', '--session', 's'])).code).toBe(2);
    expect((await run(['send', '--provider', 'codex', '--to', 'a', '--text', 'x', '--thread', 't', 'extra'])).code).toBe(2);
    expect((await run(['send', '--provider', 'codex', '--to', 'a'])).code).toBe(2);
  });

  it('reports the gated verdict: refused exits 1, json carries the reason', async () => {
    // The hermetic home has no allowlisted identities, so the send policy
    // refuses before any provider executor could run.
    const refused = await run(['send', '--provider', 'grok', '--to', 'agent-codex', '--text', 'ping', '--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out[0]!)).toMatchObject({ status: 'refused' });
  });
});
