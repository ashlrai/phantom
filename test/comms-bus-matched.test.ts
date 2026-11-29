import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxOptions, type BusInboxPage } from '../src/core/fleet/bus-inbox.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function setup(now = 5000) {
  const dir = mkdtempSync(join(tmpdir(), 'bus-matched-')); roots.push(dir);
  return { dir, options: { root: join(dir, 'store'), now: () => now } satisfies BusInboxOptions };
}

/** Post one envelope whose receipt carries `at` as its receivedAt. */
function postAt(options: BusInboxOptions, at: number, id: string, extra: Record<string, unknown> = {}) {
  return appendBusInbox({ id, from: 'agent:atlas', to: 'leaders', priority: 'P2', ttl: 3_600_000, body: { text: `body ${id}` }, ...extra },
    { ...options, now: () => at });
}

async function readPage(options: BusInboxOptions, args: string[], deps: Parameters<typeof cmdCommsBus>[2] = {}) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const code = await cmdCommsBus(['read', ...args], options, deps);
  return { code, page: JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown> & { messages: unknown[] } };
}

it('reports the filtered total under --matched without touching the page', async () => {
  const { options } = setup();
  postAt(options, 1000, 'm-old');
  postAt(options, 2000, 'm-mid', { priority: 'P0' });
  postAt(options, 3000, 'm-new');
  // limit counts scanned records: one row shows while matched counts all three.
  const { code, page } = await readPage(options, ['--limit', '1', '--matched']);
  expect(code).toBe(0);
  expect(page).toMatchObject({ status: 'ok', matched: 3, nextCursor: 1, matchedSkipped: 0 });
  expect(page.messages).toHaveLength(1);
  // The count composes with the same filters the page applies.
  const filtered = await readPage(options, ['--matched', '--priority', 'P0']);
  expect(filtered.page).toMatchObject({ status: 'ok', matched: 1, matchedSkipped: 0 });
  expect((filtered.page.messages as { envelope: { id: string } }[]).map(row => row.envelope.id)).toEqual(['m-mid']);
  const none = await readPage(options, ['--matched', '--job', 'RQ-404']);
  expect(none.page).toMatchObject({ status: 'ok', matched: 0, messages: [] });
  // The count starts at the page's own cursor: rows at or below it stay out.
  const rest = await readPage(options, ['--after', '1', '--matched']);
  expect(rest.page).toMatchObject({ status: 'ok', matched: 2 });
  // Without the flag the fields stay absent — the page shape is unchanged.
  const plain = await readPage(options, []);
  expect(plain.page).not.toHaveProperty('matched');
  expect(plain.page).not.toHaveProperty('matchedSkipped');
});

it('reports matched 0 on an empty store and coexists with --frame', async () => {
  const { options } = setup();
  const empty = await readPage(options, ['--matched']);
  expect(empty.code).toBe(0);
  expect(empty.page).toMatchObject({ status: 'ok', matched: 0, messages: [] });
  postAt(options, 1000, 'm-1');
  const framed = await readPage(options, ['--matched', '--frame', 'codex']);
  expect(framed.page).toMatchObject({ status: 'ok', matched: 1 });
  expect(framed.page).toHaveProperty('framed');
});

it('reports matched null when the count scan cannot complete', async () => {
  const { options } = setup();
  postAt(options, 1000, 'm-1');
  postAt(options, 2000, 'm-2');
  let calls = 0;
  const list = (after = 0, limit = 50, opts?: Parameters<typeof listBusInboxAfter>[2]): BusInboxPage => {
    calls += 1;
    // The first call serves the shown page; the matched walk hits a dead store.
    return calls === 1 ? listBusInboxAfter(after, limit, opts) : { status: 'unavailable' };
  };
  const { code, page } = await readPage(options, ['--matched'], { list });
  expect(code).toBe(0);
  // An unprovable count reports both fields null — coverage stays unknown.
  expect(page).toMatchObject({ status: 'ok', matched: null, matchedSkipped: null });
  expect(page.messages).toHaveLength(2);
});

it('reads past a damaged retained row and reports the skipped count', async () => {
  const { options } = setup();
  postAt(options, 1000, 'm-1');
  postAt(options, 2000, 'm-2');
  postAt(options, 3000, 'm-3');
  const file = join(options.root!, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
  snapshot.rows[1]!.envelope = {};
  writeFileSync(file, JSON.stringify(snapshot));
  // The tolerant page serves the verified rows and counts the damage; the
  // strict paged read would have answered unavailable for the whole page.
  const { code, page } = await readPage(options, []);
  expect(code).toBe(0);
  expect(page).toMatchObject({ status: 'ok', skipped: 1, nextCursor: 3 });
  expect((page.messages as { envelope: { id: string } }[]).map(row => row.envelope.id)).toEqual(['m-1', 'm-3']);
  // --matched counts only the verified rows through the same tolerant walk,
  // and matchedSkipped carries the count scan's own damaged-row coverage.
  const counted = await readPage(options, ['--matched']);
  expect(counted.page).toMatchObject({ status: 'ok', matched: 2, skipped: 1, matchedSkipped: 1 });
});

it('rejects --matched on the stream and write verbs and as a valued flag', async () => {
  const { options } = setup();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdCommsBus(['watch', '--matched', '--timeout-ms', '1'], options)).toBe(2);
  expect(await cmdCommsBus(['post', '--matched'], options)).toBe(2);
  expect(await cmdCommsBus(['read', '--matched=true'], options)).toBe(2);
  expect(await cmdCommsBus(['read', '--matched', '--matched'], options)).toBe(2);
});
