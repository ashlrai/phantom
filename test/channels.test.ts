import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  addChannel,
  buildChannelsStatus,
  channelKindForSource,
} from '../src/core/fleet/channels.js';
import { appendInboxEntry } from '../src/core/fleet/mason-inbox.js';
import { replyTextHash } from '../src/core/fleet/mason-outbox.js';
import { writeEmailDropConfig } from '../src/core/comms/email-drop-config.js';
import { loadConfig } from '../src/core/config.js';
import { cmdChannels } from '../src/cli/channels.js';
// Load the real Slack dependency graph during collection, outside each help case's timeout.
import '../src/cli/channels-slack.js';

const roots: string[] = [];
let home: string | undefined;

function useHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'channels-'));
  roots.push(root);
  process.env['HOME'] = root;
  home = root;
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env['TELEGRAM_BOT_TOKEN'];
  delete process.env['PHANTOM_OPERATOR_SECRET'];
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('channels status', () => {
  it('reports all seven kinds with real zeros on an empty home', async () => {
    const root = useHome();
    const status = await buildChannelsStatus({ homeDir: root, runsDir: join(root, '.ashlr-runs') });
    expect(status.v).toBe(1);
    expect(status.inbox).toBe('missing');
    expect(status.channels.map((c) => c.kind)).toEqual(['email', 'telegram', 'imessage', 'mobile', 'desktop', 'page', 'cli']);
    for (const row of status.channels) {
      expect(row.received).toBe(0);
      if (row.kind === 'email') expect(row.pendingOutbound).toBe('unknown'); // no outbox path to measure
      else expect(row.pendingOutbound).toBe(0);
    }
    const telegram = status.channels.find((c) => c.kind === 'telegram')!;
    expect(telegram.configured).toBe(false);
    expect(telegram.credential).toBe('missing');
    expect(telegram.paired).toBe(false);
    expect(telegram.ready).toBe(false);
    expect(telegram.next).toContain('phm channels add telegram');
    const imessage = status.channels.find((c) => c.kind === 'imessage')!;
    expect(imessage.configured).toBe(false);
    expect(imessage.credential).toBe('none-needed');
    expect(imessage.paired).toBe(false);
    expect(imessage.ready).toBe(false);
    expect(imessage.next).toContain('phm imessage doctor');
    const cli = status.channels.find((c) => c.kind === 'cli')!;
    expect(cli.configured).toBe(true);
    expect(cli.credential).toBe('none-needed');
    expect(cli.ready).toBe(true);
  });

  it('attributes inbox entries to channels and never fabricates counts', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    await appendInboxEntry('hold the lane', { runsDir, source: 'telegram' });
    await appendInboxEntry('status?', { runsDir, source: 'Phantom desktop' });
    await appendInboxEntry('note', { runsDir, source: 'cli' });
    await appendInboxEntry('imessage note', { runsDir, source: 'imessage' });
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.inbox).toBe('healthy');
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.received).toBe(1);
    expect(by['desktop']!.received).toBe(1);
    expect(by['cli']!.received).toBe(1);
    expect(by['imessage']!.received).toBe(1);
    expect(by['email']!.received).toBe(0);
    expect(by['telegram']!.lastSeenAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('reports unknown when the inbox is degraded', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    // A directory where the inbox file should be forces a non-ENOENT failure.
    mkdirSync(join(runsDir, 'leader', 'MASON-INBOX.md'));
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.inbox).toBe('degraded');
    const telegram = status.channels.find((c) => c.kind === 'telegram')!;
    expect(telegram.received).toBe('unknown');
    expect(telegram.lastSeenAt).toBe('unknown');
  });

  it('marks received counts as floors when the bounded inbox tail is truncated', async () => {
    const root = useHome();
    const inbox = {
      sourceState: 'healthy' as const,
      entries: [
        { at: '2026-11-17 12:00', source: 'telegram', priority: null, text: 'one' },
        { at: '2026-11-17 11:00', source: 'telegram', priority: null, text: 'two' },
        { at: '2026-11-17 10:30', source: 'cli', priority: null, text: 'three' },
      ],
      tailTruncated: true as const,
    };
    const status = await buildChannelsStatus({ homeDir: root, runsDir: join(root, '.ashlr-runs'), inbox });
    expect(status.inbox).toBe('healthy');
    expect(status.inboxTailTruncated).toBe(true);
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    // The observed counts stay — they are proven floors, never fabricated totals.
    expect(by['telegram']!.received).toBe(2);
    expect(by['cli']!.received).toBe(1);
    expect(by['email']!.received).toBe(0);
    // The newest entry is always inside the tail window, so lastSeenAt stays exact.
    expect(by['telegram']!.lastSeenAt).toBe('2026-11-17 12:00');
  });

  it('leaves inboxTailTruncated absent when the whole inbox file fit the tail', async () => {
    const root = useHome();
    const status = await buildChannelsStatus({
      homeDir: root, runsDir: join(root, '.ashlr-runs'),
      inbox: { sourceState: 'missing', entries: [] },
    });
    expect(status.inbox).toBe('missing');
    expect(status.inboxTailTruncated).toBeUndefined();
  });

  it('reads credential custody without exposing the value', async () => {
    const root = useHome();
    process.env['TELEGRAM_BOT_TOKEN'] = 'test-token-value-not-real';
    const status = await buildChannelsStatus({ homeDir: root, runsDir: join(root, '.ashlr-runs') });
    const telegram = status.channels.find((c) => c.kind === 'telegram')!;
    expect(telegram.credential).toBe('environment');
    expect(JSON.stringify(status)).not.toContain('test-token-value-not-real');
  });

  it('measures pairing state and pending outbound when the stores are well-formed', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const queue = join(runsDir, 'queue');
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, 'telegram-pair.json'), JSON.stringify({ v: 1, userId: 777 }));
    writeFileSync(join(queue, 'email-paired.json'), JSON.stringify({ v: 1, addresses: ['a@b.c', 7, 'd@e.f'] }));
    const leader = join(root, '.ashlr', 'vision', 'leader');
    mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'thread-index.json'), JSON.stringify({
      v: 1,
      delivery: { m1: { telegram: 'pending' }, m2: { telegram: 'sent' }, m3: {} },
    }));
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.paired).toBe(true);
    expect(by['telegram']!.pendingOutbound).toBe(1);
    expect(by['email']!.paired).toBe(true);
  });

  it('reports unknown — never a guessed unpaired — when a pairing store cannot be read', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const queue = join(runsDir, 'queue');
    mkdirSync(queue, { recursive: true });
    writeFileSync(join(queue, 'telegram-pair.json'), '{broken');
    writeFileSync(join(queue, 'email-paired.json'), JSON.stringify({ v: 1, addresses: 'not-a-list' }));
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.paired).toBe('unknown');
    expect(by['email']!.paired).toBe('unknown');
  });

  it('reports unknown when a pairing path is not a readable file', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const queue = join(runsDir, 'queue');
    // A directory where the record file should be is a non-ENOENT read failure.
    mkdirSync(join(queue, 'telegram-pair.json'), { recursive: true });
    mkdirSync(join(queue, 'email-paired.json'), { recursive: true });
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.paired).toBe('unknown');
    expect(by['email']!.paired).toBe('unknown');
  });

  it('reports unknown pending outbound when the thread index or email outbox cannot be measured', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const leader = join(root, '.ashlr', 'vision', 'leader');
    mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'thread-index.json'), JSON.stringify({ v: 1, delivery: 'corrupt' }));
    const outbox = join(root, 'mail-out');
    await addChannel('email', { runsDir, inboxDir: join(root, 'mail-in'), outboxDir: outbox, from: ['a@b.c'] });
    writeFileSync(outbox, 'not a directory');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.pendingOutbound).toBe('unknown');
    expect(by['email']!.pendingOutbound).toBe('unknown');
  });

  it('reads the iMessage row from comms config, chat.db and the teammate-task ledger', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, imessageHandle: '+15551234567' },
    }));
    const chatDir = join(root, 'Library', 'Messages');
    mkdirSync(chatDir, { recursive: true });
    writeFileSync(join(chatDir, 'chat.db'), 'x');
    const task = (jobId: string, n: number, state: string, extra: Record<string, unknown> = {}) => ({
      jobId, peer: 'dot', kind: 'research', scope: 's', repo: 'o/r', prRefs: [],
      format: 'f', deadline: '2099-01-01T00:00:00.000Z',
      token: n.toString(16).padStart(32, '0'), createdAt: 1763000000000 + n,
      state, metrics: [], settled: false, ...extra,
    });
    const ledger = join(runsDir, 'imessage');
    mkdirSync(ledger, { recursive: true });
    writeFileSync(join(ledger, 'teammate-tasks.json'), JSON.stringify({
      v: 1,
      tasks: [
        task('JOB-A', 1, 'queued'),
        task('JOB-B', 2, 'sending', { attemptedAt: 1763000001000 }),
        task('JOB-C', 3, 'pending', { attemptedAt: 1763000001000,
          receipt: { rowid: 50, sent: true, delivered: false, error: 0 } }),
        task('JOB-D', 4, 'replied', { attemptedAt: 1763000001000,
          receipt: { rowid: 51, sent: true, delivered: true, error: 0 },
          result: { rowid: 52, status: 'DONE', summary: 's', at: 1763000002000 }, settled: true }),
      ],
      attempts: { dot: [], instinct: [] },
    }));
    // The responder's own receipt store owes one outbound reply per open
    // row; sent/suppressed rows are settled bookkeeping, never outbound
    // queue — the same open set the unified inbox's teammate-responder
    // source itemizes.
    const reply = (rowid: number, state: string, extra: Record<string, unknown> = {}) => ({
      rowid, senderId: 'imessage:0123456789abcdef', state,
      at: 1763000000000 + rowid, claimUntil: 1763000000000 + rowid + 120000,
      ...extra,
    });
    writeFileSync(join(ledger, 'teammate-replies.json'), JSON.stringify({
      v: 1,
      replies: [
        reply(1, 'claimed'),
        reply(2, 'drafted'),
        reply(3, 'sending', { attemptedAt: 1763000003000 }),
        reply(4, 'sent'),
        reply(5, 'suppressed'),
      ],
      jobs: [{ hash: 'a'.repeat(64), id: 'RQ-DOT-phantom-1', repo: 'phantom', lane: 'devin', at: 1763000000000, state: 'prepared' }],
    }));
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const imessage = status.channels.find((c) => c.kind === 'imessage')!;
    expect(imessage.configured).toBe(true);
    expect(imessage.credential).toBe('none-needed');
    expect(imessage.paired).toBe(true);
    expect(imessage.ready).toBe(true);
    expect(imessage.next).toBeUndefined();
    // queued + sending tasks and claimed/drafted/sending replies are still
    // outbound; pending/replied tasks and sent/suppressed replies settled,
    // and a prepared work receipt is a queue append, not an outbound
    // message, so it never counts.
    expect(imessage.pendingOutbound).toBe(5);
    // A corrupt ledger is unknown, never a guessed zero.
    writeFileSync(join(ledger, 'teammate-tasks.json'), '{broken');
    const degraded = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(degraded.channels.find((c) => c.kind === 'imessage')!.pendingOutbound).toBe('unknown');
    // A corrupt responder store is unknown the same way — the tasks count
    // alone would pass a floor off as the whole.
    writeFileSync(join(ledger, 'teammate-tasks.json'), JSON.stringify({
      v: 1,
      tasks: [task('JOB-A', 1, 'queued')],
      attempts: { dot: [], instinct: [] },
    }));
    writeFileSync(join(ledger, 'teammate-replies.json'), '{broken');
    const degradedReplies = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(degradedReplies.channels.find((c) => c.kind === 'imessage')!.pendingOutbound).toBe('unknown');
  });

  it('counts leader replies owed an iMessage send in pendingOutbound', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true });
    const hash = replyTextHash;
    const fresh = new Date().toISOString();
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const rows = [
      { at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' },
      // Last row 'failed' — the next live pass retries it: queued outbound.
      { at: '2026-11-07T10:00:00.000Z', hash: hash('the deploy is green'), status: 'pending' },
      { at: '2026-11-07T10:05:00.000Z', hash: hash('the deploy is green'), status: 'failed' },
      // Resolved 'sent' claim — never outbound queue.
      { at: '2026-11-07T10:00:00.000Z', hash: hash('already sent'), status: 'pending' },
      { at: '2026-11-07T10:01:00.000Z', hash: hash('already sent'), status: 'sent' },
      // Stale 'pending' — orphaned: claimed forever, no pass retries it.
      { at: stale, hash: hash('standup moved to 9'), status: 'pending' },
      // Fresh 'pending' — a send mid-flight, not queued.
      { at: fresh, hash: hash('mid-send reply'), status: 'pending' },
      // 'baseline' rows are resolved bookkeeping.
      { at: '2026-11-07T10:00:00.000Z', hash: hash('baselined reply'), status: 'baseline' },
    ];
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'),
      '## 2026-11-07T09:30:00Z\nalready sent\n\n## 2026-11-07T11:00:00Z\nfresh reply never attempted\n\n## 2026-11-07T09:00:00Z\nstandup moved to 9\n');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const imessage = status.channels.find((c) => c.kind === 'imessage')!;
    // One failed retry plus one never-claimed outbox reply; sent, baseline,
    // orphaned and in-flight pending rows never count as outbound queue.
    expect(imessage.pendingOutbound).toBe(2);
  });

  it('reports unknown iMessage pendingOutbound when the leader-replies ledger cannot be proven', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true });
    // A torn row degrades the fold — owed counts become floors the bare
    // pendingOutbound cannot express, so the leg reports unknown.
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'),
      JSON.stringify({ at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' }) + '\n' +
      'this line is not json\n');
    let status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'imessage')!.pendingOutbound).toBe('unknown');
    // An unreadable ledger is unknown the same way.
    rmSync(join(imessageDir, 'leader-sent.jsonl'));
    mkdirSync(join(imessageDir, 'leader-sent.jsonl'), { recursive: true });
    status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'imessage')!.pendingOutbound).toBe('unknown');
  });

  it('reports unknown iMessage pendingOutbound when unclaimed coverage is partial', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true });
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'),
      JSON.stringify({ at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' }) + '\n');
    // `leader` as a file makes both outbox journal reads fail ENOTDIR — the
    // outbox coverage degrades, so the unclaimed set is only a proven floor.
    writeFileSync(join(runsDir, 'leader'), 'not a directory');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'imessage')!.pendingOutbound).toBe('unknown');
  });

  it('counts owner-thread reply destinations owed delivery in pendingOutbound', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const leader = join(runsDir, 'leader');
    mkdirSync(leader, { recursive: true });
    const message = (seq: number, channel: string, direction: string, extra: Record<string, unknown> = {}) => ({
      seq, id: `m${seq}`, idempotencyKey: `idem-key-${seq}`,
      channel, senderId: 'owner', direction, at: '2026-11-20T10:00:00.000Z', text: 't', ...extra,
    });
    writeFileSync(join(leader, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner',
      messages: [
        message(1, 'telegram', 'inbound'),
        message(2, 'telegram', 'outbound', { replyTo: 'idem-key-1', fanout: ['desktop', 'telegram', 'email', 'imessage', 'slack'] }),
        message(3, 'email', 'outbound', { replyTo: 'idem-key-1', fanout: ['email', 'imessage'] }),
      ],
      deliveries: { 'idem-key-2:desktop': 'sent' },
    }));
    writeFileSync(join(leader, 'delivery-receipts.jsonl'), [
      JSON.stringify({ messageId: 'm2', channel: 'email', state: 'delivered', at: '2026-11-20T10:01:30.000Z' }),
      JSON.stringify({ messageId: 'm2', channel: 'telegram', state: 'failed', at: '2026-11-20T10:01:31.000Z' }),
      JSON.stringify({ messageId: 'm3', channel: 'email', state: 'pending', at: '2026-11-20T10:02:30.000Z' }),
    ].join('\n') + '\n');
    // An empty configured outbox keeps the email row's own leg at a proven 0.
    const outbox = join(root, 'mail-out');
    mkdirSync(outbox, { recursive: true });
    await writeEmailDropConfig(runsDir, { v: 1, inboxDir: join(root, 'mail-in'), outboxDir: outbox, from: ['a@b.c'] });
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    // Owed: m2 telegram (failed), m3 email (pending), m2+m3 imessage (no
    // evidence), m2 slack (no row here). Proven: m2 desktop, m2 email.
    expect(by['telegram']!.pendingOutbound).toBe(1);
    expect(by['email']!.pendingOutbound).toBe(1);
    expect(by['imessage']!.pendingOutbound).toBe(2);
    expect(by['desktop']!.pendingOutbound).toBe(0);
    for (const kind of ['mobile', 'page', 'cli']) expect(by[kind]!.pendingOutbound).toBe(0);
  });

  it('reports unknown pendingOutbound on owner-channel rows when the owner-thread read cannot be proven', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const leader = join(runsDir, 'leader');
    mkdirSync(leader, { recursive: true });
    const outbox = join(root, 'mail-out');
    mkdirSync(outbox, { recursive: true });
    await writeEmailDropConfig(runsDir, { v: 1, inboxDir: join(root, 'mail-in'), outboxDir: outbox, from: ['a@b.c'] });
    writeFileSync(join(leader, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner',
      messages: [{
        seq: 1, id: 'm1', idempotencyKey: 'idem-key-1', channel: 'telegram',
        senderId: 'fleet', direction: 'outbound', at: '2026-11-20T10:00:00.000Z',
        text: 't', replyTo: 'idem-key-0', fanout: ['telegram'],
      }],
      deliveries: {},
    }));
    // A receipts tail past the bounded window can hide the 'delivered' proof.
    const filler = JSON.stringify({ messageId: 'mx', channel: 'telegram', state: 'delivered', at: '2026-11-20T10:00:00.000Z' });
    writeFileSync(join(leader, 'delivery-receipts.jsonl'), Array.from({ length: 501 }, () => filler).join('\n') + '\n');
    const check = async (): Promise<void> => {
      const status = await buildChannelsStatus({ homeDir: root, runsDir });
      const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
      for (const kind of ['telegram', 'email', 'imessage', 'desktop']) expect(by[kind]!.pendingOutbound).toBe('unknown');
      for (const kind of ['mobile', 'page', 'cli']) expect(by[kind]!.pendingOutbound).toBe(0);
    };
    await check();
    // An unreadable thread reports unknown the same way.
    writeFileSync(join(leader, 'owner-thread.json'), '{broken');
    await check();
  });

  it('marks iMessage not-ready with the honest next step when chat.db is absent', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, imessageHandle: '+15551234567' },
    }));
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const imessage = status.channels.find((c) => c.kind === 'imessage')!;
    expect(imessage.configured).toBe(true);
    expect(imessage.ready).toBe(false);
    expect(imessage.next).toBeTruthy();
  });

  it('counts pending comms requests under telegram while telegram is the live comms transport', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr', 'comms'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, channel: 'telegram', telegram: { chatId: '424242' } },
    }));
    process.env['TELEGRAM_BOT_TOKEN'] = 'test-token-not-real';
    const req = (status: string, type = 'question') => JSON.stringify({
      id: 'r', kind: 'test', type, text: 't', options: [], status,
      createdAt: new Date().toISOString(),
    });
    // Only 'pending' rows are queued outbound: sent awaits a reply (inbound
    // work), answered and expired are settled — the same split
    // readCommsQueue's pending count applies.
    writeFileSync(join(root, '.ashlr', 'comms', 'requests.jsonl'), [
      req('pending'), req('pending', 'report'), req('sent'), req('answered'), req('expired'),
    ].join('\n') + '\n');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.pendingOutbound).toBe(2);
    // The queue belongs to one channel only — the iMessage row never
    // double-counts it.
    expect(by['imessage']!.pendingOutbound).toBe(0);
  });

  it('counts pending comms requests under iMessage when the iMessage leg carries them', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr', 'comms'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, imessageHandle: '+15551234567' },
    }));
    const req = (status: string) => JSON.stringify({
      id: 'r', kind: 'test', type: 'question', text: 't', options: [], status,
      createdAt: new Date().toISOString(),
    });
    writeFileSync(join(root, '.ashlr', 'comms', 'requests.jsonl'),
      [req('pending'), req('pending'), req('sent')].join('\n') + '\n');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['imessage']!.pendingOutbound).toBe(2);
    expect(by['telegram']!.pendingOutbound).toBe(0);
  });

  it('keeps pending comms requests on the configured telegram channel while it cannot send', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr', 'comms'), { recursive: true });
    // channel=telegram + enabled but no token/chatId: telegramEnabled is
    // false, so the cycle's poll-only early return leaves the queue owned
    // by telegram — stalled, never rerouted to the iMessage leg.
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, channel: 'telegram', telegram: { chatId: '424242' } },
    }));
    const req = JSON.stringify({
      id: 'r', kind: 'test', type: 'approval', text: 't', options: [], status: 'pending',
      createdAt: new Date().toISOString(),
    });
    writeFileSync(join(root, '.ashlr', 'comms', 'requests.jsonl'), req + '\n');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['telegram']!.pendingOutbound).toBe(1);
    expect(by['imessage']!.pendingOutbound).toBe(0);
  });

  it('reports unknown pendingOutbound on the owning channel when the requests store cannot be read', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr', 'comms'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, imessageHandle: '+15551234567' },
    }));
    // A directory where requests.jsonl should be is a non-ENOENT read failure.
    mkdirSync(join(root, '.ashlr', 'comms', 'requests.jsonl'), { recursive: true });
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
    expect(by['imessage']!.pendingOutbound).toBe('unknown');
    // The queue's unknown poisons only its owning channel — telegram's own
    // legs still measure.
    expect(by['telegram']!.pendingOutbound).toBe(0);
  });

  it('reports unknown pendingOutbound when the requests read is only a proven floor', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    mkdirSync(join(root, '.ashlr'), { recursive: true });
    writeFileSync(join(root, '.ashlr', 'config.json'), JSON.stringify({
      v: 1, comms: { enabled: true, imessageHandle: '+15551234567' },
    }));
    for (const coverage of [{ windowed: true as const }, { skipped: 2 }]) {
      const status = await buildChannelsStatus({
        homeDir: root, runsDir,
        requests: { status: 'available', pending: 4, sent: 1, outstanding: null, ...coverage },
      });
      const by = Object.fromEntries(status.channels.map((c) => [c.kind, c]));
      expect(by['imessage']!.pendingOutbound).toBe('unknown');
      expect(by['telegram']!.pendingOutbound).toBe(0);
    }
  });
});

describe('channels add', () => {
  it('writes telegram config only — never the token', async () => {
    const root = useHome();
    const result = await addChannel('telegram', { chatId: '424242' });
    expect(result.ok).toBe(true);
    expect(result.changed).toEqual(['comms.enabled', 'comms.channel', 'comms.telegram.chatId']);
    expect(result.credential).toBe('missing');
    const cfg = loadConfig();
    expect(cfg.comms?.enabled).toBe(true);
    expect(cfg.comms?.channel).toBe('telegram');
    expect(cfg.comms?.telegram?.chatId).toBe('424242');
    expect(cfg.comms?.telegram?.botToken).toBeUndefined();
    const raw = readFileSync(join(root, '.ashlr', 'config.json'), 'utf8');
    expect(raw).not.toContain('botToken');
    expect(raw).not.toContain('TELEGRAM_BOT_TOKEN');
  });

  it('reports environment custody when the token already lives in the env', async () => {
    useHome();
    process.env['TELEGRAM_BOT_TOKEN'] = 'another-fake-token';
    const result = await addChannel('telegram', { chatId: '7' });
    expect(result.ok).toBe(true);
    expect(result.credential).toBe('environment');
    expect(result.next).not.toContain('another-fake-token');
  });

  it('refuses a bad chat id without writing', async () => {
    const root = useHome();
    for (const chatId of ['', '-3', '0', 'abc', '12.5']) {
      const result = await addChannel('telegram', { chatId });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('chat id');
    }
    expect(existsSync(join(root, '.ashlr', 'config.json'))).toBe(false);
  });

  it('writes the email drop config and nothing else', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const inbox = join(root, 'mail-in');
    const result = await addChannel('email', {
      runsDir,
      inboxDir: inbox,
      from: ['Mason@Ashlr.AI', 'mason@ashlr.ai', 'second@example.com'],
    });
    expect(result.ok).toBe(true);
    expect(result.path).toBe(join(runsDir, 'queue', 'email-drop.json'));
    const config = JSON.parse(readFileSync(result.path!, 'utf8'));
    expect(config.v).toBe(1);
    expect(config.inboxDir).toBe(inbox);
    expect(config.from).toEqual(['mason@ashlr.ai', 'second@example.com']);
    expect(result.credential).toBe('missing');
    // The channel is now configured; pairing secret still uncustodied.
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const email = status.channels.find((c) => c.kind === 'email')!;
    expect(email.configured).toBe(true);
    expect(email.ready).toBe(true);
    expect(email.paired).toBe(false);
  });

  it('refuses email without a verified sender or with a relative inbox dir', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    expect((await addChannel('email', { runsDir, inboxDir: join(root, 'in'), from: [] })).ok).toBe(false);
    expect((await addChannel('email', { runsDir, inboxDir: 'relative/in', from: ['a@b.c'] })).ok).toBe(false);
    expect((await addChannel('email', { runsDir, inboxDir: join(root, 'in'), from: ['not-an-email'] })).ok).toBe(false);
    expect(existsSync(join(runsDir, 'queue', 'email-drop.json'))).toBe(false);
  });

  it('counts reply .eml files in the configured outbox as pending outbound', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    const inbox = join(root, 'mail-in');
    const outbox = join(root, 'mail-out');
    await addChannel('email', { runsDir, inboxDir: inbox, outboxDir: outbox, from: ['a@b.c'] });
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, 'one.reply.eml'), 'x');
    writeFileSync(join(outbox, 'two.eml'), 'x');
    writeFileSync(join(outbox, 'note.txt'), 'x');
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'email')!.pendingOutbound).toBe(2);
  });

  it('counts the outbox sibling of inboxDir when the config leaves outboxDir unset', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    // `phm channels add email <inboxDir>` writes no outboxDir by default;
    // every other consumer resolves the `outbox` sibling of inboxDir, so
    // pendingOutbound must measure that directory instead of reporting
    // 'unknown' on a queue `phm fleet email-outbox` reads fine.
    const inbox = join(root, 'mail-in');
    await addChannel('email', { runsDir, inboxDir: inbox, from: ['a@b.c'] });
    const outbox = join(root, 'outbox');
    mkdirSync(outbox, { recursive: true });
    writeFileSync(join(outbox, 'ack.reply.eml'), 'x');
    writeFileSync(join(outbox, 'result-1.result.eml'), 'x');
    writeFileSync(join(outbox, 'note.txt'), 'x');
    let status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'email')!.pendingOutbound).toBe(2);
    // A verified-absent sibling outbox is a real zero, never 'unknown'.
    rmSync(outbox, { recursive: true, force: true });
    status = await buildChannelsStatus({ homeDir: root, runsDir });
    expect(status.channels.find((c) => c.kind === 'email')!.pendingOutbound).toBe(0);
  });

  it('reports a paused email-drop config as configured but not ready', async () => {
    const root = useHome();
    const runsDir = join(root, '.ashlr-runs');
    // enabled:false pauses the whole drop pass — the same flag `phm comms
    // cycle` and `phm comms email-cycle` honor — so the channel is set up but
    // carries nothing; reporting ready would claim a connected channel.
    await writeEmailDropConfig(runsDir, { v: 1, enabled: false, inboxDir: join(root, 'mail-in'), from: ['a@b.c'] });
    const status = await buildChannelsStatus({ homeDir: root, runsDir });
    const email = status.channels.find((c) => c.kind === 'email')!;
    expect(email.configured).toBe(true);
    expect(email.paused).toBe(true);
    expect(email.ready).toBe(false);
    expect(email.next).toContain('enabled');
    expect(email.next).toContain('paused');
  });

  it('leaves built-in channels as a no-op with guidance', async () => {
    const root = useHome();
    const cli = await addChannel('cli');
    expect(cli.ok).toBe(true);
    expect(cli.changed).toEqual([]);
    expect(cli.next).toContain('phm comms inbox post');
    const mobile = await addChannel('mobile', { homeDir: root });
    expect(mobile.ok).toBe(true);
    expect(mobile.next).toContain('verse-remote.json');
  });

  it('refuses iMessage honestly — setup needs macOS permissions a config write cannot grant', async () => {
    const root = useHome();
    const result = await addChannel('imessage');
    expect(result.ok).toBe(false);
    expect(result.changed).toEqual([]);
    expect(result.reason).toContain('phm imessage doctor');
    expect(result.next).toBeUndefined();
    expect(existsSync(join(root, '.ashlr', 'config.json'))).toBe(false);
  });
});

describe('channelKindForSource', () => {
  it('maps inbox source labels to kinds', () => {
    expect(channelKindForSource('telegram')).toBe('telegram');
    expect(channelKindForSource('Phantom desktop')).toBe('desktop');
    expect(channelKindForSource('Phantom mobile')).toBe('mobile');
    expect(channelKindForSource('mail')).toBe('email');
    expect(channelKindForSource('cli')).toBe('cli');
    expect(channelKindForSource('page')).toBe('page');
    expect(channelKindForSource('imessage')).toBe('imessage');
    expect(channelKindForSource('fleet-say')).toBe('other');
  });

  it('maps the stored `<slug> (<id>)` channel-entry form back to its kind', () => {
    // appendInboxEntry persists channel entries as `src:<slug> id:<id>` and
    // reads them back as `<slug> (<id>)` — the id suffix must not break kind
    // attribution (it silently dropped every iMessage entry before).
    expect(channelKindForSource('imessage (imessage-a1b2c3d4e5f60718)')).toBe('imessage');
    expect(channelKindForSource('telegram (tel-a1b2c3d4e5f60718)')).toBe('telegram');
    expect(channelKindForSource('desktop (desk-a1b2c3d4e5f60718)')).toBe('desktop');
    expect(channelKindForSource('phone (phone-a1b2c3d4e5f60718)')).toBe('mobile');
    expect(channelKindForSource('cli (cli-a1b2c3d4e5f60718)')).toBe('cli');
  });

  it('maps compound iMessage source labels the way its siblings already map', () => {
    // Every other kind has a substring fallback for compound labels
    // ("Phantom desktop task" -> desktop, "Phantom mobile task" -> mobile);
    // iMessage had none, so a source like these slugged to
    // `phantom-imessage`/`imessage-teammate-task` and counted as 'other',
    // dropping real inbound traffic from received/lastSeenAt/messages24h.
    expect(channelKindForSource('Phantom iMessage')).toBe('imessage');
    expect(channelKindForSource('iMessage teammate task')).toBe('imessage');
    expect(channelKindForSource('phantom-imessage (phantom-imessage-a1b2c3d4e5f60718)')).toBe('imessage');
    // The substring names no other channel, so non-iMessage sources still
    // fall through to 'other'.
    expect(channelKindForSource('Phantom workbench')).toBe('other');
    expect(channelKindForSource('Agent via MCP unverified')).toBe('other');
  });
});

describe('phm channels CLI', () => {
  it('status --json prints parseable rows; add writes and status reflects it', async () => {
    const root = useHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await cmdChannels(['status', '--json'])).toBe(0);
    const status = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(status.channels).toHaveLength(7);

    expect(await cmdChannels(['add', 'telegram', '555777'])).toBe(0);
    const cfg = loadConfig();
    expect(cfg.comms?.telegram?.chatId).toBe('555777');

    expect(await cmdChannels(['status', '--json'])).toBe(0);
    const after = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    const telegram = after.channels.find((c: { kind: string }) => c.kind === 'telegram');
    expect(telegram.configured).toBe(true);
    expect(telegram.credential).toBe('missing');
    expect(telegram.ready).toBe(false);

    expect(await cmdChannels(['add', 'email', join(root, 'mail-in'), '--from', 'a@b.c'])).toBe(0);
    expect(await cmdChannels(['status'])).toBe(0);
    const table = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(table).toContain('email');
    expect(table).not.toContain('another-fake-token');
    expect(err).not.toHaveBeenCalled();
  });

  it.each(['map', 'probe', 'run'].flatMap((verb) =>
    ['--help', '-h'].flatMap((flag) =>
      [[verb, flag], ['slack', verb, flag]].map((args) => ({ args, command: args.join(' ') })),
    ),
  ))('honors Slack help: phm channels $command', async ({ args }) => {
    useHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdChannels(args)).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.every(([line]) => String(line).includes('usage:'))).toBe(true);
    expect(err).not.toHaveBeenCalled();
  });

  it('routes the map alias to the same offline handler', async () => {
    useHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Both aliases observe the same clock; their full offline plans must match.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-06T00:00:00.000Z'));
    try {
      expect(await cmdChannels(['map', '--json'])).toBe(0);
      const direct = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      expect(direct.at).toBe('2026-11-06T00:00:00.000Z');
      expect(await cmdChannels(['slack', 'map', '--json'])).toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(direct);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects bad usage with exit 2 and keeps secrets out of every output path', async () => {
    useHome();
    process.env['TELEGRAM_BOT_TOKEN'] = 'sensitive-token-xyz';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const argv of [
      ['add'],
      ['add', 'carrier-pigeon'],
      ['add', 'telegram'],
      ['add', 'telegram', '0'],
      ['status', '--bogus'],
      ['nope'],
    ]) {
      expect(await cmdChannels(argv)).toBe(2);
    }
    const out = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).not.toContain('sensitive-token-xyz');
  });
});
