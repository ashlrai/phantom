import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import { setPause } from '../src/core/comms/pause.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setPause(false);
  rmSync(killSwitchPath(), { force: true });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Live receipts need the real clock: claims and TTLs compare against Date.now().
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fake-bus-send-gate-'));
  chmodSync(root, 0o700);
  roots.push(root);
  const options = { root };
  let count = 0;
  const run = async (args: string[]) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
    try {
      const code = await cmdCommsBus(args, options);
      return { code, out: lines.map(line => JSON.parse(line) as Record<string, unknown>) };
    } finally { spy.mockRestore(); }
  };
  const postFile = async (envelope: unknown) => {
    const file = join(root, `fake-envelope-${count++}.json`);
    writeFileSync(file, JSON.stringify(envelope), { mode: 0o600 });
    const { code, out } = await run(['post', '--file', file]);
    return { code, receipt: out[0] as { status: string; reason?: string } };
  };
  const batchFile = async (envelopes: unknown[]) => {
    const file = join(root, `fake-batch-${count++}.json`);
    writeFileSync(file, JSON.stringify(envelopes), { mode: 0o600 });
    const { code, out } = await run(['post-batch', '--file', file]);
    return { code, receipt: out[0] as { status: string; reason?: string } };
  };
  const inboxCount = async () => {
    const { code, out } = await run(['read', '--after', '0']);
    expect(code).toBe(0);
    return (out[0]!.messages as unknown[]).length;
  };
  return { root, run, postFile, batchFile, inboxCount };
}

const envelope = (id: string, to = 'agent-b') => ({
  id, from: 'agent-a', to, priority: 'P2', ttl: 60000, body: { text: 'fake work' },
});

it('refuses every comms bus write verb while the comms pause is engaged and appends nothing', async () => {
  const f = fixture();
  setPause(true);

  const posted = await f.postFile(envelope('fake-p1'));
  expect(posted.code).toBe(1);
  expect(posted.receipt).toMatchObject({ status: 'refused', reason: 'Communications are paused.' });

  const batch = await f.batchFile([envelope('fake-b1'), envelope('fake-b2')]);
  expect(batch.code).toBe(1);
  expect(batch.receipt).toMatchObject({ status: 'refused', reason: 'Communications are paused.' });

  const publish = await f.run(['group', 'publish', 'room1', 'alerts', 'fake-g1', 'agent-a', '60000', '{"text":"hi"}']);
  expect(publish.code).toBe(1);
  expect(publish.out[0]).toMatchObject({ status: 'refused', reason: 'Communications are paused.' });

  const heartbeat = await f.run(['group', 'heartbeat', 'room1', 'alerts', 'fake-h1', 'agent-a', 'online']);
  expect(heartbeat.code).toBe(1);
  expect(heartbeat.out[0]).toMatchObject({ status: 'refused', reason: 'Communications are paused.' });

  // The refused sends never reached the durable store.
  expect(await f.inboxCount()).toBe(0);
});

it('refuses the post reply path and group writes while the kill switch is on', async () => {
  const f = fixture();
  // Seed a parent the reply can address before the gate engages.
  expect((await f.postFile(envelope('fake-parent', 'agent-a'))).receipt.status).toBe('posted');

  mkdirSync(join(killSwitchPath(), '..'), { recursive: true });
  writeFileSync(killSwitchPath(), 'on\n', { mode: 0o600 });

  const reply = await f.run(['post', '--reply-to', 'fake-parent', '--id', 'fake-reply', '--from', 'agent-a', '--text', 'fake reply']);
  expect(reply.code).toBe(1);
  expect(reply.out[0]).toMatchObject({ status: 'refused', reason: 'Kill switch is on.' });

  const publish = await f.run(['group', 'publish', 'room1', 'alerts', 'fake-g2', 'agent-a', '60000', '{}']);
  expect(publish.code).toBe(1);
  expect(publish.out[0]).toMatchObject({ status: 'refused', reason: 'Kill switch is on.' });

  // Only the pre-gate parent remains; the refused reply added nothing.
  expect(await f.inboxCount()).toBe(1);
});

it('posts normally again once the pause clears', async () => {
  const f = fixture();
  setPause(true);
  expect((await f.postFile(envelope('fake-p2'))).receipt.status).toBe('refused');
  setPause(false);
  const posted = await f.postFile(envelope('fake-p3'));
  expect(posted.code).toBe(0);
  expect(posted.receipt.status).toBe('posted');
  expect(await f.inboxCount()).toBe(1);
});
