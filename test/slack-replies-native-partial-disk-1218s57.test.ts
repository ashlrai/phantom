import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readSlackJournal, slackJournalPath } from '../src/core/agents/slack-journal.js';
import { readSlackSendReceipts } from '../src/core/agents/slack-send-receipts.js';
import { handleCommsSlackRepliesTool } from '../src/core/comms/slack-replies-mcp.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

it('native replies reports partial disk coverage without losing exact receipt binding, then recovers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'native-slack-partial-'));
  const runsDir = join(root, 'runs');
  const home = join(root, 'home');
  const stateRoot = join(root, 'ashlr', 'fleet', 'slack-transport');
  const journalPath = slackJournalPath(runsDir);
  const storePath = join(stateRoot, 'messages.json');
  const channel = 'C0FAKE0001';
  const thread = '1731000000.000100';
  const at = '2025-11-07T17:00:00.000Z';
  const ids = [fakeRequestId('native-partial-a'), fakeRequestId('native-partial-b')];
  const messages = ['1731000010.000100', '1731000011.000100'];
  const privateSentinel = 'synthetic-private-malformed-sentinel';
  const rows = ids.map((requestId, i) => ({ at, decision: 'ingested', bus: 'posted', channelId: channel,
    threadTs: thread, messageTs: messages[i], requestId }));
  const validReceipts = {
    [replyKey(ids[0]!)]: storeRow({ channel, thread, state: 'sent', ts: '1731000050.000100' }),
    [replyKey(ids[1]!)]: storeRow({ channel: 'C0FAKE0002', thread, state: 'sent', ts: '1731000051.000100' }),
  };
  const write = (damaged: boolean) => {
    writeFileSync(journalPath, [...rows.map(row => JSON.stringify(row)), ...(damaged ? [`{"private":"${privateSentinel}"`, '42'] : [])].join('\n') + '\n', { mode: 0o600 });
    writeFileSync(storePath, JSON.stringify({ version: 1, messages: { ...validReceipts,
      ...(damaged ? { badkey: privateSentinel, ['f'.repeat(64)]: { state: 'sent' } } : {}) } }), { mode: 0o600 });
  };
  const snapshot = () => ({ journalEntries: readdirSync(dirname(journalPath)), storeEntries: readdirSync(stateRoot),
    journalBytes: readFileSync(journalPath), storeBytes: readFileSync(storePath) });
  try {
    mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    mkdirSync(home, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
    vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2025-11-07T18:00:00.000Z'));

    for (const damaged of [true, false]) {
      write(damaged);
      const before = snapshot();
      const journal = readSlackJournal({ runsDir, limit: 4096 });
      const sends = readSlackSendReceipts({ stateRoot });
      expect(journal).toMatchObject({ state: damaged ? 'degraded' : 'ok', skipped: damaged ? 2 : 0, projectionOmitted: false });
      expect(journal.entries).toHaveLength(2);
      expect(sends.state).toBe(damaged ? 'degraded' : 'ok');
      expect(sends.receipts).toHaveLength(2);
      expect(sends.skipped).toBe(damaged ? 2 : undefined);
      expect(sends.receipts).toEqual(expect.arrayContaining([
        { key: replyKey(ids[0]!), channel, thread, state: 'sent', ts: '1731000050.000100' },
        { key: replyKey(ids[1]!), channel: 'C0FAKE0002', thread, state: 'sent', ts: '1731000051.000100' },
      ]));
      const result = await handleCommsSlackRepliesTool({});
      expect(result).toEqual({ asOf: '2025-11-07T18:00:00.000Z', state: damaged ? 'degraded' : 'ok',
        answered: 1, unanswered: 0, oldestUnansweredAt: null, uncertainSends: 0, unverified: 0,
        uncertainRequests: 1, rejected: 0, futureDated: 0, unansweredSample: [], busFailed: 0, busFailedSample: [],
        ...(damaged ? { journalSkipped: 2, sendsSkipped: 2 } : {}) });
      const serialized = JSON.stringify(result);
      for (const forbidden of [root, privateSentinel, 'ENOENT', 'EACCES', 'Error:']) expect(serialized).not.toContain(forbidden);
      expect(snapshot()).toEqual(before);
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
