import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cmdFleetBoardNotify } from '../src/cli/fleet-board-notify.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { postBusReply } from '../src/core/fleet/bus-reply-post.js';
import { boardNotifyLedgerKey, boardNotifyLedgerPath, readBoardNotifySent,
  type BoardNotifySender } from '../src/core/fleet/work-board-notify.js';

it('posts recorded outcome provenance through fleet board-notify and dedupes later reads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recut-fleetcore-n29c-'));
  const root = join(dir, 'bus');
  const stateDir = join(dir, 'notify');
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const slack = vi.fn<BoardNotifySender>().mockReturnValue({ status: 'sent', receipt: 'fake-slack-receipt' });
  const thread = 'T0FKECORE/C0FKECORE/1700000000.000029';
  let now = Date.parse('2026-11-20T10:00:00Z');
  const run = () => cmdFleetBoardNotify(['--root', root, '--state-dir', stateDir, '--json'],
    { senders: { slack }, killed: false, now: () => now });

  try {
    for (const id of ['fake-blocked', 'fake-verified']) {
      const receipt = appendBusInbox({
        id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 600_000,
        channel: 'slack', channel_ref: thread,
        sender: { agent_id: 'fake-peer', vendor: 'fake', human: false, team: true },
        external: false, body: { kind: 'work' },
      }, { root, now: () => now });
      expect(receipt.status).toBe('posted');
    }
    expect(await run()).toBe(0);
    expect(slack).not.toHaveBeenCalled();

    now += 60_000;
    const evidenceAt = new Date(now).toISOString();
    expect(postBusReply('fake-blocked', 'fake-blocker-reply', { blocked: { dependency: 'fake-dependency' } },
      { root, now: () => now }).outcome).toBe('posted');
    expect(postBusReply('fake-verified', 'fake-proof-reply', { verified: { tests: 'fake suite passed' } },
      { root, now: () => now }).outcome).toBe('posted');

    now += 60_000;
    expect(await run()).toBe(0);
    const notices = new Map(slack.mock.calls.map(([notice]) => [notice.state, notice]));
    expect(slack).toHaveBeenCalledTimes(2);
    expect(notices.get('BLOCKED')).toMatchObject({ sourceThread: thread, text: expect.stringContaining(
      `evidence date: ${evidenceAt}; evidence source: bus-reply:fake-blocker-reply`) });
    expect(notices.get('VERIFIED')).toMatchObject({ sourceThread: thread, text: expect.stringContaining(
      `evidence date: ${evidenceAt}; evidence source: bus-reply:fake-proof-reply`) });
    const sent = readBoardNotifySent(boardNotifyLedgerPath(stateDir));
    for (const notice of notices.values()) {
      expect(sent).toContain(boardNotifyLedgerKey(notice.itemId, notice.state, notice.delta));
    }

    now += 60_000;
    expect(await run()).toBe(0);
    expect(slack).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
