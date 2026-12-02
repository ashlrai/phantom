import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import { replyHash, sendLeaderReplyToPhone } from '../src/core/comms/owner-live-reply.js';
import type { OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const seam = vi.hoisted(() => ({ pretendSmall: false, bytes: 0 }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fstatSync: (...args: Parameters<typeof fs.fstatSync>) => {
    const stat = fs.fstatSync(...args);
    return seam.pretendSmall ? Object.assign(stat, { size: 0 }) : stat;
  }, readSync: (...args: Parameters<typeof fs.readSync>) => {
    const count = fs.readSync(...args); seam.bytes += count; return count;
  } };
});

const limit = 1024 * 1024;
const roots: string[] = [];
afterEach(() => { seam.pretendSmall = false; seam.bytes = 0; roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'reply-bound-')); roots.push(runsDir);
  const calls = { n: 0 };
  const settings = { ...emptyOwnerSettings(), owners: { imessage: 'fake-owner' }, imessageBridge: 'loopback' as const, confirmed: true, team: [{ channel: 'imessage' as const, id: 'fake-owner' }] };
  const transports = { imessage: { async pull() { return []; }, async deliver() { calls.n++; return { status: 'sent' as const, reason: 'sent' }; } } };
  const options: OwnerThreadOptions = { runsDir, now: () => 1_700_000_000_000, settings, transports };
  const run = (apply: boolean, text = 'First reply') => sendLeaderReplyToPhone(options, { readCurrentPolicy: () => ({ settings: options.settings, halted: false, paused: false }), apply, halted: false, paused: false, replies: [{ at: '2026-11-21', text, source: 'plan-log' }] });
  const dir = join(runsDir, 'leader'); const state = join(dir, 'owner-live-reply.json');
  const put = (body: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(state, body); };
  return { calls, run, put, state, lock: join(dir, 'owner-live-reply.lock') };
}
function padded(size: number, suffix = '') {
  const prefix = '{"lastSentAt":0,"hashes":[],"padding":"';
  const end = suffix + '"}';
  return prefix + 'a'.repeat(size - Buffer.byteLength(prefix + end)) + end;
}

it('accepts valid JSON at the exact byte boundary', async () => {
  const f = fixture(); const body = padded(limit); f.put(body);
  expect(Buffer.byteLength(body)).toBe(limit);
  expect((await f.run(false)).reason).toBe('planned');
  expect((await f.run(true)).reason).toBe('sent');
  expect(f.calls.n).toBe(1);
});

for (const [name, body] of [['valid JSON', padded(limit + 1)], ['UTF-8 bytes', padded(limit + 1, 'é')]] as const) {
  it(`refuses oversized ${name}, preserves it, and recovers after replacement`, async () => {
    const f = fixture(); f.put(body);
    expect(Buffer.byteLength(body)).toBe(limit + 1);
    for (const apply of [false, true]) expect((await f.run(apply)).reason).toBe('not-delivered');
    expect(f.calls.n).toBe(0);
    expect(readFileSync(f.state, 'utf8')).toBe(body);
    expect(existsSync(f.lock)).toBe(false);
    expect(existsSync(`${f.state}.tmp`)).toBe(false);
    f.put('{"lastSentAt":0,"hashes":[]}');
    expect((await f.run(true)).reason).toBe('sent');
    expect(f.calls.n).toBe(1);
  });
}

it('bounds actual reads when the file grows after inspection', async () => {
  const f = fixture(); const body = padded(limit + 100); f.put(body);
  seam.pretendSmall = true;
  expect((await f.run(false)).reason).toBe('not-delivered');
  expect(seam.bytes).toBe(limit + 1);
  expect(f.calls.n).toBe(0);
  expect(readFileSync(f.state, 'utf8')).toBe(body);
  expect(existsSync(f.lock)).toBe(false);
  expect(existsSync(`${f.state}.tmp`)).toBe(false);
});

it('preserves legacy and current ledger deduplication', async () => {
  const f = fixture(); const hash = replyHash('First reply');
  f.put(JSON.stringify({ lastSentAt: 0, hashes: [hash] }));
  expect((await f.run(true)).reason).toBe('already-sent');
  f.put(JSON.stringify({ lastSentAt: 0, hashes: [hash], delivered: { [hash]: ['imessage'] } }));
  expect((await f.run(true)).reason).toBe('already-sent');
  expect((await f.run(true, 'New reply')).reason).toBe('sent');
  expect(f.calls.n).toBe(1);
});
