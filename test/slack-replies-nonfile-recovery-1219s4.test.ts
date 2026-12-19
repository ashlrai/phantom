import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { slackJournalPath } from '../src/core/agents/slack-journal.js';
import { handleCommsSlackRepliesTool } from '../src/core/comms/slack-replies-mcp.js';
import { readFleetSlackReplies } from '../src/mcp/fleet-slack-replies.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

it('recomputes reply evidence after a non-file send store is repaired', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slack-nonfile-'));
  const runsDir = join(root, 'runs');
  const stateRoot = join(root, 'ashlr', 'fleet', 'slack-transport');
  const journalPath = slackJournalPath(runsDir);
  const storePath = join(stateRoot, 'messages.json');
  const channel = 'C0FAKE0001';
  const thread = '1731000000.000100';
  const at = '2025-11-07T17:00:00.000Z';
  const ids = [fakeRequestId('nonfile-a'), fakeRequestId('nonfile-b')];
  const messages = ['1731000010.000100', '1731000011.000100'];
  const sentinel = 'synthetic-private-nonfile-sentinel';
  const rows = ids.map((requestId, i) => ({ at, decision: 'ingested', bus: 'posted', channelId: channel,
    threadTs: thread, messageTs: messages[i], requestId, private: sentinel }));
  const receipts = ids.map((id, i) => [replyKey(id), storeRow({ channel, thread, state: 'sent',
    ts: `173100005${i}.000100` })] as const);
  const writeStore = (entries: typeof receipts) => writeFileSync(storePath,
    JSON.stringify({ version: 1, messages: Object.fromEntries(entries) }), { mode: 0o600 });
  const snapshot = (directory: boolean) => ({ journalEntries: readdirSync(dirname(journalPath)).sort(),
    storeEntries: readdirSync(stateRoot).sort(), journalBytes: readFileSync(journalPath),
    store: directory ? readdirSync(storePath).sort() : readFileSync(storePath) });
  try {
    mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    mkdirSync(join(root, 'home'));
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('ASHLR_HOME', join(root, 'ashlr'));
    vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
    vi.useFakeTimers({ toFake: ['Date'] });
    writeFileSync(journalPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
    writeStore(receipts);

    for (const phase of ['initial', 'directory', 'repaired'] as const) {
      if (phase === 'directory') { rmSync(storePath); mkdirSync(storePath); }
      if (phase === 'repaired') { rmSync(storePath, { recursive: true }); writeStore([receipts[1]!]); }
      const asOf = `2025-11-07T18:0${['initial', 'directory', 'repaired'].indexOf(phase)}:00.000Z`;
      vi.setSystemTime(new Date(asOf));
      const before = snapshot(phase === 'directory');
      const native = await handleCommsSlackRepliesTool({});
      expect.soft(snapshot(phase === 'directory')).toEqual(before);
      const fleet = await readFleetSlackReplies();
      expect.soft(snapshot(phase === 'directory')).toEqual(before);
      expect.soft(fleet).toEqual(native);
      expect.soft(native).toMatchObject({ asOf, state: phase === 'directory' ? 'degraded' : 'ok',
        answered: phase === 'initial' ? 2 : phase === 'directory' ? 0 : 1,
        uncertainSends: 0, unverified: 0, uncertainRequests: 0, rejected: 0, futureDated: 0, busFailed: 0 });
      expect.soft(native).not.toHaveProperty('sendsSkipped');
      const sample = (messageTs: string) => ({ channelId: channel, threadTs: thread, messageTs, at });
      expect.soft(native).toMatchObject({ unanswered: phase === 'initial' ? 0 : phase === 'directory' ? 2 : 1,
        oldestUnansweredAt: phase === 'initial' ? null : at,
        unansweredSample: phase === 'initial' ? [] : phase === 'directory' ? messages.map(sample) : [sample(messages[0]!)] });
      const serialized = JSON.stringify(native);
      for (const forbidden of [root, sentinel, ...ids, ...ids.map(replyKey), 'EISDIR', 'Error:']) {
        expect.soft(serialized).not.toContain(forbidden);
      }
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
