import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetOwnerThread } from '../src/cli/fleet-owner-thread.js';
import { cmdCommsOwner } from '../src/cli/comms-owner-thread.js';
import { OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import { emptyOwnerSettings } from '../src/core/comms/owner-channel.js';
import type { OwnerThreadMessage, OwnerThreadOptions } from '../src/core/comms/owner-thread.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const inbound = (seq: number, key: string, text: string, channel: OwnerThreadMessage['channel'] = 'telegram', at = '2026-11-18T10:00:00.000Z'): OwnerThreadMessage => ({
  seq, id: `m${seq}`, idempotencyKey: key, channel, senderId: 'owner',
  direction: 'inbound', at, text,
});
const outbound = (seq: number, key: string, text: string, replyTo?: string, channel: OwnerThreadMessage['channel'] = 'telegram', at = '2026-11-18T10:05:00.000Z'): OwnerThreadMessage => ({
  seq, id: `m${seq}`, idempotencyKey: key, channel, senderId: 'leader',
  direction: 'outbound', at, text,
  ...(replyTo === undefined ? {} : { replyTo }),
});

/** A temp runs dir; `corrupt` writes an unreadable owner-thread record, `pendingMirror` adds owed bus-mirror keys. */
function fixture(messages?: OwnerThreadMessage[], over: { corrupt?: boolean; pendingMirror?: string[] } = {}): { options: OwnerThreadOptions; runsDir: string } {
  const runsDir = mkdtempSync(join(tmpdir(), 'fleet-owner-thread-')); roots.push(runsDir);
  const leader = join(runsDir, 'leader'); mkdirSync(leader, { recursive: true });
  if (over.corrupt) writeFileSync(join(leader, 'owner-thread.json'), '{not json', { mode: 0o600 });
  else if (messages !== undefined) {
    writeFileSync(join(leader, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner', deliveries: {}, messages,
      ...(over.pendingMirror === undefined ? {} : { pendingMirror: over.pendingMirror }),
    }), { mode: 0o600 });
  }
  return {
    runsDir,
    options: { runsDir, settings: emptyOwnerSettings(), now: () => 1_700_000_000_000, halted: false, paused: false },
  };
}

function deps(options: OwnerThreadOptions) {
  const lines: string[] = []; const errors: string[] = [];
  return { options, lines, errors,
    output: (s: string) => lines.push(s), error: (s: string) => errors.push(s) };
}

const SAMPLE = [
  inbound(1, 'key-in-0001', 'first question', 'telegram', '2026-11-18T10:00:00.000Z'),
  outbound(2, 'key-out-001', 'first answer', 'key-in-0001', 'telegram', '2026-11-18T10:05:00.000Z'),
  inbound(3, 'key-in-0002', 'second question', 'email', '2026-11-18T10:10:00.000Z'),
  inbound(4, 'key-in-0003', 'third ping', 'desktop', '2026-11-18T10:15:00.000Z'),
];

it('resolves through the fleet dispatcher and answers --help [fleet-owner-thread]', async () => {
  const log = console.log; const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleet(['owner-thread', '--help'])).toBe(0);
  } finally { console.log = log; }
  expect(lines.join('\n')).toContain('Usage: ashlr fleet owner-thread');
  const { cmdFleetOwnerThread: direct } = await import('../src/cli/fleet-owner-thread.js');
  expect(typeof direct).toBe('function');
});

it('prints the live thread as JSON and text with marks and the honest footer', async () => {
  const { options } = fixture(SAMPLE);
  const d = deps(options);
  expect(await cmdFleetOwnerThread(['--json'], d)).toBe(0);
  const view = JSON.parse(d.lines.pop()!) as { schema: string; matched: number; omitted: number; awaitingReply: string[]; messages: Array<{ id: string }> };
  expect(view.schema).toBe('comms.owner-thread.v1');
  expect(view.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  // m1's inbound is cited by m2's replyTo; m3 and m4 still wait.
  expect(view.awaitingReply).toEqual(['m3', 'm4']);
  expect(view.matched).toBe(4);
  expect(view.omitted).toBe(0);
  expect(await cmdFleetOwnerThread([], d)).toBe(0);
  const page = d.lines[0] ?? '';
  // m1's inbound is cited by m2's replyTo, so it carries no awaiting mark; m3 still waits.
  expect(page.split('\n').find(l => l.startsWith('1 '))).toBe('1 2026-11-18T10:00:00.000Z telegram inbound first question');
  expect(page).toContain('3 2026-11-18T10:10:00.000Z email inbound second question [awaiting reply]');
  expect(page).toContain('matched=4 omitted=0');
});

it('slices the live window with the shared thread view flags', async () => {
  const { options } = fixture(SAMPLE, { pendingMirror: ['key-in-0003'] });
  const d = deps(options);
  const seqs = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetOwnerThread([...args, '--json'], d)).toBe(0);
    return (JSON.parse(d.lines.pop()!) as { messages: Array<{ seq: number }> }).messages.map(m => m.seq);
  };
  const marks = async (args: string[]) => {
    d.lines.length = 0;
    expect(await cmdFleetOwnerThread([...args, '--json'], d)).toBe(0);
    const view = JSON.parse(d.lines.pop()!) as { awaitingReply: string[] | null; mirrorPending: string[] | null; matched: number; omitted: number };
    return { awaiting: view.awaitingReply, mirror: view.mirrorPending, matched: view.matched, omitted: view.omitted };
  };
  expect(await seqs(['--channel', 'email'])).toEqual([3]);
  expect(await seqs(['--direction', 'outbound'])).toEqual([2]);
  expect(await seqs(['--since', '2026-11-18T10:06:00Z'])).toEqual([3, 4]);
  expect(await seqs(['--before-at', '2026-11-18T10:06:00Z'])).toEqual([1, 2]);
  expect(await seqs(['--contains', 'question'])).toEqual([1, 3]);
  // --reply-to keeps the exchange: the citing outbound plus the inbound whose key it names.
  expect(await seqs(['--reply-to', 'key-in-0001'])).toEqual([1, 2]);
  expect(await seqs(['--reply-to', 'key-in-0002'])).toEqual([3]);
  expect(await seqs(['--reply-to', 'no-such-key-9'])).toEqual([]);
  // --limit caps the newest page while matched stays the filtered total.
  expect(await marks(['--limit', '2'])).toEqual({ awaiting: ['m3', 'm4'], mirror: ['m4'], matched: 4, omitted: 2 });
  expect(await marks(['--awaiting'])).toEqual({ awaiting: ['m3', 'm4'], mirror: ['m4'], matched: 2, omitted: 0 });
  expect(await marks(['--mirror-pending'])).toEqual({ awaiting: ['m4'], mirror: ['m4'], matched: 1, omitted: 0 });
  // --undelivered keeps only outbound replies a fanout cannot confirm — m2 declares no fanout, so the slice is honestly empty.
  expect(await seqs(['--undelivered'])).toEqual([]);
  const beforeErrors = d.errors.length;
  for (const args of [
    ['--channel', 'sms'], ['--direction', 'sideways'], ['--since', 'bogus'], ['--before-at', 'bogus'],
    ['--contains', ''], ['--contains', '--json'], ['--reply-to', 'bad key'], ['--reply-to'],
    ['--limit', '0'], ['--limit', '201'], ['--limit', 'x'], ['--limit'],
  ]) {
    expect(await cmdFleetOwnerThread(args, d)).toBe(2);
  }
  // Shared-filter rejections print the validator's message plus usage (2 lines);
  // grammar rejections print usage alone (1 line): 7×2 + 5×1.
  expect(d.errors.length - beforeErrors).toBe(19);
  expect(d.errors[beforeErrors]).toContain('--channel takes one of');
});

it('rejects unknown, duplicate and watch-misuse arguments', async () => {
  const { options } = fixture(SAMPLE);
  const d = deps(options);
  for (const args of [
    ['extra'], ['--bogus'], ['--json', '--json'], ['--awaiting', '--awaiting'],
    ['--channel=telegram'], ['--contains=-x'], ['--new-only'], ['--interval-ms', '1000'], ['--max-samples', '2'],
    ['--watch', '--interval-ms', '999'], ['--watch', '--interval-ms', '60001'],
    ['--watch', '--max-samples', '0'], ['--watch', '--max-samples', '10001'], ['--frame'], ['--frame', 'emacs'], ['--frame', '--json'],
    ['--limit', '--json'],
  ]) {
    expect(await cmdFleetOwnerThread(args, d), args.join(' ')).toBe(2);
  }
  expect(d.errors.length).toBe(17);
});

it('frames the live page as bounded untrusted data under --frame', async () => {
  const { options } = fixture(SAMPLE);
  const d = deps(options);
  expect(await cmdFleetOwnerThread(['--frame', 'claude'], d)).toBe(0);
  const framed = d.lines[0] ?? '';
  expect(framed.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
  const framedRows = framed.split('\n');
  expect(framedRows).toContain('1 2026-11-18T10:00:00.000Z telegram inbound first question');
  expect(framedRows).toContain('3 2026-11-18T10:10:00.000Z email inbound second question [awaiting reply]');
  expect(framed).toContain('matched=4 omitted=0');
  d.lines.length = 0;
  expect(await cmdFleetOwnerThread(['--frame', 'codex', '--json'], d)).toBe(0);
  const view = JSON.parse(d.lines[0]!) as { schema: string; framed?: string };
  expect(view.schema).toBe('comms.owner-thread.v1');
  expect(view.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
  expect(view.framed).toContain('second question');
});

it('answers unavailable — never an invented empty thread — when the store cannot be read', async () => {
  const { options } = fixture(undefined, { corrupt: true });
  const d = deps(options);
  expect(await cmdFleetOwnerThread(['--json'], d)).toBe(1);
  const view = JSON.parse(d.lines.pop()!) as { unavailable?: boolean; awaitingReply: string[] | null; matched: number | null; omitted: number | null };
  expect(view.unavailable).toBe(true);
  expect(view.awaitingReply).toBeNull();
  expect(view.matched).toBeNull();
  expect(view.omitted).toBeNull();
  expect(await cmdFleetOwnerThread([], d)).toBe(1);
  expect(d.lines[0]).toBe('(owner thread unavailable)');
});

it('renders byte-identical output to `phm comms thread` over the same fixture', async () => {
  const { options } = fixture(SAMPLE);
  for (const args of [[], ['--json'], ['--channel', 'telegram'], ['--awaiting'], ['--limit', '2'], ['--contains', 'question'], ['--frame', 'claude'], ['--reply-to', 'key-in-0001']]) {
    const commsLines: string[] = [];
    const write = console.log;
    console.log = (s?: unknown) => commsLines.push(String(s));
    let commsCode = -1;
    try { commsCode = await cmdCommsOwner(['thread', ...args], options); }
    finally { console.log = write; }
    const d = deps(options);
    const fleetCode = await cmdFleetOwnerThread(args, d);
    expect(fleetCode, args.join(' ')).toBe(commsCode);
    expect(d.lines, args.join(' ')).toEqual(commsLines);
  }
});

it('streams the same view as JSONL under --watch and diffs --new-only by message id', async () => {
  const { options, runsDir } = fixture(SAMPLE);
  const write = console.log;
  const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  const waits: number[] = [];
  const signals = { on: () => {}, off: () => {} };
  try {
    expect(await cmdFleetOwnerThread(['--watch', '--max-samples', '2', '--interval-ms', '1000'], { options, signals, wait: async ms => { waits.push(ms); } })).toBe(0);
  } finally { console.log = write; }
  expect(lines).toHaveLength(2);
  expect(waits).toEqual([1000]);
  for (const line of lines) {
    const sample = JSON.parse(line) as { schema: string; matched: number; messages: Array<{ id: string }> };
    expect(sample.schema).toBe('comms.owner-thread.v1');
    expect(sample.matched).toBe(4);
    expect(sample.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  }
  // --new-only: the initial selection emits once, then only newly-appeared ids.
  lines.length = 0;
  console.log = (s?: unknown) => lines.push(String(s));
  let posts = 0;
  try {
    expect(await cmdFleetOwnerThread(['--watch', '--new-only', '--max-samples', '2'], {
      options, signals,
      wait: async () => {
        posts += 1;
        if (posts === 1) {
          const file = join(runsDir, 'leader', 'owner-thread.json');
          const state = JSON.parse(readFileSync(file, 'utf8')) as { messages: OwnerThreadMessage[] };
          state.messages.push(inbound(5, 'key-in-0004', 'fourth ping', 'slack', '2026-11-18T10:20:00.000Z'));
          writeFileSync(file, JSON.stringify({ v: 1, threadId: 'owner', deliveries: {}, messages: state.messages }), { mode: 0o600 });
        }
      },
    })).toBe(0);
  } finally { console.log = write; }
  expect(lines).toHaveLength(2);
  const first = JSON.parse(lines[0]!) as { messages: Array<{ id: string }>; observation: { bounded: boolean } };
  const second = JSON.parse(lines[1]!) as { messages: Array<{ id: string }>; matched: number; omitted: number; observation: { bounded: boolean; selectionReduced: boolean; recovered: boolean } };
  expect(first.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
  expect(second.messages.map(m => m.id)).toEqual(['m5']);
  expect(second.matched).toBe(5);
  expect(second.omitted).toBe(4);
  expect(second.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
});

it('decorates every watch snapshot with the same framed block the single read prints', async () => {
  const { options } = fixture(SAMPLE);
  const write = console.log;
  const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleetOwnerThread(['--watch', '--max-samples', '2', '--frame', 'devin'], { options, signals: { on: () => {}, off: () => {} }, wait: async () => {} })).toBe(0);
  } finally { console.log = write; }
  expect(lines).toHaveLength(2);
  const framedSamples = lines.map(line => (JSON.parse(line) as { matched: number; framed?: string }));
  for (const sample of framedSamples) {
    expect(sample.matched).toBe(4);
    expect(sample.framed?.startsWith(OWNER_THREAD_FRAME_BEGIN)).toBe(true);
    expect(sample.framed?.endsWith(OWNER_THREAD_FRAME_END)).toBe(true);
    expect(sample.framed).toContain('first question');
    expect(sample.framed).toContain('matched=4 omitted=0');
  }
  // Byte-identical to the block the single --frame read prints.
  lines.length = 0;
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleetOwnerThread(['--frame', 'devin'], { options })).toBe(0);
  } finally { console.log = write; }
  expect(framedSamples[0]!.framed).toBe(lines[0]);
});

it('emits unavailable snapshots and exits 1 when a watched thread cannot be read', async () => {
  const { options } = fixture(undefined, { corrupt: true });
  const write = console.log;
  const lines: string[] = [];
  console.log = (s?: unknown) => lines.push(String(s));
  try {
    expect(await cmdFleetOwnerThread(['--watch', '--max-samples', '2'], { options, signals: { on: () => {}, off: () => {} }, wait: async () => {} })).toBe(1);
  } finally { console.log = write; }
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    const sample = JSON.parse(line) as { unavailable?: boolean; matched: number | null; awaitingReply: string[] | null };
    expect(sample.unavailable).toBe(true);
    expect(sample.matched).toBeNull();
    expect(sample.awaitingReply).toBeNull();
  }
});

