import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import { sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-thread-unknown-')); roots.push(runsDir);
  const dir = join(runsDir, 'leader'); mkdirSync(dir);
  const thread = join(dir, 'owner-thread.json'); const state = join(dir, 'owner-live-reply.json');
  let calls = 0;
  const settings = { ...emptyOwnerSettings(), owners: { imessage: 'fake-owner' }, imessageBridge: 'loopback' as const, confirmed: true, team: [{ channel: 'imessage' as const, id: 'fake-owner' }] };
  const transports = { imessage: { async pull() { return []; }, async deliver() { calls++; return { status: 'sent' as const, reason: 'sent' }; } } };
  const options: OwnerThreadOptions = { runsDir, now: () => 1_700_000_000_000, settings, transports };
  const run = (apply = true) => sendLeaderReplyToPhone(options, { readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }), apply, halted: false, paused: false, replies: [{ at: '2026-11-21', text: 'First reply', source: 'plan-log' }] });
  return { thread, state, lock: join(dir, 'owner-live-reply.lock'), run, calls: () => calls };
}

for (const kind of ['malformed', 'directory'] as const) {
  for (const existing of [false, true]) {
    it(`${kind} thread with ${existing ? 'existing' : 'absent'} ledger fails closed and recovers`, async () => {
      const f = fixture();
      if (kind === 'malformed') writeFileSync(f.thread, '{broken'); else mkdirSync(f.thread);
      const ledger = JSON.stringify({ lastSentAt: 0, hashes: [], delivered: {} });
      if (existing) writeFileSync(f.state, ledger);
      for (const apply of [false, true]) {
        const report = await f.run(apply);
        expect(report).toMatchObject({ reason: 'not-delivered', sent: [], planned: [] });
        expect(f.calls()).toBe(0);
        expect(existsSync(f.lock)).toBe(false);
        if (existing) expect(readFileSync(f.state, 'utf8')).toBe(ledger);
        else expect(existsSync(f.state)).toBe(false);
      }
      rmSync(f.thread, { recursive: true });
      expect((await f.run()).reason).toBe('sent');
      expect((await f.run()).reason).toBe('already-sent');
      expect(f.calls()).toBe(1);
    });
  }
}

it('a missing first-run thread permits planning and delivery', async () => {
  const f = fixture();
  expect(await f.run(false)).toMatchObject({ reason: 'planned', planned: ['imessage'] });
  expect((await f.run()).reason).toBe('sent');
  expect(f.calls()).toBe(1);
});
