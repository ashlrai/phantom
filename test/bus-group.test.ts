import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { countGroupExchangeMatches, subscribeGroupExchange } from '../src/core/fleet/bus-group-exchange.js';
import { countGroupMatches, groupAddress, groupAddressTopicOf, groupChannelPresence, groupPresence, publishGroupMessage, publishGroupPresence, subscribeGroup, GROUP_PRESENCE_TTL_MS } from '../src/core/fleet/bus-group.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';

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
    expect(groupPresence('team', 'work', { root, now: () => 104 })).toEqual({ status: 'ok', asOf: new Date(104).toISOString(), skipped: 0, members: [{ member: 'codex', state: 'online', receivedAt: 101 }] });
    expect(groupPresence('team', 'work', { root, now: () => 104 + GROUP_PRESENCE_TTL_MS })).toEqual({ status: 'ok', asOf: new Date(104 + GROUP_PRESENCE_TTL_MS).toISOString(), skipped: 0, members: [] });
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
  it('narrows the single-topic presence fold to the member labels a predicate keeps', () => {
    const root = setup();
    const presence = (id: string, member: string, state: 'online' | 'offline', at: number, topic = 'work') =>
      publishGroupPresence({ id, room: 'team', topic, member, state }, { root, now: () => at });
    expect(presence('1', 'devin', 'online', 100).status).toBe('posted');
    expect(presence('2', 'codex', 'online', 101).status).toBe('posted');
    expect(presence('3', 'claude', 'online', 102).status).toBe('posted');
    // The predicate keeps only devin's heartbeat: codex and claude never enter
    // the fold, so their online rows cannot report them — the same "filtered
    // rows never masquerade as the whole" rule groupChannelPresence applies.
    const devin = groupPresence('team', 'work', { root, now: () => 103 }, member => member === 'devin');
    expect(devin).toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0,
      members: [{ member: 'devin', state: 'online', receivedAt: 100 }] });
    // A predicate nothing satisfies is an honest empty snapshot, not a failure.
    expect(groupPresence('team', 'work', { root, now: () => 103 }, () => false))
      .toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0, members: [] });
    // A matching member's own offline still removes it — the filter narrows
    // which members fold, never the online/offline verdict a kept member earns.
    expect(presence('4', 'devin', 'offline', 104).status).toBe('posted');
    expect(groupPresence('team', 'work', { root, now: () => 105 }, member => member === 'devin'))
      .toEqual({ status: 'ok', asOf: new Date(105).toISOString(), skipped: 0, members: [] });
    // Absent the predicate every online member lists in heartbeat order,
    // exactly as before — devin's offline dropped it, codex and claude stay.
    expect(groupPresence('team', 'work', { root, now: () => 105 }))
      .toEqual({ status: 'ok', asOf: new Date(105).toISOString(), skipped: 0,
        members: [{ member: 'codex', state: 'online', receivedAt: 101 },
          { member: 'claude', state: 'online', receivedAt: 102 }] });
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
    expect(countGroupMatches('team', 'work', 0, undefined, at)).toEqual({ status: 'ok', matched: 3, skipped: 0 });
    // The predicate narrows exactly like subscribeGroup's match hook: only the
    // group.message payloads, the heartbeat's group.presence body excluded.
    const messages = countGroupMatches('team', 'work', 0,
      row => (row.envelope.body as { kind?: string }).kind === 'group.message', at);
    expect(messages).toEqual({ status: 'ok', matched: 2, skipped: 0 });
    // The count starts at the page's own cursor: rows at or below it stay out.
    const page = subscribeGroup('team', 'work', 0, 100, at);
    if (page.status !== 'ok') throw new Error('read failed');
    const first = page.messages[0];
    if (first === undefined) throw new Error('expected a row');
    expect(countGroupMatches('team', 'work', first.cursor, () => true, at)).toEqual({ status: 'ok', matched: 2, skipped: 0 });
    expect(countGroupMatches('team', 'work', page.nextCursor, () => true, at)).toEqual({ status: 'ok', matched: 0, skipped: 0 });
    // A malformed room or topic is an argument error; a failed store read
    // answers its own status so the caller reports matched unknown, never 0.
    expect(countGroupMatches('bad room', 'work', 0, undefined, at)).toEqual({ status: 'invalid' });
    expect(countGroupMatches('team', 'work', 0, undefined, at, () => ({ status: 'unavailable' }))).toEqual({ status: 'unavailable' });
  });
  it('narrows a group subscription to one peer\'s exchange side', () => {
    const root = setup();
    const at = { root, now: () => 100 };
    const ids = (page: { status: string; messages?: { envelope: { id: string } }[] }) =>
      page.status === 'ok' ? page.messages!.map(row => row.envelope.id) : page.status;
    // The peer's own payload in the room always matches.
    publishGroupMessage({ id: 'm1', room: 'team', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'ship it' } }, at);
    // Another sender's payload with no citation never does.
    publishGroupMessage({ id: 'm2', room: 'team', topic: 'work', from: 'claude', ttl: 10000, body: { text: 'looks good' } }, at);
    // The same group:<room>:<topic> address also holds channel-post and raw
    // envelopes whose bodies carry the inReplyTo citation group.* bodies lack.
    const post = (id: string, from: string, body: unknown, to = 'group:team:work') =>
      appendBusInbox({ id, from, to, priority: 'P2', ttl: 60000, body }, at);
    expect(post('r1', 'claude', { inReplyTo: 'm1', text: 'ack' }).status).toBe('posted');
    // Citing another sender's post resolves nothing — m2 is not peer-authored.
    expect(post('r2', 'claude', { inReplyTo: 'm2', text: 're m2' }).status).toBe('posted');
    expect(post('r3', 'devin', { text: 'unrelated' }).status).toBe('posted');
    // A peer-authored post addressed OFF the room still feeds the citation
    // set: the peer's authored ids collect across every scanned receipt.
    expect(post('d1', 'codex', { kind: 'note', text: 'side channel' }, 'agent:claude').status).toBe('posted');
    expect(post('r4', 'claude', { inReplyTo: 'd1', text: 'got it' }).status).toBe('posted');
    // A citation to a peer envelope that only arrives LATER never resolves —
    // the scan collects authored ids ahead of each row, never behind it.
    expect(post('r5', 'claude', { inReplyTo: 'm-later', text: 'anticipating' }).status).toBe('posted');
    publishGroupMessage({ id: 'm-later', room: 'team', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'late' } }, at);
    // The exchange read keeps the peer's posts and the replies citing them,
    // in cursor order, while nextCursor still covers every scanned record.
    const page = subscribeGroupExchange('team', 'work', 'codex', 0, 100, at);
    expect(page.status).toBe('ok');
    expect(ids(page)).toEqual(['m1', 'r1', 'r4', 'm-later']);
    if (page.status !== 'ok') throw new Error('read failed');
    const plain = subscribeGroup('team', 'work', 0, 100, at);
    if (plain.status !== 'ok') throw new Error('read failed');
    expect(page.nextCursor).toBe(plain.nextCursor);
    // --matched's counterpart counts the same exchange over the whole scan.
    expect(countGroupExchangeMatches('team', 'work', 'codex', 0, undefined, at)).toEqual({ status: 'ok', matched: 4, skipped: 0 });
    // The caller's row predicate still narrows on top: --from claude keeps
    // only claude's citing replies, never the peer's own posts.
    const fromClaude = subscribeGroupExchange('team', 'work', 'codex', 0, 100, at,
      row => row.envelope.from === 'claude');
    expect(ids(fromClaude)).toEqual(['r1', 'r4']);
    expect(countGroupExchangeMatches('team', 'work', 'codex', 0,
      row => row.envelope.from === 'claude', at)).toEqual({ status: 'ok', matched: 2, skipped: 0 });
    // The count starts at the page's own cursor like countGroupMatches, but
    // peer ids still collect across the whole retained history ahead of each
    // row — the same rule agents bus channel read --with applies — so r1's
    // citation to m1 (at the cursor) resolves while r5's citation to the
    // later m-later stays a forward citation and never matches.
    const first = page.messages[0];
    if (first === undefined) throw new Error('expected a row');
    expect(countGroupExchangeMatches('team', 'work', 'codex', first.cursor, undefined, at)).toEqual({ status: 'ok', matched: 3, skipped: 0 });
    // The page read applies the same whole-history rule: resuming at m1's
    // cursor still resolves r1's citation to the peer post the earlier page
    // consumed — the forward-only scan dropped it.
    const resumed = subscribeGroupExchange('team', 'work', 'codex', first.cursor, 100, at);
    expect(ids(resumed)).toEqual(['r1', 'r4', 'm-later']);
    if (resumed.status !== 'ok') throw new Error('read failed');
    const plainResumed = subscribeGroup('team', 'work', first.cursor, 100, at);
    if (plainResumed.status !== 'ok') throw new Error('read failed');
    expect(resumed.nextCursor).toBe(plainResumed.nextCursor);
    // A peer ref resolving to no identity keeps exact-label matching: 'agent:codex'
    // is a different label than 'codex' without a registry.
    expect(ids(subscribeGroupExchange('team', 'work', 'agent:codex', 0, 100, at))).toEqual([]);
    // With the identity registered, every label of that identity is the peer:
    // 'dot' (alias), 'agent:codex' and the bare handle all name codex.
    expect(registerAgentIdentity({ handle: 'codex', aliases: ['dot'] }, { root }).status).toBe('created');
    expect(post('a1', 'dot', { text: 'alias post' }).status).toBe('posted');
    expect(post('a2', 'agent:codex', { inReplyTo: 'm2', text: 'via agent label' }).status).toBe('posted');
    const resolved = subscribeGroupExchange('team', 'work', 'codex', 0, 100, at);
    expect(ids(resolved)).toEqual(['m1', 'r1', 'r4', 'm-later', 'a1', 'a2']);
    expect(countGroupExchangeMatches('team', 'work', 'codex', 0, undefined, at)).toEqual({ status: 'ok', matched: 6, skipped: 0 });
    // An expired peer post contributes neither a row nor a resolvable citation.
    let tick = 1000;
    const live = { root, now: () => tick };
    expect(appendBusInbox({ id: 'e1', from: 'codex', to: 'group:team:work', priority: 'P2', ttl: 50, body: { text: 'brief' } }, live).status).toBe('posted');
    expect(appendBusInbox({ id: 'e2', from: 'claude', to: 'group:team:work', priority: 'P2', ttl: 60000, body: { inReplyTo: 'e1', text: 'too late' } }, live).status).toBe('posted');
    tick = 2000;
    expect(ids(subscribeGroupExchange('team', 'work', 'codex', 0, 100, live))).not.toContain('e2');
    // Malformed room/topic is an argument error, never a widened page.
    expect(subscribeGroupExchange('bad room', 'work', 'codex', 0, 100, at).status).toBe('invalid');
    expect(countGroupExchangeMatches('team', 'work', 'codex', 0, undefined, at, () => ({ status: 'unavailable' }))).toEqual({ status: 'unavailable' });
  });
  it('scans the group reads past a damaged retained row and reports skipped', () => {
    const root = setup();
    const at = { root, now: () => 100 };
    publishGroupMessage({ id: 'g1', room: 'team', topic: 'work', from: 'codex', ttl: 10000, body: { text: 'one' } }, at);
    publishGroupMessage({ id: 'g2', room: 'team', topic: 'work', from: 'claude', ttl: 10000, body: { text: 'two' } }, at);
    publishGroupPresence({ id: 'p1', room: 'team', topic: 'work', member: 'devin', state: 'online' }, at);
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    const ids = (page: { status: string; messages?: { envelope: { id: string } }[] }) =>
      page.status === 'ok' ? page.messages!.map(row => row.envelope.id) : page.status;
    // The subscription, its matched total, the exchange read and the presence
    // fold all serve the verified rows and count the damage — never a
    // wholesale unavailable the strict paged read gave.
    const page = subscribeGroup('team', 'work', 0, 100, { root, now: () => 101 });
    expect(page).toMatchObject({ status: 'ok', skipped: 1, nextCursor: 3 });
    expect(ids(page)).toEqual(['g1', 'p1']);
    expect(countGroupMatches('team', 'work', 0, undefined, { root, now: () => 101 }))
      .toEqual({ status: 'ok', matched: 2, skipped: 1 });
    expect(countGroupExchangeMatches('team', 'work', 'codex', 0, undefined, { root, now: () => 101 }))
      .toEqual({ status: 'ok', matched: 1, skipped: 1 });
    const exchange = subscribeGroupExchange('team', 'work', 'codex', 0, 100, { root, now: () => 101 });
    expect(exchange).toMatchObject({ status: 'ok', skipped: 1 });
    expect(ids(exchange)).toEqual(['g1']);
    const presence = groupPresence('team', 'work', { root, now: () => 101 });
    expect(presence).toMatchObject({ status: 'ok', skipped: 1 });
    if (presence.status !== 'ok') throw new Error('presence read failed');
    expect(presence.members).toEqual([{ member: 'devin', state: 'online', receivedAt: 100 }]);
    // The whole-room fold takes the same tolerant snapshot: the damaged row
    // is counted, never a wholesale unavailable the strict page walk gave.
    const channel = groupChannelPresence('team', undefined, { root, now: () => 101 });
    expect(channel).toEqual({ status: 'ok', asOf: new Date(101).toISOString(), skipped: 1, topics: [
      { topic: 'work', members: [{ member: 'devin', receivedAt: 100 }] },
    ] });
  });
  it('folds every topic of a room into one sorted presence snapshot', () => {
    const root = setup();
    const presence = (id: string, member: string, state: 'online' | 'offline', at: number, topic = 'work', room = 'team') =>
      publishGroupPresence({ id, room, topic, member, state }, { root, now: () => at });
    expect(presence('1', 'devin', 'online', 100).status).toBe('posted');
    expect(presence('2', 'codex', 'online', 101, 'deploy').status).toBe('posted');
    expect(presence('3', 'claude', 'online', 102).status).toBe('posted');
    expect(presence('4', 'devin', 'offline', 103).status).toBe('posted');
    // A second room's heartbeat and a non-presence post on the same room never count.
    expect(presence('5', 'orion', 'online', 104, 'work', 'other').status).toBe('posted');
    expect(publishGroupMessage({ id: 'm1', room: 'team', topic: 'work', from: 'devin', ttl: 60000, body: { text: 'hi' } }, { root, now: () => 105 }).status).toBe('posted');
    const all = groupChannelPresence('team', undefined, { root, now: () => 106 });
    expect(all).toEqual({ status: 'ok', asOf: new Date(106).toISOString(), skipped: 0, topics: [
      { topic: 'deploy', members: [{ member: 'codex', receivedAt: 101 }] },
      { topic: 'work', members: [{ member: 'claude', receivedAt: 102 }] },
    ] });
    // One topic narrows to that pair's members; offline removed devin and the
    // later online on another topic never leaks across.
    expect(groupChannelPresence('team', 'work', { root, now: () => 106 })).toEqual({ status: 'ok', asOf: new Date(106).toISOString(), skipped: 0, topics: [
      { topic: 'work', members: [{ member: 'claude', receivedAt: 102 }] },
    ] });
    // A fresh online after the offline brings the member back on that topic.
    expect(presence('6', 'devin', 'online', 107).status).toBe('posted');
    expect(groupChannelPresence('team', 'work', { root, now: () => 108 })).toEqual({ status: 'ok', asOf: new Date(108).toISOString(), skipped: 0, topics: [
      { topic: 'work', members: [{ member: 'claude', receivedAt: 102 }, { member: 'devin', receivedAt: 107 }] },
    ] });
    // Expired observations and bad grammar answer honestly.
    expect(groupChannelPresence('team', 'work', { root, now: () => 108 + GROUP_PRESENCE_TTL_MS }))
      .toEqual({ status: 'ok', asOf: new Date(108 + GROUP_PRESENCE_TTL_MS).toISOString(), skipped: 0, topics: [] });
    expect(groupChannelPresence('../team', undefined, { root })).toEqual({ status: 'invalid' });
    expect(groupChannelPresence('team', 'bad topic', { root })).toEqual({ status: 'invalid' });
  });
  it('narrows the whole-room presence fold to the member labels a predicate keeps', () => {
    const root = setup();
    const presence = (id: string, member: string, state: 'online' | 'offline', at: number, topic = 'work') =>
      publishGroupPresence({ id, room: 'team', topic, member, state }, { root, now: () => at });
    expect(presence('1', 'devin', 'online', 100).status).toBe('posted');
    expect(presence('2', 'codex', 'online', 101, 'deploy').status).toBe('posted');
    expect(presence('3', 'claude', 'online', 102).status).toBe('posted');
    // devin is online on work only; the member filter keeps its row there and
    // drops deploy — a topic with no matching member never reports an empty
    // roster that would read as "nobody is online here".
    const devin = groupChannelPresence('team', undefined, { root, now: () => 103 }, member => member === 'devin');
    expect(devin).toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0, topics: [
      { topic: 'work', members: [{ member: 'devin', receivedAt: 100 }] },
    ] });
    // A predicate nothing satisfies is an honest empty snapshot, not a
    // failure — the same "filtered rows never masquerade as the whole" rule.
    expect(groupChannelPresence('team', undefined, { root, now: () => 103 }, () => false))
      .toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0, topics: [] });
    // The filter composes with the one-topic narrow: devin never heartbeated
    // on deploy, so the pair answers an honest empty list.
    expect(groupChannelPresence('team', 'deploy', { root, now: () => 103 }, member => member === 'devin'))
      .toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0, topics: [] });
    // A member online on two topics lists under both — the filter narrows
    // members, never topics the member did not heartbeat.
    expect(presence('4', 'devin', 'online', 104, 'deploy').status).toBe('posted');
    const both = groupChannelPresence('team', undefined, { root, now: () => 105 }, member => member === 'devin');
    expect(both).toEqual({ status: 'ok', asOf: new Date(105).toISOString(), skipped: 0, topics: [
      { topic: 'deploy', members: [{ member: 'devin', receivedAt: 104 }] },
      { topic: 'work', members: [{ member: 'devin', receivedAt: 100 }] },
    ] });
  });
  it('keeps (topic, member) pairs distinct when their labels could concatenate', () => {
    const root = setup();
    const presence = (id: string, member: string, state: 'online' | 'offline', at: number, topic: string) =>
      publishGroupPresence({ id, room: 'team', topic, member, state }, { root, now: () => at });
    // 'a'+'bc' and 'ab'+'c' are different pairs; a fold keyed on the raw
    // concatenation would merge them and let one offline erase the other.
    expect(presence('x1', 'bc', 'online', 100, 'a').status).toBe('posted');
    expect(presence('x2', 'c', 'online', 101, 'ab').status).toBe('posted');
    expect(presence('x3', 'bc', 'offline', 102, 'a').status).toBe('posted');
    expect(groupChannelPresence('team', undefined, { root, now: () => 103 })).toEqual({ status: 'ok', asOf: new Date(103).toISOString(), skipped: 0, topics: [
      { topic: 'ab', members: [{ member: 'c', receivedAt: 101 }] },
    ] });
  });
  it('freezes the channel-presence read clock across the whole-store fold', () => {
    const root = setup();
    // The same advancing clock the single-topic fold test uses: one frozen
    // read instant judges every retained row and stamps asOf, so a heartbeat
    // cannot expire between the scan's liveness verdict and the snapshot.
    let tick = 100;
    const now = () => (tick += GROUP_PRESENCE_TTL_MS + 1000);
    expect(publishGroupPresence({ id: 'p1', room: 'team', topic: 'work', member: 'devin', state: 'online' }, { root, now: () => 100 }).status).toBe('posted');
    const folded = groupChannelPresence('team', undefined, { root, now });
    expect(folded.status).toBe('ok');
    if (folded.status !== 'ok') throw new Error('presence read failed');
    expect(folded.topics).toEqual([]);
    expect(folded.asOf).toBe(new Date(100 + GROUP_PRESENCE_TTL_MS + 1000).toISOString());
    expect(folded.skipped).toBe(0);
  });
  it('judges presence by the published TTL both folds share, never the remaining one', () => {
    const root = setup();
    // A hand-posted heartbeat can claim a longer lifetime than the five-minute
    // presence window; publishGroupPresence never does. Both folds must refuse
    // it outright — the per-topic fold's remaining-TTL verdict once reported it
    // online during the last stretch of that over-long lifetime, when only the
    // time left on the envelope had shrunk under the window.
    expect(appendBusInbox({ id: 'p-long', from: 'devin', to: 'group:team:work',
      priority: 'P3', ttl: GROUP_PRESENCE_TTL_MS * 2,
      body: { kind: 'group.presence', state: 'online' } }, { root, now: () => 100 }).status).toBe('posted');
    expect(publishGroupPresence({ id: 'p-ok', room: 'team', topic: 'work', member: 'codex', state: 'online' }, { root, now: () => 200 }).status).toBe('posted');
    // p-long still has ~5min of life left (its remaining TTL is under the
    // window the old verdict used) and p-ok is still live — only codex counts.
    const now = 300150;
    expect(groupPresence('team', 'work', { root, now: () => now })).toEqual({
      status: 'ok', asOf: new Date(now).toISOString(), skipped: 0,
      members: [{ member: 'codex', state: 'online', receivedAt: 200 }] });
    expect(groupChannelPresence('team', 'work', { root, now: () => now })).toEqual({
      status: 'ok', asOf: new Date(now).toISOString(), skipped: 0,
      topics: [{ topic: 'work', members: [{ member: 'codex', receivedAt: 200 }] }] });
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

it('applies the peer exchange filter to comms bus group read --with', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm1', 'codex', '1000', '{"text":"ship it"}'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'm2', 'claude', '1000', '{"text":"looks good"}'], at, deps)).toBe(0);
  // A channel-post style reply on the same address cites the peer's m1.
  expect(appendBusInbox({ id: 'r1', from: 'claude', to: 'group:team:work', priority: 'P2', ttl: 60000, body: { inReplyTo: 'm1', text: 'ack' } }, at).status).toBe('posted');
  expect(appendBusInbox({ id: 'r2', from: 'claude', to: 'group:team:work', priority: 'P2', ttl: 60000, body: { inReplyTo: 'm2', text: 're m2' } }, at).status).toBe('posted');
  const read = async (args: string[]) => {
    expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', ...args], { root, now: () => 101 }, deps)).toBe(0);
    return JSON.parse(output.at(-1)!) as Record<string, unknown>;
  };
  const ids = (page: Record<string, unknown>) =>
    (page.messages as { envelope: { id: string } }[]).map(row => row.envelope.id);
  // --with keeps the peer's own posts plus the replies citing them; m2 and
  // the reply citing m2 stay out.
  const page = await read(['--with', 'codex']);
  expect(page.status).toBe('ok');
  expect(ids(page)).toEqual(['m1', 'r1']);
  // --matched counts the same exchange over the whole retained scan.
  const counted = await read(['--with', 'codex', '--matched']);
  expect(counted.matched).toBe(2);
  expect(ids(counted)).toEqual(['m1', 'r1']);
  // --with composes with the other filters: --from claude keeps only the
  // citing reply, never the peer's own post.
  const narrowed = await read(['--with', 'codex', '--from', 'claude']);
  expect(ids(narrowed)).toEqual(['r1']);
  // Once codex is registered, posts under its alias are the peer's side too.
  expect(registerAgentIdentity({ handle: 'codex', aliases: ['dot'] }, { root }).status).toBe('created');
  expect(await cmdCommsBus(['group', 'publish', 'team', 'work', 'a1', 'dot', '1000', '{"text":"alias"}'], at, deps)).toBe(0);
  const resolved = await read(['--with', 'codex']);
  expect(ids(resolved)).toEqual(['m1', 'r1', 'a1']);
  // A malformed --with value is an argument error, never a widened page.
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--with', 'bad label'], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--with='], { root, now: () => 101 }, deps)).toBe(2);
  expect(await cmdCommsBus(['group', 'read', 'team', 'work', '0', '--with', 'codex', '--with', 'claude'], { root, now: () => 101 }, deps)).toBe(2);
});

it('filters comms bus group presence by --member through the identity-label rule', async () => {
  const { cmdCommsBus } = await import('../src/cli/comms-bus.js');
  const root = setup();
  const output: string[] = [];
  const deps = { emit: (value: string) => { output.push(value); } };
  const at = { root, now: () => 100 };
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'h1', 'devin', 'online'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'h2', 'codex', 'online'], at, deps)).toBe(0);
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'h3', 'claude', 'online'], at, deps)).toBe(0);
  const presence = async (args: string[]) => {
    expect(await cmdCommsBus(['group', 'presence', 'team', 'work', ...args], { root, now: () => 101 }, deps)).toBe(0);
    return JSON.parse(output.at(-1)!) as { status: string; members: { member: string }[] };
  };
  const members = (page: { members: { member: string }[] }) => page.members.map(m => m.member);
  // No --member lists every online member in heartbeat order, exactly as before.
  expect(members(await presence([]))).toEqual(['devin', 'codex', 'claude']);
  // --member keeps only the matching member's online row, in either spelling.
  expect(members(await presence(['--member', 'codex']))).toEqual(['codex']);
  expect(members(await presence(['--member=devin']))).toEqual(['devin']);
  // A member nothing matches is an honest empty list, never a failure.
  expect(members(await presence(['--member', 'nobody']))).toEqual([]);
  // Once bot is registered, --member resolves the handle to every label of the
  // identity — the agent:bot heartbeat label the bare handle never wrote, the
  // same identity-label rule --from applies on group read.
  expect(registerAgentIdentity({ handle: 'bot' }, { root }).status).toBe('created');
  expect(await cmdCommsBus(['group', 'heartbeat', 'team', 'work', 'h4', 'agent:bot', 'online'], at, deps)).toBe(0);
  expect(members(await presence(['--member', 'bot']))).toEqual(['agent:bot']);
  // Invalid spellings are argument errors, never a widened read.
  for (const args of [['--member'], ['--member='], ['--member', 'bad label'],
    ['--member', '--matched'], ['--member', 'a', '--member', 'b'], ['--matched'], ['extra']]) {
    expect(await cmdCommsBus(['group', 'presence', 'team', 'work', ...args], { root, now: () => 101 }, deps)).toBe(2);
  }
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
  // every live receipt addressed to group:team:work — beside the shown page,
  // with matchedSkipped reporting the count walk's own damaged-row coverage.
  const page = await read(['--matched']);
  expect(page.status).toBe('ok');
  expect(page.matched).toBe(3);
  expect(page.matchedSkipped).toBe(0);
  expect((page.messages as unknown[]).length).toBe(3);
  // The count composes with the same filters the page applies.
  const messages = await read(['--matched', '--body-kind', 'group.message']);
  expect(messages.matched).toBe(2);
  expect(messages.matchedSkipped).toBe(0);
  expect((messages.messages as { envelope: { id: string } }[]).map(row => row.envelope.id)).toEqual(['m1', 'm2']);
  // Without the flag the fields stay absent — the page shape is unchanged.
  const plain = await read([]);
  expect('matched' in plain).toBe(false);
  expect('matchedSkipped' in plain).toBe(false);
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
