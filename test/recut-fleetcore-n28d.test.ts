import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cmdFleetBusReply } from '../src/cli/fleet-bus-reply.js';
import { appendBusInbox, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';

it('refuses a conflicting reply file and lets the caller retry with the correct request ID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recut-fleet-reply-'));
  try {
    const options = { root, now: () => 1000 };
    const file = join(root, 'reply.json');
    const inbox = join(root, 'bus-inbox', 'messages.json');
    for (const id of ['request-a', 'request-b']) {
      expect(appendBusInbox({ id, from: 'requester', to: 'responder', priority: 'P1', ttl: 10000, body: {} }, options).status)
        .toBe('posted');
    }
    const before = readFileSync(inbox, 'utf8');
    const args = ['--request-id', 'request-a', '--reply-id', 'reply-a', '--body-file', file, '--json'];
    const output: string[] = [];
    const reply = () => cmdFleetBusReply(args, options, { output: text => output.push(text) });

    writeFileSync(file, JSON.stringify({ in_reply_to: 'request-b' }), { mode: 0o600 });
    expect(await reply()).toBe(2);
    expect(JSON.parse(output[0]!)).toMatchObject({ outcome: 'invalid-input', correlation: 'untrusted-routing-only' });
    expect(readFileSync(inbox, 'utf8')).toBe(before);

    writeFileSync(file, JSON.stringify({ in_reply_to: 'request-a' }));
    expect(await reply()).toBe(0);
    expect(JSON.parse(output[1]!)).toMatchObject({ outcome: 'posted' });
    expect(listBusInboxAfter(0, 10, options)).toMatchObject({ status: 'ok', messages: expect.arrayContaining([
      { cursor: expect.any(Number), receivedAt: 1000, envelope: expect.objectContaining({
        id: 'reply-a', from: 'responder', to: 'requester', body: { in_reply_to: 'request-a', inReplyTo: 'request-a' },
      }) },
    ]) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
