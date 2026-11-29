import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { countGroupMatches, groupAddress, groupAddressTopicOf, groupPresence, publishGroupMessage, publishGroupPresence, subscribeGroup, GROUP_PRESENCE_TTL_MS } from '../src/core/fleet/bus-group.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup() { const root = mkdtempSync(join(tmpdir(), 'group-bus-')); roots.push(root); return root; }

describe('group bus', () => {
  it('persists opaque messages and isolates room and topic subscriptions across pages', () => {
    const root = setup();
    const send = (id: string, room: string, topic: string) => publishGroupMessage({ id, room, topic, from: 'codex', ttl: 10000, body: { text: 'hello', nested: [1, null] } }, { root, now: () => 100 });
    expect(send('a', 'team', 'other').status).toBe('posted');
    expect(send('b', 'team', 'work').status).toBe('posted');
    expect(send('b', 'team', 'work').status).toBe('duplicate');
    const first = subscribeGroup('team', 'work', 0, 1, { root, now: () => 101 });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('read failed');
    expect(first.messages).toEqual([]);
    const second = subscribeGroup('team', 'work', first.nextCursor, 1, { root, now: () => 101 });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('read failed');
    expect(second.messages[0]?.envelope.body).toEqual({ kind: 'group.message', value: { text: 'hello', nested: [1, null] } });
    expect(() => groupAddress('../team', 'work')).toThrow();
  });
  it('parses the topic component of a well-formed group address only', () => {
    expect(groupAddressTopicOf('group:team:work')).toBe('work');
    expect(groupAddressTopicOf('group:a-b_c:topic-1_x')).toBe('topic-1_x');
    // Anything that is not exactly group:<room>:<topic> under the room rule
    // carries no topic: bare rooms, deeper labels, empty or malformed
    // components, non-group labels and case variants all resolve to null.
    for (const label of ['group:team', 'group:team:work:extra', 'group::work', 'group:team:',
      'group:Team:work', 'group:team:Work', 'group:team work:x', 'team:work', 'leaders',
      'agent:codex', 'group', 'group:', '']) {
      expect(groupAddressTopicOf(label)).toBeNull();
    }
  });
  it('narrows a subscription through the caller match predicate without fabricating rows', () => {
    const root = setup();
    publishGroupMessage({ id: 'm1', room: 'team', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'ship it' } }, { root, now: () => 100 });
    publishGroupPresence({ id: 'p1', room: 'team', topic: 'work', member: 'devin', state: 'online' }, { root, now: () => 101 });
    publishGroupMessage({ id: 'm2', room: 'team', topic: 'work', from: 'claude', ttl: 10000, body: { text: 'looks good' } }, { root, now: () => 102 });
    // The address check applies before the predicate: a predicate that accepts
    // everything still sees only this room+topic's rows, and nextCursor keeps
    // advancing over scanned-but-filtered records.
    const all = subscribeGroup('team', 'work', 0, 100, { root, now: () => 103 }, () => true);
    expect(all.status).toBe('ok');
    if (all.status !== 'ok') throw new Error('read failed');
    expect(all.messages).toHaveLength(3);
    const messagesOnly = subscribeGroup('team', 'work', 0, 100, { root, now: () => 103 },
      row => (row.envelope.body as { kind?: string }).kind === 'group.message');
    expect(messagesOnly.status).toBe('ok');
    if (messagesOnly.status !== 'ok') throw new Error('read failed');
    expect(messagesOnly.messages.map(row => row.envelope.id)).toEqual(['m1', 'm2']);
    const none = subscribeGroup('team', 'work', 0, 100, { root, now: () => 103 }, () => false);
    expect(none.status).toBe('ok');
    if (none.status !== 'ok') throw new Error('read failed');
    expect(none.messages).toEqual([]);
    expect(none.nextCursor).toBe(all.nextCursor);
  });
  it('folds presence by cursor, isolates topics, and expires observations', () => {
    const root = setup();
    const presence = (id: string, member: string, state: 'online' | 'offline', at: number, topic = 'work') => publishGroupPresence({ id, room: 'team', topic, member, state }, { root, now: () => at });
    expect(presence('1', 'devin', 'online', 100).status).toBe('posted');
    expect(presence('2', 'codex', 'online', 101).status).toBe('posted');
    expect(presence('3', 'devin', 'offline', 102).status).toBe('posted');
    expect(presence('4', 'claude', 'online', 103, 'other').status).toBe('posted');
    expect(groupPresence('team', 'work', { root, now: () => 104 })).toEqual({ status: 'ok', asOf: new Date(104).toISOString(), members: [{ member: 'codex', state: 'online', receivedAt: 101 }] });
    expect(groupPresence('team', 'work', { root, now: () => 104 + GROUP_PRESENCE_TTL_MS })).toEqual({ status: 'ok', asOf: new Date(104 + GROUP_PRESENCE_TTL_MS).toISOString(), members: [] });
  });
  it('freezes the read clock across the presence fold and stamps asOf', () => {
    const root = setup();
    // A clock that advances on every read would let an early page's TTL
    // verdict differ from a later page's; the fold must evaluate every page
    // against one frozen now and report it as asOf.
    let tick = 100;
    const now = () => (tick += GROUP_PRESENCE_TTL_MS + 1000);
    expect(publishGroupPresence({ id: 'p1', room: 'team', topic: 'work', member: 'devin', state: 'online' }, { root, now: () => 100 }).status).toBe('posted');
    const folded = groupPresence('team', 'work', { root, now });
    expect(folded.status).toBe('ok');
    if (folded.status !== 'ok') throw new Error('presence read failed');
    // The frozen read is one TTL past the observation, so the member list is
    // honestly empty — and asOf names that same frozen instant, proving the
    // fold stamped one clock rather than each page's own.
    expect(folded.members).toEqual([]);
    expect(folded.asOf).toBe(new Date(100 + GROUP_PRESENCE_TTL_MS + 1000).toISOString());
  });
  it('counts the room+topic matched total the page cannot report on its own', () => {
    const root = setup();
    const at = { root, now: () => 100 };
    publishGroupMessage({ id: 'm1', room: 'team', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'ship it' } }, at);
    publishGroupPresence({ id: 'p1', room: 'team', topic: 'work', member: 'devin', state: 'online' }, at);
    publishGroupMessage({ id: 'm2', room: 'team', topic: 'work', from: 'claude', ttl: 10000, body: { text: 'looks good' } }, at);
    // Rows outside the subscription address never count, whatever the predicate.
    publishGroupMessage({ id: 'm3', room: 'team', topic: 'other', from: 'codex', ttl: 10000, body: { text: 'off topic' } }, at);
    publishGroupMessage({ id: 'm4', room: 'ops', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'other room' } }, at);
    // With no predicate the count is every live retained receipt addressed to
    // group:team:work — m1, the p1 heartbeat and m2, never m3 or m4.
    expect(countGroupMatches('team', 'work', 0, undefined, at)).toEqual({ status: 'ok', matched: 3 });
    // The predicate narrows exactly like subscribeGroup's match hook: only the
    // group.message payloads, the heartbeat's group.presence body excluded.
    const messages = countGroupMatches('team', 'work', 0,
      row => (row.envelope.body as { kind?: string }).kind === 'group.message', at);
    expect(messages).toEqual({ status: 'ok', matched: 2 });
    // The count starts at the page's own cursor: rows at or below it stay out.
    const page = subscribeGroup('team', 'work', 0, 100, at);
    if (page.status !== 'ok') throw new Error('read failed');
    const first = page.messages[0];
    if (first === undefined) throw new Error('expected a row');
    expect(countGroupMatches('team', 'work', first.cursor, () => true, at)).toEqual({ status: 'ok', matched: 2 });
    expect(countGroupMatches('team', 'work', page.nextCursor, () => true, at)).toEqual({ status: 'ok', matched: 0 });
    // A malformed room or topic is an argument error; a failed store read
    // answers its own status so the caller reports matched unknown, never 0.
    expect(countGroupMatches('bad room', 'work', 0, undefined, at)).toEqual({ status: 'invalid' });
    expect(countGroupMatches('team', 'work', 0, undefined, at, () => ({ status: 'unavailable' }))).toEqual({ status: 'unavailable' });
  });
});

it('exposes group publishing and cursor reads through the comms CLI', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'msg', 'claude', '1000', '{"text":"hi"}'], { root, now: () => 100 }, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0'], { root, now: () => 101 }, deps)).toBe(0);
  expect(JSON.parse(output[1]!).messages[0].envelope.body.value).toEqual({ text: 'hi' });
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'bad', 'claude', '1000', '{'], { root }, deps)).toBe(2);
});

it('applies the shared bus page filters to comms bus group read', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm1', 'codex', '1000', '{"text":"ship it"}'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'p1', 'devin', 'online'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm2', 'claude', '1000', '{"text":"looks good"}'], at, deps)).toBe(0);
  // --body-kind keeps only group.message payloads, dropping the presence heartbeat.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--body-kind', 'group.message'], { root, now: () => 101 }, deps)).toBe(0);
  const page = JSON.parse(output.at(-1)!);
  expect(page.status).toBe('ok');
  expect(page.messages.map((row: { envelope: { id: string } }) => row.envelope.id)).toEqual(['m1', 'm2']);
  // --from narrows to one sender's posts; the heartbeat's member label is its sender.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--from', 'codex'], { root, now: () => 101 }, deps)).toBe(0);
  expect(JSON.parse(output.at(-1)!).messages.map((row: { envelope: { id: string } }) => row.envelope.id)).toEqual(['m1']);
  // --contains matches the scrubbed one-line summary of the room payload.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--contains', 'looks'], { root, now: () => 101 }, deps)).toBe(0);
  expect(JSON.parse(output.at(-1)!).messages.map((row: { envelope: { id: string } }) => row.envelope.id)).toEqual(['m2']);
  // An invalid filter is an argument error, never a widened page.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--priority', 'P9'], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--to', 'x'], { root, now: () => 101 }, deps)).toBe(2);
});

it('reports the room+topic matched total under comms bus group read --matched', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm1', 'codex', '10000', '{"text":"ship it"}'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'p1', 'devin', 'online'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm2', 'claude', '10000', '{"text":"looks good"}'], at, deps)).toBe(0);
  // A different topic's row shares the store but never the subscription address.
  expect(await cmdCommsBus(['group', 'publish', 'team', 'other', 'm3', 'codex', '10000', '{"text":"off topic"}'], at, deps)).toBe(0);
  const read = async (args: string[]) => {
    expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', ...args], { root, now: () => 101 }, deps)).toBe(0);
    return JSON.parse(output.at(-1)!) as Record<string, unknown>;
  };
  // --matched adds the true filtered total across the whole retained scan —
  // every live receipt addressed to group:team:work — beside the shown page.
  const page = await read(['--matched']);
  expect(page.status).toBe('ok');
  expect(page.matched).toBe(3);
  expect((page.messages as unknown[]).length).toBe(3);
  // The count composes with the same filters the page applies.
  const messages = await read(['--matched', '--body-kind', 'group.message']);
  expect(messages.matched).toBe(2);
  expect((messages.messages as { envelope: { id: string } }[]).map(row => row.envelope.id)).toEqual(['m1', 'm2']);
  // Without the flag the field stays absent — the page shape is unchanged.
  const plain = await read([]);
  expect('matched' in plain).toBe(false);
  // --matched coexists with --frame and never alters nextCursor.
  const framed = await read(['--matched', '--frame', 'codex']);
  expect(framed.matched).toBe(3);
  expect(framed.framed as string).toContain('BEGIN');
  expect(framed.nextCursor).toBe(page.nextCursor);
  // --matched is a bare flag on read only: valued, repeated and write-verb
  // spellings are argument errors, never a silently ignored option.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--matched=true'], at, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--matched', '--matched'], at, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'presence', 'team', 'work', '--matched'], at, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'h', 'devin', 'online', '--matched'], at, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'x', 'codex', '1000', '{}', '--matched'], at, deps)).toBe(2);
});

it('applies the shared body-citation filters to comms bus group read', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const { appendBusInbox } = await import('../src/core/fleet/bus-inbox.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  // The room+topic address is shared with unified channel posts and raw
  // envelopes: note/context, work.* and topic-less protocol bodies all land
  // on group:team:work and carry the citations the group.* bodies never do.
  const post = (id: string, body: unknown) => appendBusInbox(
    { id, from: 'agent:codex', to: 'group:team:work', priority: 'P2', ttl: 60000, body }, at);
  expect(post('n1', { kind: 'note', thread: 'job:RQ-9', text: 'pick up the deploy' }).status).toBe('posted');
  expect(post('r1', { kind: 'work.result', jobId: 'RQ-9', outcome: 'failed', claimKey: 'repo:o/n', queueId: 'q', receiptId: 'x' }).status).toBe('posted');
  expect(post('v1', { inReplyTo: 'n1', text: 'ack' }).status).toBe('posted');
  expect(post('p1', { protocol: { version: 1, kind: 'task' } }).status).toBe('posted');
  const read = async (flag: string, value: string) => {
    expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', flag, value], { root, now: () => 101 }, deps)).toBe(0);
    return JSON.parse(output.at(-1)!).messages.map((row: { envelope: { id: string } }) => row.envelope.id);
  };
  // --thread keeps the note carrying that v2 thread label.
  expect(await read('--thread', 'job:RQ-9')).toEqual(['n1']);
  // --job matches the note through its job:<id> thread label and the
  // work.result through its jobId — the same busBodyJobMatch rule.
  expect(await read('--job', 'RQ-9')).toEqual(['n1', 'r1']);
  // --result keeps the failed work.result receipt only.
  expect(await read('--result', 'failed')).toEqual(['r1']);
  // --in-reply-to keeps the reply citing n1.
  expect(await read('--in-reply-to', 'n1')).toEqual(['v1']);
  // --kind keeps the topic-less protocol task envelope.
  expect(await read('--kind', 'task')).toEqual(['p1']);
  // Invalid filter values stay argument errors, never a widened page.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--result', 'bogus'], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--kind', 'bogus'], { root, now: () => 101 }, deps)).toBe(2);
});

it('frames comms bus group read pages as bounded untrusted data', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const { BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END } = await import('../src/core/agents/bus-cli-adapters.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm1', 'codex', '1000', '{"text":"ship it"}'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm2', 'claude', '1000', '{"text":"looks good"}'], at, deps)).toBe(0);
  const read = async (args: string[]) => {
    expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', ...args], { root, now: () => 101 }, deps)).toBe(0);
    return JSON.parse(output.at(-1)!) as Record<string, unknown>;
  };
  const page = await read(['--frame', 'claude']);
  expect(page.status).toBe('ok');
  expect((page.messages as unknown[]).length).toBe(2);
  const block = page.framed as string;
  expect(block.startsWith(BUS_INBOX_FRAME_BEGIN)).toBe(true);
  expect(block.endsWith(BUS_INBOX_FRAME_END)).toBe(true);
  expect(block).toContain('id=m1');
  expect(block).toContain('id=m2');
  expect(block).toContain('to group:team:work');
  // The block is identical for every CLI and composes with the page filters.
  expect((await read(['--frame=devin'])).framed).toBe(block);
  const filtered = await read(['--frame', 'codex', '--from', 'claude']);
  expect((filtered.messages as { envelope: { id: string } }[]).map(row => row.envelope.id)).toEqual(['m2']);
  expect(filtered.framed as string).toContain('id=m2');
  expect(filtered.framed as string).not.toContain('id=m1');
  // An honestly empty page still carries the markers and no rows.
  const empty = await cmdCommsBus(['group', 'read', 'team', 'empty', '0', '--frame', 'grok'], { root, now: () => 101 }, deps);
  expect(empty).toBe(0);
  const emptyPage = JSON.parse(output.at(-1)!) as Record<string, unknown>;
  expect((emptyPage.messages as unknown[]).length).toBe(0);
  expect(emptyPage.framed as string).toContain(BUS_INBOX_FRAME_BEGIN);
  expect(emptyPage.framed as string).toContain(BUS_INBOX_FRAME_END);
  // No --frame leaves the page untouched; a bad option is an argument error.
  expect('framed' in (await read([]))).toBe(false);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--frame', 'not-a-cli'], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--frame'], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--frame', 'claude', '--frame=devin'], { root, now: () => 101 }, deps)).toBe(2);
  // --frame is only legal inside the post-cursor flag tail.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '--frame', 'claude', '0'], { root, now: () => 101 }, deps)).toBe(2);
});

it('runs the documented group commands through the CLI', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const doc = readFileSync(join(__dirname, '../docs/GROUP-CHAT.md'), 'utf8');
  const commands = [...doc.matchAll(/^phm comms bus group (.+)$/gm)].map((match) => match[1]!);
  expect(commands).toHaveLength(4);
  const root = setup();
  const output: string[] = [];
  for (const command of commands) {
    const args = [...command.matchAll(/'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2]!);
    expect(await cmdCommsBus(['group', ...args], { root, now: () => 100 }, { emit: (value) => { output.push(value); } })).toBe(0);
  }
  expect(JSON.parse(output[1]!).messages[0].envelope.body.value).toEqual({ text: 'Ready for review' });
  expect(JSON.parse(output[3]!).members[0].member).toBe('codex');
});
