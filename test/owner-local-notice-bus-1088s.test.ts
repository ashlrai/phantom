import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { postOwnerNotice, postOwnerThreadNotice, readOwnerCommsStatus, readOwnerThread, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
const settings: OwnerThreadSettings = {
  owners: { desktop: 'local-owner', telegram: 'telegram:100', email: 'email:owner@example.com', imessage: 'owner@example.com', slack: 'U0123456789' },
  secretHandles: { telegram: 'phm_TELEGRAM_BOT_TOKEN', email: 'phm_EMAIL_CREDENTIAL', slack: 'phm_SLACK_BOT_TOKEN' },
  imessageBridge: 'loopback', confirmed: true,
  team: [{ channel: 'bus', id: 'local-owner' }],
};
const now = () => 1_700_000_000_000;
const privateText = 'Fake private excerpt: violet badger rendezvous';
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'local-notice-bus-'));
  roots.push(runsDir);
  const deliver = vi.fn(async () => ({ status: 'sent' as const, reason: 'ok' }));
  const pull = vi.fn(async () => []);
  const transport = { deliver, pull };
  const options: OwnerThreadOptions = { runsDir, busRoot: join(runsDir, 'bus'), now, settings, halted: false, paused: false,
    transports: { desktop: transport, telegram: transport, email: transport, imessage: transport, slack: transport } };
  return { options, deliver, pull };
}
function bus(root: string) {
  const page = listBusInboxAfter(0, 100, { root, now });
  if (page.status !== 'ok') throw new Error('bus unreadable');
  return page.messages;
}
function serializedFiles(dir: string): string {
  return readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? serializedFiles(path) : readFileSync(path, 'utf8');
  }).join('\n');
}

describe('local notice bus mirror', () => {
  it('preserves private local text and posts one redacted signal without transport delivery', async () => {
    const { options, deliver, pull } = fixture();
    expect((await postOwnerThreadNotice(privateText, 'local-notice-0001', options)).status).toBe('accepted');
    expect((await postOwnerThreadNotice(privateText, 'local-notice-0001', options)).status).toBe('duplicate');
    expect(readOwnerThread(options).messages).toHaveLength(1);
    expect(readOwnerThread(options).messages[0]?.text).toBe(privateText);
    const messages = bus(options.busRoot!);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.envelope).toMatchObject({ id: 'ot-local-notice-0001', body: { kind: 'owner-thread', channel: 'bus', redacted: true } });
    expect(serializedFiles(options.busRoot!)).not.toContain(privateText);
    expect(deliver).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
  });

  it('retries redacted after reload and retains ordinary desktop mirror behavior', async () => {
    const { options, deliver, pull } = fixture();
    const goodBus = options.busRoot!;
    const blocker = join(options.runsDir, 'blocker');
    writeFileSync(blocker, 'x');
    expect((await postOwnerThreadNotice(privateText, 'local-notice-0002', { ...options, busRoot: join(blocker, 'bus') })).status).toBe('accepted');
    expect(readOwnerThread(options).messages[0]?.text).toBe(privateText);
    expect(readOwnerCommsStatus(options).pendingMirrors).toBe(1);
    const reloaded: OwnerThreadOptions = { runsDir: options.runsDir, busRoot: goodBus, now, settings, halted: false, paused: false, transports: options.transports };
    expect((await postOwnerNotice({ text: 'ordinary desktop message', idempotencyKey: 'ordinary-notice-01' }, reloaded)).status).toBe('accepted');
    expect(readOwnerCommsStatus(reloaded).pendingMirrors).toBe(0);
    const messages = bus(goodBus);
    expect(messages).toHaveLength(2);
    expect(messages.find(m => m.envelope.id === 'ot-local-notice-0002')?.envelope.body).toMatchObject({ redacted: true });
    expect(messages.find(m => m.envelope.id === 'ot-ordinary-notice-01')?.envelope.body).toMatchObject({ text: 'ordinary desktop message' });
    expect(serializedFiles(goodBus)).not.toContain(privateText);
    expect((await postOwnerThreadNotice(privateText, 'local-notice-0002', reloaded)).status).toBe('duplicate');
    expect(bus(goodBus)).toHaveLength(2);
    expect(deliver).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
  });
});
