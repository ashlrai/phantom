import { afterEach, expect, it, vi } from 'vitest';
import { routeLeaderText, setLeaderLineDepsForTest } from '../src/core/comms/leader-line.js';
import { buildHourShipped, readHourShipped } from '../src/core/fleet/shipped-hour.js';
import type { TelegramSendOpts } from '../src/core/integrations/telegram.js';
import type { AshlrConfig } from '../src/core/types.js';

vi.mock(import('../src/core/fleet/shipped-hour.js'), async (importOriginal) => ({
  ...await importOriginal(),
  readHourShipped: vi.fn(),
}));

afterEach(() => setLeaderLineDepsForTest(null));

it('sends the recorded last-hour headline in the owner status reply and omits an unreadable hour', async () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const observed = buildHourShipped([{ repo: 'example/repo', commits: [{
    sha: 'fake-commit', mergedAt: new Date(now - 60_000).toISOString(), subject: 'fleet update (#1)', paths: [],
  }] }], now);
  vi.mocked(readHourShipped)
    .mockResolvedValueOnce(observed)
    .mockResolvedValueOnce(buildHourShipped([null], now));
  const sendTelegram = vi.fn(async (_text: string, _opts: TelegramSendOpts) => ({ ok: true, messageId: 101 }));
  const ownerNotice = vi.fn(async () => undefined);
  setLeaderLineDepsForTest({
    now: () => now,
    narrative: async () => null,
    sendTelegram,
    ownerNotice,
    briefSources: {
      digest: {
        ledger: async () => [], appliedProposals: () => [], proposalTitle: () => null,
        cloudTasks: () => [], capacity: () => null, memos: () => [],
        fleetTruth: async (since, end) => ({
          windowStartMs: since, windowEndMs: end ?? now, merged: [],
          mergeCountState: 'unavailable', truncated: false, running: null, queued: null,
        }),
      },
      leader: () => null, cloudTasks: () => [], devinTasks: () => [], openQuestion: () => null,
      driveReport: () => null, holds: () => [], autonomy: () => ({ on: true, mode: 'on' }), comms: () => null,
    },
  });
  const chatId = '424242';
  const cfg = { comms: { enabled: true, channel: 'telegram', telegram: { botToken: 'fake-token', chatId } } } as AshlrConfig;
  const status = (messageId: number) => routeLeaderText({ kind: 'text', fromChatId: chatId, messageId }, 'status', cfg);

  expect(await status(77)).toBe(true);
  expect(sendTelegram).toHaveBeenNthCalledWith(1, expect.stringContaining(observed.headline), { replyToMessageId: 77 }, cfg);
  expect(await status(78)).toBe(true);
  expect(sendTelegram).toHaveBeenNthCalledWith(2, expect.stringContaining('merge count unavailable'), { replyToMessageId: 78 }, cfg);
  const unreadableReply = sendTelegram.mock.calls[1]![0];
  expect(unreadableReply).not.toMatch(/Last hour:|Nothing shipped in the last hour/);
  expect(sendTelegram).toHaveBeenCalledTimes(2);
  expect(ownerNotice).toHaveBeenCalledTimes(2);
  expect(readHourShipped).toHaveBeenNthCalledWith(1, { now });
  expect(readHourShipped).toHaveBeenNthCalledWith(2, { now });
}, 90_000);
