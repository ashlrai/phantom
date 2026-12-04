import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  acceptOwnerInbound,
  postOwnerNotice,
  readOwnerAwaitingReplies,
  readOwnerCommsStatus,
  readOwnerThread,
  sendOwnerReply,
  type OwnerThreadOptions,
} from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

/**
 * Small live window so real rotation moves messages into archives: with
 * `capacity.messages: 4` every fifth accept archives the oldest three, so
 * eight accepts leave seqs 1-6 archived and 7-8 live.
 */
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'owner-archive-awaiting-'));
  roots.push(runsDir);
  const sent: string[] = [];
  const options: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), capacity: { messages: 4, bytes: 1_048_576 },
    settings: { owners: { desktop: 'local-owner' }, secretHandles: {}, imessageBridge: 'off', confirmed: true,
      team: [{ channel: 'bus', id: 'local-owner' }] },
    mailbox: { async accept() { return { status: 'accepted' }; } },
    transports: { desktop: { async pull() { return []; }, async deliver(input) { sent.push(input.idempotencyKey); return { status: 'sent' as const, reason: 'ok' }; } } },
  };
  const inbound = (n: number) => ({ channel: 'desktop' as const, senderId: 'local-owner', text: `fake message ${n}`, idempotencyKey: `message-${n}`, at: 1_700_000_000_000 + n });
  return { options, inbound, sent, dir: join(runsDir, 'leader') };
}

async function acceptRange(f: ReturnType<typeof fixture>, from: number, to: number): Promise<void> {
  for (let n = from; n <= to; n++) expect((await acceptOwnerInbound(f.inbound(n), f.options)).status).toBe('accepted');
}

it('keeps an unanswered archived inbound on the awaiting mark until a reply cites it', async () => {
  const f = fixture();
  await acceptRange(f, 1, 8);
  // Sanity: rotation really moved the oldest messages out of the live window.
  expect(readOwnerThread(f.options).messages.map(message => message.seq)).toEqual([7, 8]);
  expect(readOwnerThread(f.options).awaitingReply).toEqual(['m7', 'm8']);

  const read = readOwnerAwaitingReplies({ runsDir: f.options.runsDir });
  expect(read.status).toBe('ok');
  if (read.status !== 'ok') return;
  expect(read.archivesCoverage).toEqual({ archives: 2, skipped: 0 });
  // Archived seqs sit below the live base, so the items come back in thread
  // order — the six archived inbound first, then the two live ones.
  expect(read.items.map(item => item.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
  expect(read.items[0]).toMatchObject({ idempotencyKey: 'message-1', channel: 'desktop', text: 'fake message 1' });
  expect(readOwnerCommsStatus(f.options).awaitingReply).toBe(8);
  expect(readOwnerCommsStatus(f.options).archivesCoverage).toEqual({ archives: 2, skipped: 0 });

  // The deep link resolves through the archives: replying to a rotated-out
  // inbound records a live reply whose citation clears the archived mark.
  const reply = await sendOwnerReply({ text: 'late answer', replyTo: 'message-1', idempotencyKey: 'reply-late-01' }, f.options);
  expect(reply.status).toBe('sent');
  const stored = readOwnerThread(f.options).messages.find(message => message.idempotencyKey === 'reply-late-01');
  expect(stored?.replyTo).toBe('message-1');

  const after = readOwnerAwaitingReplies({ runsDir: f.options.runsDir });
  expect(after.status === 'ok' && after.items.map(item => item.idempotencyKey)).toEqual(
    ['message-2', 'message-3', 'message-4', 'message-5', 'message-6', 'message-7', 'message-8']);
  expect(readOwnerCommsStatus(f.options).awaitingReply).toBe(7);
});

it('lets an archived reply citation clear an archived inbound', async () => {
  const f = fixture();
  await acceptRange(f, 1, 2);
  // Answer message-1 while it is still live; the reply itself rotates out
  // with the inbound once enough later messages arrive.
  expect((await sendOwnerReply({ text: 'early answer', replyTo: 'message-1', idempotencyKey: 'reply-early-01' }, f.options)).status).toBe('sent');
  await acceptRange(f, 3, 12);
  const archived = readOwnerThread(f.options).messages;
  expect(archived.every(message => message.seq > 6)).toBe(true);

  const read = readOwnerAwaitingReplies({ runsDir: f.options.runsDir });
  expect(read.status).toBe('ok');
  if (read.status !== 'ok') return;
  // message-1 stays answered: its citing reply rotated into the archives too.
  expect(read.items.map(item => item.idempotencyKey)).not.toContain('message-1');
  expect(read.items.map(item => item.idempotencyKey)).toEqual(
    ['message-2', 'message-3', 'message-4', 'message-5', 'message-6', 'message-7', 'message-8', 'message-9', 'message-10', 'message-11', 'message-12']);
  expect(readOwnerCommsStatus(f.options).awaitingReply).toBe(11);
});

it('replies to the newest archived inbound when the live window holds none', async () => {
  const f = fixture();
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, 'owner-thread-archive-1-3.json'), JSON.stringify({
    v: 1, threadId: 'owner',
    messages: [1, 2, 3].map(seq => ({
      seq, id: `m${seq}`, idempotencyKey: `message-${seq}`, channel: 'desktop', senderId: 'local-owner',
      direction: 'inbound', at: '2023-11-14T22:13:20.000Z', text: `fake message ${seq}`,
    })),
  }), { mode: 0o600 });
  // Live window holds only an outbound notice — no live inbound to answer.
  writeFileSync(join(f.dir, 'owner-thread.json'), JSON.stringify({
    v: 1, threadId: 'owner', base: 3,
    messages: [{ seq: 4, id: 'm4', idempotencyKey: 'notice-key-0001', channel: 'desktop', senderId: 'leader', direction: 'outbound', at: '2023-11-14T22:14:00.000Z', text: 'leader line', fanout: ['desktop'] }],
    deliveries: {},
  }), { mode: 0o600 });

  const reply = await sendOwnerReply({ text: 'answering the archive', idempotencyKey: 'reply-fallback-01' }, f.options);
  expect(reply.status).toBe('sent');
  const stored = readOwnerThread(f.options).messages.find(message => message.idempotencyKey === 'reply-fallback-01');
  // The newest archived inbound (seq 3) is the fallback target.
  expect(stored?.replyTo).toBe('message-3');
});

it('reports a maybe-absent reply target as unavailable, never a proven refusal, when archives are partial', async () => {
  const f = fixture();
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, 'owner-thread.json'), JSON.stringify({
    v: 1, threadId: 'owner',
    messages: [{ seq: 1, id: 'm1', idempotencyKey: 'message-1', channel: 'desktop', senderId: 'local-owner', direction: 'inbound', at: '2023-11-14T22:13:20.000Z', text: 'fake message 1' }],
    deliveries: {},
  }), { mode: 0o600 });
  // A damaged archive the scan cannot use: the missing key may sit inside it.
  writeFileSync(join(f.dir, 'owner-thread-archive-2-4.json'), '{not json', { mode: 0o600 });

  const reply = await sendOwnerReply({ text: 'answer', replyTo: 'missing-key-01', idempotencyKey: 'reply-miss-01' }, f.options);
  expect(reply.status).toBe('unavailable');
  expect(reply.reason).toContain('archives are incomplete');
  expect(f.sent).toEqual([]);
});

it('still refuses a proven-absent reply target when every archive reads', async () => {
  const f = fixture();
  await acceptRange(f, 1, 8);
  const reply = await sendOwnerReply({ text: 'answer', replyTo: 'missing-key-01', idempotencyKey: 'reply-miss-02' }, f.options);
  expect(reply.status).toBe('refused');
  expect(reply.reason).toBe('No owner message to answer.');
});

it('marks partial archive coverage as a floor on items, count and status coverage', async () => {
  const f = fixture();
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(join(f.dir, 'owner-thread-archive-1-2.json'), JSON.stringify({
    v: 1, threadId: 'owner',
    messages: [1, 2].map(seq => ({
      seq, id: `m${seq}`, idempotencyKey: `message-${seq}`, channel: 'desktop', senderId: 'local-owner',
      direction: 'inbound', at: '2023-11-14T22:13:20.000Z', text: `fake message ${seq}`,
    })),
  }), { mode: 0o600 });
  // A second archive the scan cannot read may hold more unanswered inbound.
  writeFileSync(join(f.dir, 'owner-thread-archive-3-4.json'), '{not json', { mode: 0o600 });
  writeFileSync(join(f.dir, 'owner-thread.json'), JSON.stringify({
    v: 1, threadId: 'owner', base: 4,
    messages: [{ seq: 5, id: 'm5', idempotencyKey: 'message-5', channel: 'desktop', senderId: 'local-owner', direction: 'inbound', at: '2023-11-14T22:15:00.000Z', text: 'fake message 5' }],
    deliveries: {},
  }), { mode: 0o600 });

  const read = readOwnerAwaitingReplies({ runsDir: f.options.runsDir });
  expect(read.status).toBe('ok');
  if (read.status !== 'ok') return;
  expect(read.archivesCoverage).toEqual({ archives: 2, skipped: 1 });
  // The two proven archived inbound plus the one live inbound still list —
  // a floor over readable archives, never a fabricated total.
  expect(read.items.map(item => item.id)).toEqual(['m1', 'm2', 'm5']);
  const status = readOwnerCommsStatus(f.options);
  expect(status.awaitingReply).toBe(3);
  expect(status.archivesCoverage).toEqual({ archives: 2, skipped: 1 });
});

it('keeps a proactive notice from clearing an archived awaiting mark', async () => {
  const f = fixture();
  await acceptRange(f, 1, 8);
  await postOwnerNotice({ text: 'leader line', idempotencyKey: 'notice-key-0002' }, f.options);
  const read = readOwnerAwaitingReplies({ runsDir: f.options.runsDir });
  expect(read.status === 'ok' && read.items).toHaveLength(8);
});
