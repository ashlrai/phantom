import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { postOwnerNotice, readOwnerThread, sendOwnerHello, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'hello-binding-'));
  roots.push(runsDir);
  const calls: Array<{ ownerId: string; idempotencyKey: string }> = [];
  let refuse = false;
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), halted: false, paused: false,
    settings: { owners: { telegram: 'synthetic-a' }, secretHandles: { telegram: 'phm_TELEGRAM_BOT_TOKEN' }, imessageBridge: 'off', confirmed: true, team: [{ channel: 'telegram', id: 'synthetic-a' }] },
    transports: { telegram: { async pull() { return []; }, async deliver(input) { calls.push(input); return { status: refuse ? 'refused' : 'sent', reason: 'fixture' }; } } },
  };
  return { options, calls, refuse: (value: boolean) => { refuse = value; } };
}
const row = (result: Awaited<ReturnType<typeof sendOwnerHello>>) => result.deliveries.find(item => item.channel === 'telegram')?.status;

it('binds receipts and transport keys to the verified owner and deduplicates concurrent retries', async () => {
  const { options, calls } = fixture();
  expect(row(await sendOwnerHello(options))).toBe('sent');
  options.settings.owners.telegram = 'synthetic-b';
  options.settings.team = [{ channel: 'telegram', id: 'synthetic-b' }];
  const results = await Promise.all([sendOwnerHello(options), sendOwnerHello(options)]);
  expect(results.filter(result => row(result) === 'sent')).toHaveLength(1);
  expect(results.every(result => row(result) === 'sent' || row(result) === 'duplicate' || result.status === 'unavailable')).toBe(true);
  expect(calls.map(call => call.ownerId)).toEqual(['synthetic-a', 'synthetic-b']);
  expect(calls[0]!.idempotencyKey).not.toBe(calls[1]!.idempotencyKey);
  expect(JSON.stringify(calls.map(call => call.idempotencyKey))).not.toContain('synthetic');
  expect(row(await sendOwnerHello(options))).toBe('duplicate');
});

it('does not infer a binding from an old receipt and preserves the old thread', async () => {
  const { options, calls } = fixture();
  const dir = join(options.runsDir, 'leader');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner-thread.json'), JSON.stringify({ v: 1, threadId: 'owner', messages: [], deliveries: { 'hello-telegram-v1:telegram': 'sent' } }));
  expect(row(await sendOwnerHello(options))).toBe('sent');
  expect(row(await sendOwnerHello(options))).toBe('duplicate');
  expect(calls.map(call => call.ownerId)).toEqual(['synthetic-a']);
  expect(readOwnerThread(options).messages).toHaveLength(1);
});

it('checks current gates before reporting an earlier receipt', async () => {
  const { options, calls } = fixture();
  expect(row(await sendOwnerHello(options))).toBe('sent');
  options.settings.secretHandles = {};
  expect(row(await sendOwnerHello(options))).toBe('disabled');
  options.settings.secretHandles = { telegram: 'phm_TELEGRAM_BOT_TOKEN' };
  options.settings.confirmed = false;
  expect(row(await sendOwnerHello(options))).toBe('refused');
  options.settings.confirmed = true;
  options.transports = {};
  expect(row(await sendOwnerHello(options))).toBe('disabled');
  expect(calls).toHaveLength(1);
});

it('retries a refused transport and keeps the binding receipt after archival', async () => {
  const { options, calls, refuse } = fixture();
  options.capacity = { messages: 2, bytes: 1_048_576 };
  refuse(true);
  expect(row(await sendOwnerHello(options))).toBe('refused');
  refuse(false);
  expect(row(await sendOwnerHello(options))).toBe('sent');
  expect(calls[0]!.idempotencyKey).toBe(calls[1]!.idempotencyKey);
  await postOwnerNotice({ text: 'fixture one', idempotencyKey: 'fixture-one' }, options);
  await postOwnerNotice({ text: 'fixture two', idempotencyKey: 'fixture-two' }, options);
  expect(readOwnerThread(options).messages.some(message => message.text.includes('Leader is live'))).toBe(false);
  expect(row(await sendOwnerHello(options))).toBe('duplicate');
  expect(calls).toHaveLength(2);
});
