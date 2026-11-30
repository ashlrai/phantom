import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

vi.mock('../src/core/fleet/mason-outbox.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/fleet/mason-outbox.js')>(),
  readPlanLogReplies: vi.fn(),
}));
import { readPlanLogReplies } from '../src/core/fleet/mason-outbox.js';
import { sendOwnerPlanReply } from '../src/core/comms/owner-reply.js';

const roots: string[] = [];
afterEach(() => { vi.resetAllMocks(); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'plan-binding-')); roots.push(runsDir);
  const deliver = vi.fn(async () => ({ status: 'sent' as const, reason: 'sent' }));
  const options: OwnerThreadOptions = { runsDir, settings: { owners: { imessage: 'fake-owner' }, secretHandles: {}, imessageBridge: 'loopback', confirmed: true, team: [{ channel: 'imessage', id: 'fake-owner' }] }, transports: { imessage: { pull: async () => [], deliver } } };
  return { options, deliver, state: join(runsDir, 'leader', 'owner-reply.json') };
}
function deferredRead() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(readPlanLogReplies).mockImplementation(async () => {
    await wait;
    return { sourceState: 'healthy', entries: [{ id: 'plan-1234567890abcdef', text: 'Fake plan reply' }] } as Awaited<ReturnType<typeof readPlanLogReplies>>;
  });
  return release;
}

it.each(['owner', 'team', 'bridge', 'halted', 'paused'] as const)('blocks a changed %s during the read without consuming the reply', async change => {
  const f = fixture(); const release = deferredRead();
  const pending = sendOwnerPlanReply(f.options);
  if (change === 'owner') f.options.settings.owners.imessage = 'fake-other';
  if (change === 'team') f.options.settings.team = [];
  if (change === 'bridge') f.options.settings.imessageBridge = 'off';
  if (change === 'halted') f.options.halted = true;
  if (change === 'paused') f.options.paused = true;
  release();
  expect((await pending).status).toBe('blocked');
  expect(f.deliver).not.toHaveBeenCalled();
  expect(existsSync(f.state)).toBe(false);
  f.options.settings.owners.imessage = 'fake-owner';
  f.options.settings.team = [{ channel: 'imessage', id: 'fake-owner' }];
  f.options.settings.imessageBridge = 'loopback'; f.options.halted = false; f.options.paused = false;
  expect((await sendOwnerPlanReply(f.options)).status).toBe('sent');
  expect(f.deliver).toHaveBeenCalledTimes(1);
});

it('sends to the original owner when the binding remains unchanged', async () => {
  const f = fixture(); const release = deferredRead();
  const pending = sendOwnerPlanReply(f.options); release();
  expect((await pending).status).toBe('sent');
  expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'fake-owner' }));
});
