import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyOwnerSettings, OWNER_SECRET_HANDLES, type OwnerChannelTransport } from '../src/core/comms/owner-channel.js';
import type { PhoneChannel } from '../src/core/comms/owner-live-status.js';
import { OWNER_LIVE_REPLY_INTERVAL_MS, replyHash, sendLeaderReplyToPhone, type OwnerLiveReplyReport } from '../src/core/comms/owner-live-reply.js';
import { setPause } from '../src/core/comms/pause.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

// Live holds are read from the process home (pause.json and KILL both resolve under it), so each
// fixture points HOME at its own temp dir. Nothing here reads or writes the real host ~/.ashlr.
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true }));
});

const TEXT = 'Private reply';
const HASH = replyHash(TEXT);
type Hold = 'pause' | 'KILL';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'reply-live-gate-')); roots.push(home);
  vi.stubEnv('HOME', home);
  const runsDir = join(home, 'runs');
  const clock = { t: 1_700_000_000_000 };
  const calls: { channel: PhoneChannel; key: string }[] = [];
  // The first telegram delivery parks here until the test releases it, so a hold can land during an await.
  let parked: { enter: () => void; free: Promise<void> } | undefined;
  const transport = (channel: PhoneChannel): OwnerChannelTransport => ({
    async pull() { return []; },
    async deliver(input) {
      calls.push({ channel, key: input.idempotencyKey });
      if (parked && channel === 'telegram') {
        const gate = parked; parked = undefined;
        gate.enter();
        await gate.free;
      }
      return { status: 'sent', reason: 'sent' };
    },
  });
  const options: OwnerThreadOptions = {
    runsDir, now: () => clock.t,
    settings: { ...emptyOwnerSettings(), owners: { imessage: 'owner-one', telegram: 'owner-two' },
      imessageBridge: 'loopback', secretHandles: { telegram: OWNER_SECRET_HANDLES.telegram }, confirmed: true,
      team: [{ channel: 'imessage', id: 'owner-one' }, { channel: 'telegram', id: 'owner-two' }] },
    transports: { imessage: transport('imessage'), telegram: transport('telegram') },
  };
  const state = join(runsDir, 'leader', 'owner-live-reply.json');
  const run = (overrides: Partial<{ apply: boolean; halted: boolean; paused: boolean }> = {}) =>
    sendLeaderReplyToPhone(options, { apply: true, halted: false, paused: false, replies: [{ at: '2026-11-28', text: TEXT, source: 'plan-log' }], ...overrides });
  const parkNextTelegram = () => {
    let enter!: () => void; let release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const free = new Promise<void>(resolve => { release = resolve; });
    parked = { enter, free };
    return { entered, release };
  };
  const hold = (kind: Hold): void => {
    if (kind === 'pause') { setPause(true); return; }
    mkdirSync(join(home, '.ashlr'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'kill switch active\n', { mode: 0o600 });
  };
  const clear = (kind: Hold): void => {
    if (kind === 'pause') setPause(false);
    else rmSync(join(home, '.ashlr', 'KILL'), { force: true });
  };
  const readState = () => JSON.parse(readFileSync(state, 'utf8')) as { lastSentAt: number; delivered: Record<string, PhoneChannel[]> };
  const advance = () => { clock.t += OWNER_LIVE_REPLY_INTERVAL_MS; };
  return { options, state, calls, clock, run, parkNextTelegram, hold, clear, readState, advance };
}

it.each<Hold>(['pause', 'KILL'])('a %s raised during the first await stops the second destination and keeps the first delivery', async kind => {
  const f = fixture();
  const park = f.parkNextTelegram();
  const first = f.run();
  await park.entered;
  f.hold(kind);
  park.release();
  const report = await first;
  expect(report.reason).toBe('sent');
  expect(report.sent).toEqual(['telegram']);
  expect(report.skipped).toContainEqual({ channel: 'imessage', reason: expect.stringContaining('held') });
  expect(f.calls.map(c => c.channel)).toEqual(['telegram']);
  expect(f.readState()).toMatchObject({ lastSentAt: f.clock.t, delivered: { [HASH]: ['telegram'] } });
});

it.each<Hold>(['pause', 'KILL'])('after the %s clears, the hourly interval gates the retry and only the pending destination sends', async kind => {
  const f = fixture();
  const park = f.parkNextTelegram();
  const first = f.run();
  await park.entered;
  f.hold(kind);
  park.release();
  await first;
  f.clear(kind);
  expect((await f.run()).reason).toBe('too-soon');
  expect(f.calls.map(c => c.channel)).toEqual(['telegram']);
  f.advance();
  const retry = await f.run();
  expect(retry.reason).toBe('sent');
  expect(retry.sent).toEqual(['imessage']);
  expect(f.calls.map(c => c.channel)).toEqual(['telegram', 'imessage']);
  expect(f.calls[1]?.key).toBe(`owner-live-${HASH.slice(0, 24)}-imessage`);
  expect(f.readState().delivered[HASH]).toEqual(['telegram', 'imessage']);
  f.advance();
  expect((await f.run()).reason).toBe('already-sent');
  expect(f.calls).toHaveLength(2);
});

it('does not send a destination that was disabled during an earlier await', async () => {
  const f = fixture();
  const park = f.parkNextTelegram();
  const first = f.run();
  await park.entered;
  f.options.settings.team = f.options.settings.team.filter(identity => identity.channel !== 'imessage');
  park.release();
  const report = await first;
  expect(report.sent).toEqual(['telegram']);
  expect(f.calls.map(c => c.channel)).toEqual(['telegram']);
  expect(report.skipped).toContainEqual({ channel: 'imessage', reason: expect.stringContaining('not in the team list') });
  expect(f.readState().delivered[HASH]).toEqual(['telegram']);
});

it.each<[string, (f: ReturnType<typeof fixture>) => Promise<OwnerLiveReplyReport>]>([
  ['an explicit halted input', f => f.run({ halted: true })],
  ['an explicit paused input', f => f.run({ paused: true })],
  ['halted in the options', f => { f.options.halted = true; return f.run(); }],
  ['paused in the options', f => { f.options.paused = true; return f.run(); }],
  ['a pause already on disk', f => { f.hold('pause'); return f.run(); }],
  ['KILL already armed', f => { f.hold('KILL'); return f.run(); }],
])('sends nothing and records nothing with %s', async (_label, attempt) => {
  const f = fixture();
  const report = await attempt(f);
  expect(report.reason).toBe('halted');
  expect(report.sent).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(existsSync(f.state)).toBe(false);
});
