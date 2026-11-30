import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, lstatSync, writeFileSync, symlinkSync, chmodSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendBusInbox, listBusInboxAfter, scanBusInboxPage, BUS_INBOX_MAX_BYTES } from '../src/core/fleet/bus-inbox.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
const roots: string[] = [];
const setup = () => { const root = mkdtempSync(join(tmpdir(), 'bus-test-')); roots.push(root); return { root, now: () => 100 }; };
const message = (id = 'fake-1') => ({ id, from: 'fake-a', to: 'fake-b', priority: 'P2', ttl: 100, body: { fake: 'hello' } });
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
it('exchanges across independent instances and restart pagination without gaps', () => {
  const a = setup(), b = { ...a };
  for (let i = 0; i < 4; i++) expect(appendBusInbox(message(`fake-${i}`), a).status).toBe('posted');
  const first = listBusInboxAfter(0, 2, b);
  expect(first.status).toBe('ok');
  if (first.status !== 'ok') throw Error('page');
  expect(first.messages.map(row => row.cursor)).toEqual([1, 2]);
  const second = listBusInboxAfter(first.nextCursor, 2, { ...a });
  expect(second).toMatchObject({ nextCursor: 4, messages: [{ cursor: 3 }, { cursor: 4 }] });
  expect(appendBusInbox(message('fake-0'), b)).toMatchObject({ status: 'duplicate', cursor: 1 });
  expect(appendBusInbox({ ...message('fake-0'), body: 'fake conflict' }, a).status).toBe('conflict');
  expect(listBusInboxAfter(0, 100, { ...a, now: () => 200 })).toMatchObject({ messages: [], nextCursor: 4 });
  expect(listBusInboxAfter(0, 100, { ...a, now: () => 300 })).toMatchObject({ messages: [], nextCursor: 4 });
}, 60_000);
it('bounds storage and refuses corrupt, oversized, unsafe files and invalid input', () => {
  const a = setup();
  expect(listBusInboxAfter(0, 50, a)).toMatchObject({ messages: [] });
  expect(existsSync(join(a.root, 'bus-inbox'))).toBe(false);
  expect(appendBusInbox({}, a).status).toBe('invalid');
  expect(appendBusInbox({ ...message(), body: 'x'.repeat(65536) }, a).status).toBe('invalid');
  expect(appendBusInbox(message(), a).status).toBe('posted');
  const file = join(a.root, 'bus-inbox', 'messages.json');
  if (process.platform !== 'win32') {
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(a.root, 'bus-inbox')).mode & 0o777).toBe(0o700);
  }
  writeFileSync(file, '[{"fake":"secret body"');
  expect(listBusInboxAfter(0, 50, a)).toEqual({ status: 'unavailable' });
  expect(appendBusInbox(message('other'), a).status).toBe('unavailable');
  writeFileSync(file, 'x'.repeat(BUS_INBOX_MAX_BYTES + 1));
  expect(listBusInboxAfter(0, 50, a).status).toBe('unavailable');
  rmSync(file); symlinkSync(join(a.root, 'fake-target'), file);
  expect(appendBusInbox(message(), a).status).toBe('unavailable');
}, 60_000);
it('reports lock contention and full store without losing accepted messages', () => {
  const a = setup(); appendBusInbox(message(), a);
  const lock = acquireLocalStoreLock(join(a.root, 'bus-inbox', 'writer.lock'), 0, { anchorPath: a.root, exactPrivateStorage: true });
  expect(lock).not.toBeNull();
  try { expect(appendBusInbox(message('blocked'), a).status).toBe('retryable'); }
  finally { releaseLocalStoreLock(lock); }
  let accepted = 1;
  for (let i = 0; i < 30; i++) {
    const result = appendBusInbox({ ...message(`large-${i}`), body: 'f'.repeat(60000) }, a);
    if (result.status === 'full') break;
    expect(result.status).toBe('posted'); accepted++;
  }
  expect(accepted).toBeLessThan(30);
  expect(listBusInboxAfter(0, 100, a)).toMatchObject({ nextCursor: accepted });
}, 60_000);

it('reserves byte headroom for priority replies without evicting live receipts', () => {
  const a = setup();
  const ordinary = (id: string) => ({ ...message(id), body: 'f'.repeat(60000) });
  let count = 0;
  while (appendBusInbox(ordinary(`bulk-${count}`), a).status === 'posted') count++;
  expect(count).toBeGreaterThan(0);
  expect(appendBusInbox(ordinary('blocked'), a).status).toBe('full');
  const reply = { ...message('direct-reply'), body: 'reply' };
  expect(appendBusInbox(reply, { ...a, reservedHeadroom: true }).status).toBe('posted');
  expect(appendBusInbox(reply, { ...a, reservedHeadroom: true }).status).toBe('duplicate');
  expect(listBusInboxAfter(0, 100, a)).toMatchObject({ nextCursor: count + 1 });
}, 60_000);

it('refuses permissive storage and nonregular store paths', () => {
  const a = setup(); appendBusInbox(message(), a);
  const file = join(a.root, 'bus-inbox', 'messages.json');
  if (process.platform !== 'win32') {
    chmodSync(file, 0o644);
    expect(listBusInboxAfter(0, 50, a).status).toBe('unavailable');
    expect(appendBusInbox(message('other'), a).status).toBe('unavailable');
  }
  rmSync(file); mkdirSync(file);
  expect(listBusInboxAfter(0, 50, a).status).toBe('unavailable');
}, 60_000);
it('fails closed on a leftover exclusive temporary without changing history', () => {
  const a = setup(); expect(appendBusInbox(message(), a).status).toBe('posted');
  writeFileSync(join(a.root, 'bus-inbox', '.pending'), 'fake interrupted write', { mode: 0o600 });
  expect(appendBusInbox(message('next'), a).status).toBe('unavailable');
  expect(listBusInboxAfter(0, 50, a)).toMatchObject({ nextCursor: 1 });
}, 60_000);

it('scanBusInboxPage skips a damaged row, counts it and keeps the page contract', () => {
  const a = setup();
  for (const id of ['one', 'two', 'three']) expect(appendBusInbox(message(id), a).status).toBe('posted');
  const file = join(a.root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
  snapshot.rows[1]!.envelope = {};
  writeFileSync(file, JSON.stringify(snapshot));
  // The strict page read still fails closed on the same store.
  expect(listBusInboxAfter(0, 50, a).status).toBe('unavailable');
  // The tolerant page serves the verified rows and counts the damage.
  const page = scanBusInboxPage(0, 50, a);
  expect(page).toMatchObject({ status: 'ok', nextCursor: 3, skipped: 1 });
  if (page.status !== 'ok') throw new Error('page');
  expect(page.messages.map(row => row.cursor)).toEqual([1, 3]);
  expect(page.messages.map(row => row.envelope.id)).toEqual(['one', 'three']);
  // A resume past the hole lands on the high-water mark, never replaying.
  expect(scanBusInboxPage(page.nextCursor, 50, a)).toMatchObject({ status: 'ok', messages: [], nextCursor: 3, skipped: 1 });
  // Paged reads keep the strict nextCursor rule: the limit-th live cursor.
  expect(scanBusInboxPage(0, 1, a)).toMatchObject({ status: 'ok', nextCursor: 1, skipped: 1 });
  expect(scanBusInboxPage(1, 1, a)).toMatchObject({ status: 'ok', nextCursor: 3, skipped: 1 });
  // Expired retained rows still advance the cursor to the high-water mark.
  expect(scanBusInboxPage(0, 50, { ...a, now: () => 1000 })).toMatchObject({ status: 'ok', messages: [], nextCursor: 3, skipped: 1 });
  // A clean store reports a proven 0; a missing store reads as verified-empty.
  const clean = setup();
  expect(appendBusInbox(message(), clean).status).toBe('posted');
  expect(scanBusInboxPage(0, 50, clean)).toMatchObject({ status: 'ok', skipped: 0 });
  const missing = setup();
  rmSync(join(missing.root, 'bus-inbox'), { recursive: true, force: true });
  expect(scanBusInboxPage(0, 50, missing)).toMatchObject({ status: 'ok', messages: [], nextCursor: 0, skipped: 0 });
  // The same argument rules the strict read applies.
  expect(scanBusInboxPage(-1, 50, a).status).toBe('invalid');
  expect(scanBusInboxPage(0, 0, a).status).toBe('invalid');
  expect(scanBusInboxPage(4, 50, a).status).toBe('invalid');
}, 60_000);
