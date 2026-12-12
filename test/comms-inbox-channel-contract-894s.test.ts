import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { readUnifiedInbox } from '../src/core/comms/unified-inbox.js';
import { parseUnifiedInboxQuery } from '../src/core/comms/unified-inbox-query.js';
import { parseFleetCommsInboxArgs, readFleetCommsInbox } from '../src/mcp/fleet-comms-inbox.js';

it('parses and composes channel filters through the MCP inbox handler', async () => {
  const root = mkdtempSync(join(tmpdir(), 'inbox-contract-894-'));
  try {
    const opts = { runsDir: join(root, 'runs'), busRoot: join(root, 'bus') };
    for (const [id, to] of [['one', 'group:eng:general'], ['two', 'group:ops:alerts']]) {
      expect(appendBusInbox({ id: id!, from: 'agent:peer', to: to!, priority: 'P2', ttl: 60000,
        body: { kind: 'work', text: `synthetic ${id}` } }, { root: opts.busRoot }).status).toBe('posted');
    }
    expect(parseUnifiedInboxQuery(new URLSearchParams('channel=eng&source=bus&contains=one')))
      .toMatchObject({ ok: true, query: { filter: { channel: 'eng', source: 'bus', contains: 'one' } } });
    expect(parseUnifiedInboxQuery(new URLSearchParams('channel=Bad')).ok).toBe(false);
    expect(parseFleetCommsInboxArgs({ channel: 'bad name' })).toBeNull();
    const read = (args: Record<string, unknown>) => readFleetCommsInbox(parseFleetCommsInboxArgs(args)!,
      { runsDir: opts.runsDir, read: options => readUnifiedInbox({ ...options, busRoot: opts.busRoot }) });
    const matching = await read({ channel: 'eng', source: 'bus', contains: 'one' });
    expect(matching.items.map(item => item.id)).toEqual(['bus:one']);
    expect((await read({ channel: 'ops', source: 'bus', contains: 'one' })).items).toEqual([]);
    expect((await read({ channel: 'eng', source: 'mailbox', contains: 'one' })).items).toEqual([]);

    // The topic dimension composes the same way: group:eng:general cites
    // topic 'general', group:ops:alerts cites 'alerts' — never the room name.
    expect(parseUnifiedInboxQuery(new URLSearchParams('topic=general&source=bus&contains=one')))
      .toMatchObject({ ok: true, query: { filter: { topic: 'general', source: 'bus', contains: 'one' } } });
    expect(parseUnifiedInboxQuery(new URLSearchParams('topic=Bad')).ok).toBe(false);
    expect(parseFleetCommsInboxArgs({ topic: 'bad name' })).toBeNull();
    const topicRead = (args: Record<string, unknown>) => readFleetCommsInbox(parseFleetCommsInboxArgs(args)!,
      { runsDir: opts.runsDir, read: options => readUnifiedInbox({ ...options, busRoot: opts.busRoot }) });
    expect((await topicRead({ topic: 'general', source: 'bus' })).items.map(item => item.id))
      .toEqual(['bus:one']);
    expect((await topicRead({ topic: 'alerts', source: 'bus' })).items.map(item => item.id))
      .toEqual(['bus:two']);
    expect((await topicRead({ topic: 'eng', source: 'bus' })).items).toEqual([]);
    // channel AND topic compose into one room AND one topic.
    expect((await topicRead({ channel: 'eng', topic: 'general', source: 'bus' })).items.map(item => item.id))
      .toEqual(['bus:one']);
    expect((await topicRead({ channel: 'ops', topic: 'general', source: 'bus' })).items).toEqual([]);

    // The repo dimension joins items' job citations to the feed jobs
    // announced for that owner/name repo — the same job.repo scope
    // work feed --repo applies, under the shared busWorkFeedRepoKey rule.
    expect(appendBusInbox({ id: 'job-a', from: 'agent:peer', to: 'leaders', priority: 'P2', ttl: 60000,
      body: { kind: 'work.post', jobId: 'RQ-CONTRACT-A', title: 'fake repo job',
        provider: 'codex-cmp', repo: 'ashlrai/phantom', claimKeys: ['queue:RQ-CONTRACT-A'] } },
      { root: opts.busRoot }).status).toBe('posted');
    expect(appendBusInbox({ id: 'job-b', from: 'agent:peer', to: 'leaders', priority: 'P2', ttl: 60000,
      body: { kind: 'work.post', jobId: 'RQ-CONTRACT-B', title: 'fake other-repo job',
        provider: 'codex-cmp', repo: 'other/repo', claimKeys: ['queue:RQ-CONTRACT-B'] } },
      { root: opts.busRoot }).status).toBe('posted');
    expect(parseUnifiedInboxQuery(new URLSearchParams('repo=ashlrai/phantom&source=bus')))
      .toMatchObject({ ok: true, query: { filter: { repo: 'ashlrai/phantom', source: 'bus' } } });
    expect(parseUnifiedInboxQuery(new URLSearchParams('repo=phantom')).ok).toBe(false);
    expect(parseFleetCommsInboxArgs({ repo: 'bad name' })).toBeNull();
    expect((await topicRead({ repo: 'ashlrai/phantom', source: 'bus' })).items.map(item => item.id))
      .toEqual(['bus-feed:RQ-CONTRACT-A']);
    expect((await topicRead({ repo: 'other/repo', source: 'bus' })).items.map(item => item.id))
      .toEqual(['bus-feed:RQ-CONTRACT-B']);
    expect((await topicRead({ repo: 'nobody/nothing', source: 'bus' })).items).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
