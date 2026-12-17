import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetMasonThread } from '../src/cli/fleet-mason-thread.js';
import { cmdMason } from '../src/cli/mason-thread.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { MASON_THREAD_SCHEMA } from '../src/core/comms/mason-thread.js';
import type { MasonThreadOptions } from '../src/core/comms/mason-thread.js';
import { acceptOwnerInbound, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import type { OrderTraceV1 } from '../src/core/fleet/order-trace.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });

const NOW = Date.parse('2026-11-19T12:00:00Z');
const noTrace = async (): Promise<OrderTraceV1> => ({ v: 1, generatedAt: '', sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy' }, orders: [] });

/** A temp runs dir plus crafted owner options — the same fixture mason-thread.test.ts drives the read with. */
function fixture() {
  const runsDir = mkdtempSync(join(tmpdir(), 'fleet-mason-thread-')); roots.push(runsDir);
  const owner: OwnerThreadOptions = {
    runsDir, busRoot: join(runsDir, 'bus'), now: () => NOW,
    settings: { owners: { imessage: 'mason', desktop: 'mason' }, secretHandles: {}, imessageBridge: 'loopback', confirmed: true, team: [{ channel: 'bus', id: 'mason' }] },
    mailbox: { async accept() { return { status: 'accepted' }; } },
    transports: { desktop: { async pull() { return []; }, async deliver() { return { status: 'sent', reason: 'ok' }; } } },
  };
  const overrides: Partial<MasonThreadOptions> = { runsDir, busRoot: join(runsDir, 'bus'), owner, now: NOW, trace: noTrace };
  const inbound = (channel: 'imessage' | 'desktop', key: string, text: string, at: number) =>
    acceptOwnerInbound({ channel, senderId: 'mason', text, idempotencyKey: key, at }, owner);
  return { runsDir, owner, overrides, inbound };
}

function deps(overrides: Partial<MasonThreadOptions>, now: number | null = NOW) {
  const lines: string[] = []; const errors: string[] = [];
  return { overrides, ...(now === null ? {} : { now }), lines, errors,
    output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

it('resolves through the fleet dispatcher and answers --help', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['mason-thread', '--help'])).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet mason-thread');
  expect(typeof cmdFleetMasonThread).toBe('function');
});

it('prints the merged thread as JSON with dedupe, reply states and job links', async () => {
  const f = fixture();
  await f.inbound('imessage', 'key-slice-1', 'Ship the docs fix', NOW - 300_000);
  await f.inbound('desktop', 'key-slice-2', 'ship the  docs fix', NOW - 290_000);
  await f.inbound('imessage', 'key-slice-3', 'Check the inbox please', NOW - 200_000);
  const dir = join(f.runsDir, 'leader'); mkdirSync(dir, { recursive: true });
  const iso = new Date(NOW - 250_000).toISOString();
  const line = `${iso} [src:telegram id:inboxjob] [also:slack] order for job RQ-ONE\n`;
  writeFileSync(join(dir, 'MASON-INBOX.md'), line);
  const { parseInbox } = await import('../src/core/fleet/mason-inbox.js');
  const [entry] = parseInbox(line);
  const d = deps({ ...f.overrides, trace: async (): Promise<OrderTraceV1> => ({ ...(await noTrace()), orders: [
    { at: entry!.at, source: entry!.source, key: 'k', jobs: [{ id: 'RQ-ONE', lane: null, state: 'launched', url: null }] },
  ] }) });
  expect(await cmdFleetMasonThread(['--json', '--since', '2026-11-18T00:00:00.000Z'], d)).toBe(0);
  const thread = JSON.parse(d.lines.pop()!) as { schema: string; items: Array<{ dir: string; channel: string; also_on: string[]; text: string; state: string | null; job_ids: string[] }>; gaps: string[] };
  expect(thread.schema).toBe(MASON_THREAD_SCHEMA);
  // The two-channel request merged into one item; the inbox order sits between the two owner sightings by time.
  expect(thread.items).toHaveLength(3);
  expect(thread.items[0]).toMatchObject({ dir: 'in', channel: 'imessage', also_on: ['desktop'], state: 'RECEIVED', job_ids: [] });
  expect(thread.items[0]!.text).toContain('docs fix');
  expect(thread.items[1]).toMatchObject({ channel: 'telegram', also_on: ['slack'], state: 'RUNNING', job_ids: ['RQ-ONE'] });
  expect(thread.items[2]).toMatchObject({ channel: 'imessage', state: 'RECEIVED' });
});

it('slices the merged thread by channel, direction, contains, job and window', async () => {
  const f = fixture();
  await f.inbound('imessage', 'key-dir-1', 'please answer this', NOW - 300_000);
  await sendOwnerReply({ text: 'Answering now.', idempotencyKey: 'reply-dir' }, f.owner);
  const dir = join(f.runsDir, 'leader'); mkdirSync(dir, { recursive: true });
  const isoA = new Date(NOW - 250_000).toISOString();
  const isoB = new Date(NOW - 150_000).toISOString();
  writeFileSync(join(dir, 'MASON-INBOX.md'),
    `${isoA} [src:telegram id:jobaaa] [also:slack] order for job A\n` +
    `${isoB} [src:telegram id:jobbbb] order for job B\n`);
  const { parseInbox } = await import('../src/core/fleet/mason-inbox.js');
  const [entryA] = parseInbox(`${isoA} [src:telegram id:jobaaa] [also:slack] order for job A\n`);
  const [entryB] = parseInbox(`${isoB} [src:telegram id:jobbbb] order for job B\n`);
  const trace = async (): Promise<OrderTraceV1> => ({ ...(await noTrace()), orders: [
    { at: entryA!.at, source: entryA!.source, key: 'k', jobs: [{ id: 'RQ-AAA', lane: null, state: 'launched', url: null }] },
    { at: entryB!.at, source: entryB!.source, key: 'k', jobs: [{ id: 'RQ-BBB', lane: null, state: 'queued', url: null }] },
  ] });
  const d = deps({ ...f.overrides, trace });
  const texts = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetMasonThread([...args, '--json'], d), args.join(' ')).toBe(0);
    return (JSON.parse(d.lines.pop()!) as { items: Array<{ text: string; channel: string; dir: string; job_ids: string[] }> }).items.map(i => i.text);
  };
  expect(await texts(['--channel', 'slack'])).toEqual(['order for job A']);
  expect(await texts(['--direction', 'outbound'])).toEqual(['Answering now.']);
  expect(await texts(['--contains', 'JOB B'])).toEqual(['order for job B']);
  expect(await texts(['--job', 'RQ-AAA'])).toEqual(['order for job A']);
  expect(await texts(['--job', 'RQ-MISSING'])).toEqual([]);
  // [since, before): the 11:55:00 inbound and the 11:55:50 order stay, the 11:57:30 order B and the 12:00 reply drop.
  expect(await texts(['--before', '2026-11-19T11:56:00.000Z'])).toEqual(['please answer this', 'order for job A']);
});

it('frames the merged thread as bounded untrusted data under --frame', async () => {
  const f = fixture();
  await f.inbound('imessage', 'key-frame-1', 'Ship the docs fix', NOW - 300_000);
  const d = deps(f.overrides);
  expect(await cmdFleetMasonThread(['--frame', 'claude'], d)).toBe(0);
  const framed = d.lines[0] ?? '';
  expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
  expect(framed).toContain('docs fix');
  d.lines.length = 0;
  expect(await cmdFleetMasonThread(['--frame', 'codex', '--json'], d)).toBe(0);
  const view = JSON.parse(d.lines[0]!) as { schema: string; framed?: string };
  expect(view.schema).toBe(MASON_THREAD_SCHEMA);
  expect(view.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(view.framed).toContain('docs fix');
});

it('prints Nothing yet. and names gaps instead of inventing a complete thread', async () => {
  const f = fixture();
  const d = deps(f.overrides);
  expect(await cmdFleetMasonThread([], d)).toBe(0);
  expect(d.lines[0]).toBe('Nothing yet.');
  // A corrupt owner-thread record degrades into a named gap, never a crash or a fabricated thread.
  const dir = join(f.runsDir, 'leader'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner-thread.json'), 'not json');
  d.lines.length = 0;
  expect(await cmdFleetMasonThread(['--json'], d)).toBe(0);
  const thread = JSON.parse(d.lines.pop()!) as { items: unknown[]; gaps: string[] };
  expect(thread.gaps.join(' ')).toContain('Owner thread could not be read');
});

it('renders byte-identical output to `phm mason thread` over the same fixture', async () => {
  const f = fixture();
  await f.inbound('imessage', 'key-parity-1', 'Ship the docs fix', NOW - 300_000);
  await f.inbound('desktop', 'key-parity-2', 'ship the  docs fix', NOW - 290_000);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  // Every case pins an absolute --since so both spellings parse the same
  // cutoff under their own real clocks; the projection clock stays NOW via
  // the shared overrides, and no deps.now is injected so parseSince sees the
  // same Date.now() cmdMason does.
  const SINCE = '2026-11-18T00:00:00.000Z';
  for (const args of [
    ['--since', SINCE],
    ['--since', SINCE, '--json'],
    ['--since', SINCE, '--channel', 'desktop'],
    ['--since', SINCE, '--direction', 'inbound'],
    ['--since', SINCE, '--contains', 'docs'],
    ['--since', SINCE, '--job', 'RQ-NONE'],
    ['--since', SINCE, '--frame', 'claude'],
    ['--since', SINCE, '--before', '2026-11-19T11:59:30.000Z'],
  ]) {
    const commsLines: string[] = [];
    log.mockClear();
    const commsCode = await cmdMason(['thread', ...args], f.overrides);
    commsLines.push(...log.mock.calls.map(call => String(call[0])));
    const d = deps(f.overrides, null);
    const fleetCode = await cmdFleetMasonThread(args, d);
    expect(fleetCode, args.join(' ')).toBe(commsCode);
    expect(d.lines, args.join(' ')).toEqual(commsLines);
  }
  expect(err).not.toHaveBeenCalled();
});

it('rejects unknown, duplicate, stray and malformed arguments [fleet-mason-thread]', async () => {
  const f = fixture();
  const d = deps(f.overrides);
  for (const args of [
    ['extra'], ['--bogus'], ['--json', '--json'], ['--channel=imessage'],
    ['--since'], ['--since', 'bogus'], ['--before', 'bogus'],
    ['--channel', 'SMS'], ['--channel', 'has space'], ['--channel'],
    ['--direction', 'sideways'], ['--direction'],
    ['--contains', ''], ['--contains', '--json'], ['--contains', 'x'.repeat(600)],
    ['--job', 'has space'], ['--job', '--json'], ['--job'],
    ['--frame'], ['--frame', 'emacs'], ['--frame', '--json'],
    ['--since', '1d', '--since', '2h'],
  ]) {
    expect(await cmdFleetMasonThread(args, d), args.join(' ')).toBe(2);
  }
  expect(d.lines).toEqual([]);
});
