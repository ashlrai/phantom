import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { emptyOwnerSettings, OWNER_SECRET_HANDLES, type OwnerChannelTransport, type OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-midflight-')); roots.push(runsDir);
  const settings: OwnerThreadSettings = { ...emptyOwnerSettings(), owners: { telegram: 'owner-one', imessage: 'owner-two' },
    secretHandles: { telegram: OWNER_SECRET_HANDLES.telegram }, imessageBridge: 'loopback', confirmed: true,
    team: [{ channel: 'telegram' as const, id: 'owner-one' }, { channel: 'imessage' as const, id: 'owner-two' }] };
  let current = structuredClone(settings);
  let paused = false, halted = false, fail = false, now = 1_700_000_000_000;
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const deferred = new Promise<void>(resolve => { release = resolve; });
  const calls: string[] = [];
  const transport = (channel: string): OwnerChannelTransport => ({
    async pull() { return []; },
    async deliver() { calls.push(channel); if (channel === 'telegram') { started(); await deferred; } return { status: 'sent', reason: 'sent' }; },
  });
  const options: OwnerThreadOptions = { runsDir, settings, now: () => now, transports: { telegram: transport('telegram'), imessage: transport('imessage') } };
  const run = () => sendLeaderReplyToPhone(options, { apply: true, halted: false, paused: false,
    replies: [{ at: '2026-11-21', text: 'Update', source: 'plan-log' }],
    readCurrentPolicy: () => { if (fail) throw new Error('unavailable'); return { settings: current, paused, halted }; } });
  return { run, entered, release, calls, current: () => current, disable: () => { current.imessageBridge = 'off'; },
    changeOwner: () => { current.owners.imessage = 'another-owner'; current.team[1]!.id = 'another-owner'; },
    pause: () => { paused = true; }, kill: () => { halted = true; }, fail: () => { fail = true; },
    restore: () => { current = structuredClone(settings); paused = false; halted = false; fail = false; now += OWNER_LIVE_REPLY_INTERVAL_MS; },
    state: () => JSON.parse(readFileSync(join(runsDir, 'leader', 'owner-live-reply.json'), 'utf8')) as { delivered: Record<string, string[]> } };
}

it.each(['disable', 'pause', 'kill', 'fail', 'changeOwner'] as const)('stops the next destination after %s and retries only the missing receipt', async change => {
  const f = fixture();
  const attempt = f.run(); await f.entered; f[change](); f.release();
  const report = await attempt;
  expect(f.calls).toEqual(['telegram']);
  expect(report.reason).toBe('sent'); expect(report.sent).toEqual(['telegram']); expect(report.planned).toEqual([]);
  expect(report.skipped.some(item => item.channel === 'imessage')).toBe(true);
  expect(Object.values(f.state().delivered)[0]).toHaveLength(1);
  f.restore();
  const retry = await f.run();
  expect(retry.sent).toEqual(['imessage']); expect(f.calls).toEqual(['telegram', 'imessage']);
  expect(Object.values(f.state().delivered)[0]).toHaveLength(2);
});

it('delivers both destinations when policy remains unchanged', async () => {
  const f = fixture(); const attempt = f.run(); await f.entered; f.release();
  const report = await attempt;
  expect(report.sent).toEqual(['telegram', 'imessage']); expect(report.planned).toEqual([]);
  expect(f.calls).toEqual(['telegram', 'imessage']);
});
