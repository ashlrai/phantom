import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { announceWork } from '../src/core/agents/bus-unified.js';
import { busWorkMineForumFromPosts, readBusWorkMineForum } from '../src/core/agents/bus-work-mine-forum.js';
import { readBusWorkMineWithSeats } from '../src/core/agents/bus-work-mine-seats.js';
import { readBusWorkMine, type BusWorkMineOptions } from '../src/core/agents/bus-work-mine.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { emptyState } from '../src/core/fleet/forum/store.js';
import type { ForumPost, ForumState } from '../src/core/fleet/forum/types.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setup(at = 1_000): BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string } {
  const base = scratch('bus-work-mine-forum-');
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock };
}

function register(options: BusWorkMineOptions, ...handles: string[]): void {
  for (const handle of handles) expect(registerAgentIdentity({ handle }, options).status).toBe('created');
}

const T0 = '2026-11-01T12:00:00.000Z';

function post(over: Partial<ForumPost> & { payload: ForumPost['payload'] }): ForumPost {
  return {
    id: 'p-1', threadId: 'th-1', channelId: 'goals', parentId: null,
    authorId: 'devin', authorKind: 'agent', kind: 'note', body: 'body',
    createdAt: T0, clientId: null, mentions: [], wakes: [], ...over,
  };
}

function commitment(over: Record<string, unknown> = {}, postOver: Partial<ForumPost> = {}): ForumPost {
  return post({
    payload: { kind: 'commitment', owner: 'devin', deadline: '2026-11-05', summary: 'ship the fix', status: 'open', ...over },
    ...postOver,
  });
}

function proposal(over: Record<string, unknown> = {}, postOver: Partial<ForumPost> = {}): ForumPost {
  return post({
    kind: 'proposal',
    payload: { kind: 'proposal', title: 'adopt the new lane', decision: 'open', ...over },
    ...postOver,
  });
}

function reviewRequest(over: Record<string, unknown> = {}, postOver: Partial<ForumPost> = {}): ForumPost {
  return post({
    kind: 'review-request',
    payload: { kind: 'review-request', subject: 'review the seat plan', reviewer: 'atlas', ...over },
    ...postOver,
  });
}

/** Write a forum.json the readState store accepts into a fresh root. */
function writeForum(base: string, posts: ForumPost[], mutate?: (state: ForumState) => void): string {
  const root = join(base, 'forum');
  mkdirSync(root, { recursive: true });
  const state = emptyState(T0);
  state.posts = posts;
  mutate?.(state);
  writeFileSync(join(root, 'forum.json'), `${JSON.stringify(state)}\n`);
  return root;
}

const denotesDevin = (id: string) => id === 'devin';

/** Post the same `forum.mention` wake envelope the forum service's
 * `defaultDeliver` writes, into the digest's bus store. */
function postMentionWake(options: BusWorkMineOptions, postId: string, to: string,
  over: { ttl?: number; at?: number } = {}): void {
  const receipt = appendBusInbox({
    id: `fw-${postId}-${to}`.slice(0, 128),
    from: 'forum', to, priority: 'P2', ttl: over.ttl ?? 600_000,
    body: { type: 'forum.mention', channelId: 'goals', threadId: 'th-1', postId, excerpt: '@atlas ping' },
  }, { root: options.root, now: () => over.at ?? (options.now ?? Date.now)() });
  expect(receipt.status).toBe('posted');
}

describe('busWorkMineForumFromPosts', () => {
  it('lists the agent-owned open and overdue commitments and its open proposals', () => {
    const result = busWorkMineForumFromPosts([
      commitment({ status: 'open' }, { id: 'p-open' }),
      commitment({ status: 'overdue', summary: 'late one' }, { id: 'p-late' }),
      commitment({ status: 'done' }, { id: 'p-done' }),
      commitment({ status: 'reassigned' }, { id: 'p-moved' }),
      commitment({ owner: 'nova' }, { id: 'p-other' }),
      proposal({}, { id: 'p-prop', authorId: 'devin' }),
      proposal({ decision: 'accepted' }, { id: 'p-decided', authorId: 'devin' }),
      proposal({}, { id: 'p-prop-other', authorId: 'nova' }),
      post({ id: 'p-note', payload: { kind: 'note' } }),
    ], denotesDevin);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.matched).toBe(3);
    expect(result.items.map(item => item.postId)).toEqual(['p-open', 'p-late', 'p-prop']);
    expect(result.items[0]).toMatchObject({ kind: 'commitment', owner: 'devin', status: 'open',
      deadline: '2026-11-05', channelId: 'goals', jobIds: [], act: 'forum-commitment-done' });
    expect(result.items[1]).toMatchObject({ kind: 'commitment', act: 'forum-commitment-done' });
    // An open proposal awaits the board's decision — no agent-run verb
    // settles it, so it names no act rather than a reply that cannot land.
    expect(result.items[2]).toMatchObject({ kind: 'proposal', decision: 'open', authorId: 'devin' });
    expect(result.items[2]!.act).toBeUndefined();
    expect(result.skipped).toBe(0);
  });

  it('matches proposals on authorId and commitments on owner, never the reverse', () => {
    // A commitment authored by devin but owned by nova is nova's obligation.
    const owed = busWorkMineForumFromPosts([
      commitment({ owner: 'nova' }, { id: 'p-owed', authorId: 'devin' }),
    ], denotesDevin);
    expect(owed.status === 'ok' && owed.matched).toBe(0);
    // A proposal authored by nova is not devin's to decide.
    const authored = busWorkMineForumFromPosts([
      proposal({}, { id: 'p-auth', authorId: 'nova' }),
    ], denotesDevin);
    expect(authored.status === 'ok' && authored.matched).toBe(0);
  });

  it('filters by job citation, contains text and the createdAt window', () => {
    const jobs = busWorkMineForumFromPosts([
      commitment({ jobId: 'RQ-1' }, { id: 'p-job' }),
      commitment({ reassignedJobId: 'RQ-2' }, { id: 'p-reassigned' }),
      commitment({}, { id: 'p-plain' }),
      proposal({}, { id: 'p-prop' }),
    ], denotesDevin, { job: 'RQ-2' });
    expect(jobs.status === 'ok' && jobs.items.map(i => i.postId)).toEqual(['p-reassigned']);

    const needle = busWorkMineForumFromPosts([
      commitment({ summary: 'Ship the Forum Section' }, { id: 'p-hit' }),
      commitment({ summary: 'unrelated work' }, { id: 'p-miss' }),
      proposal({ title: 'forum search proposal' }, { id: 'p-title' }),
    ], denotesDevin, { contains: 'FORUM' });
    expect(needle.status === 'ok' && needle.items.map(i => i.postId)).toEqual(['p-hit', 'p-title']);

    const window = busWorkMineForumFromPosts([
      commitment({}, { id: 'p-old', createdAt: '2026-10-31T00:00:00.000Z' }),
      commitment({}, { id: 'p-mid', createdAt: T0 }),
      commitment({}, { id: 'p-new', createdAt: '2026-11-02T00:00:00.000Z' }),
    ], denotesDevin, { since: Date.parse(T0), before: Date.parse('2026-11-01T18:00:00.000Z') });
    expect(window.status === 'ok' && window.items.map(i => i.postId)).toEqual(['p-mid']);
  });

  it('matches a claim key through a resolved job citation', () => {
    const posts = [
      commitment({ jobId: 'RQ-KEY' }, { id: 'p-key' }),
      commitment({ reassignedJobId: 'RQ-KEY' }, { id: 'p-reassigned' }),
      commitment({ jobId: 'RQ-OTHER' }, { id: 'p-other' }),
      commitment({}, { id: 'p-plain' }),
      proposal({}, { id: 'p-prop', authorId: 'devin' }),
    ];
    const key = 'repo:a/b';
    const keyJobIds = new Set(['RQ-KEY']);
    const resolved = busWorkMineForumFromPosts(posts, denotesDevin, { key, keyJobIds });
    expect(resolved).toMatchObject({ status: 'ok', matched: 2,
      items: [{ postId: 'p-key' }, { postId: 'p-reassigned' }] });
    expect(busWorkMineForumFromPosts(posts, denotesDevin, { key }))
      .toMatchObject({ status: 'ok', matched: 0, items: [] });
    expect(busWorkMineForumFromPosts(posts, denotesDevin, { key, keyJobIds, repo: 'a/b' }))
      .toMatchObject({ status: 'ok', matched: 0, items: [] });
    expect(busWorkMineForumFromPosts(posts, denotesDevin)).toMatchObject({ status: 'ok', matched: 5 });
  });

  it('counts malformed pending posts as skipped and caps the listing', () => {
    const posts: ForumPost[] = [commitment({}, { id: 'p-ok' })];
    const broken = { ...commitment(), id: '', createdAt: 'not-a-date' } as ForumPost;
    const result = busWorkMineForumFromPosts([...posts, broken], denotesDevin);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.matched).toBe(1);
    expect(result.skipped).toBe(1);

    const many = Array.from({ length: 55 }, (_, i) => commitment({}, { id: `p-${i}` }));
    const capped = busWorkMineForumFromPosts(many, denotesDevin);
    expect(capped.status === 'ok' && capped.matched).toBe(55);
    expect(capped.status === 'ok' && capped.items.length).toBe(50);
    expect(capped.status === 'ok' && capped.truncated).toBe(true);
  });
});

describe('readBusWorkMineForum', () => {
  it('filters commitments by the claim keys of live feed jobs', async () => {
    const options = setup(Date.parse(T0));
    register(options, 'atlas', 'lead');
    expect(await announceWork({ from: 'lead', provider: 'claude', jobId: 'RQ-KEY', title: 'Keyed job',
      repo: 'a/b', claimKeys: ['path:a/b:src/**'], id: 'post-key', ttl: 10_000 }, options))
      .toMatchObject({ status: 'posted' });
    expect(await announceWork({ from: 'lead', provider: 'claude', jobId: 'RQ-OTHER', title: 'Other job',
      repo: 'a/b', claimKeys: ['queue:RQ-OTHER'], id: 'post-other' }, options))
      .toMatchObject({ status: 'posted' });
    const root = writeForum(scratch('bus-work-mine-forum-key-'), [
      commitment({ owner: 'atlas', jobId: 'RQ-KEY' }, { id: 'p-key' }),
      commitment({ owner: 'atlas', reassignedJobId: 'RQ-KEY' }, { id: 'p-reassigned' }),
      commitment({ owner: 'atlas', jobId: 'RQ-OTHER' }, { id: 'p-other' }),
      commitment({ owner: 'atlas', jobId: 'RQ-UNANNOUNCED' }, { id: 'p-unannounced' }),
      commitment({ owner: 'atlas' }, { id: 'p-plain' }),
      proposal({}, { id: 'p-prop', authorId: 'atlas' }),
      reviewRequest({ reviewer: 'atlas' }, { id: 'p-rr', threadId: 'th-rr' }),
      post({ id: 'p-men', threadId: 'th-men', body: '@atlas ping', payload: { kind: 'note' } }),
    ]);
    const filtered = { ...options, forum: { root }, key: 'repo:a/b' };
    const digest = await readBusWorkMineWithSeats('atlas', { ...filtered, includeSeats: false });
    expect(digest).toMatchObject({ status: 'ok', forum: { status: 'ok', matched: 2,
      items: [{ postId: 'p-key' }, { postId: 'p-reassigned' }] } });
    expect(await readBusWorkMineForum('atlas', { ...filtered, key: 'repo:z/z' }))
      .toMatchObject({ status: 'ok', matched: 0, items: [] });

    options.clock.now += 10_001;
    expect(await readBusWorkMineForum('atlas', filtered)).toMatchObject({ status: 'ok', matched: 0, items: [] });
    options.clock.now = Date.parse(T0);
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{');
    expect(await readBusWorkMineForum('atlas', filtered)).toMatchObject({ status: 'ok', matched: 0, items: [] });
  });

  it('reads the agent-owned pending posts from the forum store', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-store-'), [
      commitment({ owner: 'atlas', summary: 'atlas owes this' }, { id: 'p-atlas' }),
      commitment({ owner: 'devin' }, { id: 'p-devin' }),
      proposal({}, { id: 'p-prop', authorId: 'atlas' }),
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // `agent:atlas` labels resolve to the bare forum id `atlas`.
    expect(result.items.map(item => item.postId)).toEqual(['p-atlas', 'p-prop']);
  });

  it('reports a missing store as an honest empty section and an unreadable one as unavailable', async () => {
    const options = setup();
    register(options, 'atlas');
    const base = scratch('bus-work-mine-forum-empty-');
    const missing = await readBusWorkMineForum('atlas', { ...options, forum: { root: join(base, 'forum') } });
    expect(missing).toEqual({ status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 });

    const bad = join(base, 'bad');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'forum.json'), 'not json');
    const unreadable = await readBusWorkMineForum('atlas', { ...options, forum: { root: bad } });
    expect(unreadable.status).toBe('unavailable');
  });

  it('lists an unanswered review-request naming the agent as reviewer', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-rr-'), [
      reviewRequest({ subject: 'review the claim overlap fix', reviewer: 'atlas' }, { id: 'p-rr', authorId: 'devin', threadId: 'th-rr' }),
      reviewRequest({ reviewer: 'devin' }, { id: 'p-rr-other', authorId: 'nova', threadId: 'th-rr2' }),
      reviewRequest({ reviewer: 'atlas' }, { id: 'p-rr-answered', authorId: 'devin', threadId: 'th-rr3', createdAt: '2026-11-01T11:00:00.000Z' }),
      post({ id: 'p-reply', authorId: 'atlas', threadId: 'th-rr3', createdAt: '2026-11-01T11:30:00.000Z', payload: { kind: 'note' } }),
      post({ id: 'p-rr-other-reply', authorId: 'nova', threadId: 'th-rr2', createdAt: '2026-11-01T11:30:00.000Z', payload: { kind: 'note' } }),
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // p-rr names atlas and is unanswered; p-rr-other names devin (not atlas);
    // p-rr-answered was answered by atlas's later post in th-rr3; the
    // th-rr2 reply is nova's, which cannot settle a request for devin.
    expect(result.items.map(item => item.postId)).toEqual(['p-rr']);
    expect(result.items[0]).toMatchObject({ kind: 'review-request', text: 'review the claim overlap fix',
      authorId: 'devin', jobIds: [], act: 'forum-reply' });
    expect(result.items[0]?.owner).toBeUndefined();
    expect(result.items[0]?.decision).toBeUndefined();
    expect(result.matched).toBe(1);
  });

  it('keeps a review-request pending until the agent posts in its thread, and merges store order', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-rr2-'), [
      commitment({ owner: 'atlas', summary: 'first' }, { id: 'p-c1', createdAt: '2026-11-01T10:00:00.000Z' }),
      reviewRequest({ reviewer: 'atlas' }, { id: 'p-r1', authorId: 'devin', threadId: 'th-1', createdAt: '2026-11-01T11:00:00.000Z' }),
      commitment({ owner: 'atlas', summary: 'second' }, { id: 'p-c2', createdAt: '2026-11-01T12:00:00.000Z' }),
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.matched).toBe(3);
    expect(result.items.map(item => item.postId)).toEqual(['p-c1', 'p-r1', 'p-c2']);
    expect(result.items.map(item => item.kind)).toEqual(['commitment', 'review-request', 'commitment']);

    // An agent reply later in the same thread settles only that request.
    const answered = writeForum(scratch('bus-work-mine-forum-rr3-'), [
      reviewRequest({ reviewer: 'atlas' }, { id: 'p-r1', authorId: 'devin', threadId: 'th-1', createdAt: '2026-11-01T11:00:00.000Z' }),
      post({ id: 'p-reply', authorId: 'atlas', threadId: 'th-1', createdAt: '2026-11-01T11:30:00.000Z', payload: { kind: 'note' } }),
      reviewRequest({ reviewer: 'atlas' }, { id: 'p-r2', authorId: 'devin', threadId: 'th-2', createdAt: '2026-11-01T12:00:00.000Z' }),
    ]);
    const settled = await readBusWorkMineForum('atlas', { ...options, forum: { root: answered } });
    expect(settled.status === 'ok' && settled.items.map(item => item.postId)).toEqual(['p-r2']);
  });

  it('filters review-requests on contains and never on job', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-rr4-'), [
      reviewRequest({ subject: 'Review the OVERLAP fix', reviewer: 'atlas' }, { id: 'p-hit', threadId: 'th-1' }),
      reviewRequest({ subject: 'unrelated docs', reviewer: 'atlas' }, { id: 'p-miss', threadId: 'th-2' }),
      commitment({ owner: 'atlas', jobId: 'RQ-9' }, { id: 'p-job' }),
    ]);
    const contains = await readBusWorkMineForum('atlas', { ...options, forum: { root }, contains: 'overlap' });
    expect(contains.status === 'ok' && contains.items.map(item => item.postId)).toEqual(['p-hit']);
    const job = await readBusWorkMineForum('atlas', { ...options, forum: { root }, job: 'RQ-9' });
    expect(job.status === 'ok' && job.items.map(item => item.postId)).toEqual(['p-job']);
  });

  it('lists an unanswered body-mention for the agent and settles it on a later agent post', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-men-'), [
      post({ id: 'p-men', authorId: 'devin', threadId: 'th-1', body: '@atlas can you check the overlap fix?', payload: { kind: 'note' } }),
      post({ id: 'p-other', authorId: 'nova', threadId: 'th-2', body: '@devin fyi only', payload: { kind: 'note' } }),
      post({ id: 'p-answered', authorId: 'devin', threadId: 'th-3', createdAt: '2026-11-01T10:00:00.000Z', body: '@atlas thoughts?', payload: { kind: 'note' } }),
      post({ id: 'p-reply', authorId: 'atlas', threadId: 'th-3', createdAt: '2026-11-01T10:30:00.000Z', body: 'on it', payload: { kind: 'note' } }),
      post({ id: 'p-self', authorId: 'atlas', threadId: 'th-4', body: '@atlas note to self', payload: { kind: 'note' } }),
      post({ id: 'p-nobody', authorId: 'nova', threadId: 'th-5', body: 'no mentions here', payload: { kind: 'note' } }),
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // p-men mentions atlas unanswered; p-other names devin; p-answered was
    // settled by atlas's later th-3 post; p-self is the agent's own post
    // (self-mentions never list); p-nobody mentions nobody.
    expect(result.items.map(item => item.postId)).toEqual(['p-men']);
    expect(result.items[0]).toMatchObject({ kind: 'mention', text: '@atlas can you check the overlap fix?',
      authorId: 'devin', jobIds: [], act: 'forum-reply' });
    expect(result.items[0]?.owner).toBeUndefined();
    expect(result.items[0]?.decision).toBeUndefined();
    expect(result.matched).toBe(1);
    expect(result.skipped).toBe(0);
  });

  it('dedupes a mention post another scan already emits to the more specific kind', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-mend-'), [
      // An open commitment atlas owns whose body also @-mentions atlas:
      // one item, the commitment kind — never a second mention row.
      commitment({ owner: 'atlas', summary: 'ship it @atlas' }, { id: 'p-both', body: 'ship it @atlas' }),
      // A review-request for atlas whose body mentions atlas: the
      // review-request kind wins.
      reviewRequest({ reviewer: 'atlas', subject: 'review @atlas please' }, { id: 'p-rr-men', authorId: 'devin', threadId: 'th-rr', body: 'review @atlas please' }),
      // A commitment owned by devin whose body mentions atlas: atlas owes
      // the mention even though the commitment is devin's.
      commitment({ owner: 'devin', summary: 'devin work' }, { id: 'p-devin-men', authorId: 'devin', threadId: 'th-x', body: '@atlas heads up on this one' }),
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.items.map(item => item.postId)).toEqual(['p-both', 'p-rr-men', 'p-devin-men']);
    expect(result.items.map(item => item.kind)).toEqual(['commitment', 'review-request', 'mention']);
    expect(result.matched).toBe(3);
  });

  it('filters mentions on contains and the createdAt window, and never on job', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-menf-'), [
      post({ id: 'p-hit', authorId: 'devin', threadId: 'th-1', body: '@atlas review the OVERLAP fix', payload: { kind: 'note' } }),
      post({ id: 'p-miss', authorId: 'devin', threadId: 'th-2', body: '@atlas unrelated note', payload: { kind: 'note' } }),
      post({ id: 'p-old', authorId: 'devin', threadId: 'th-3', createdAt: '2026-10-31T00:00:00.000Z', body: '@atlas old ask', payload: { kind: 'note' } }),
      commitment({ owner: 'atlas', jobId: 'RQ-9' }, { id: 'p-job' }),
    ]);
    const contains = await readBusWorkMineForum('atlas', { ...options, forum: { root }, contains: 'overlap' });
    expect(contains.status === 'ok' && contains.items.map(item => item.postId)).toEqual(['p-hit']);
    const window = await readBusWorkMineForum('atlas', { ...options, forum: { root }, since: Date.parse(T0) });
    expect(window.status === 'ok' && window.items.map(item => item.postId)).toEqual(['p-hit', 'p-miss', 'p-job']);
    const job = await readBusWorkMineForum('atlas', { ...options, forum: { root }, job: 'RQ-9' });
    expect(job.status === 'ok' && job.items.map(item => item.postId)).toEqual(['p-job']);
  });

  it('counts a malformed mention post as skipped once, never twice across scans', async () => {
    const options = setup();
    register(options, 'atlas');
    // A note-kind post mentioning atlas whose createdAt cannot parse: only
    // the mention scan could classify it, so it counts skipped once.
    const noteBad = { ...post({ id: 'p-note-bad', authorId: 'devin', body: '@atlas ping', payload: { kind: 'note' } }), createdAt: 'not-a-date' } as ForumPost;
    // An open commitment atlas owns (pending-cut row) whose body mentions
    // atlas and whose createdAt cannot parse: the pending scan owns its
    // malformed classification — the mention scan must not recount it.
    const commitmentBad = { ...commitment({ owner: 'atlas', summary: 'x @atlas' }, { id: 'p-c-bad', body: 'x @atlas' }), createdAt: 'not-a-date' } as ForumPost;
    const root = writeForum(scratch('bus-work-mine-forum-mensk-'), [noteBad, commitmentBad]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.matched).toBe(0);
    expect(result.items).toEqual([]);
    expect(result.skipped).toBe(2);
  });

  it('never lists a review-request or mention whose id no act command could carry', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-badid-'), [
      reviewRequest({ reviewer: 'atlas', subject: 'valid ask' }, { id: 'p-rr-ok', authorId: 'devin', threadId: 'th-ok' }),
      // An id no act command could carry is pendingForumPosts' skip, never
      // this section's emit — the same gate the unified inbox's cuts apply.
      reviewRequest({ reviewer: 'atlas' }, { id: 'has space', authorId: 'devin', threadId: 'th-bad' }),
      // The same act-unsafe id with unreadable fields: the pending cut owns
      // the row's one skip — the scans must not recount it.
      reviewRequest({ reviewer: 'atlas' }, { id: 'bad id', createdAt: 'not-a-date', threadId: 'th-bad2' }),
      // A mention post with an act-unsafe id never lists either.
      post({ id: 'also bad!', authorId: 'devin', threadId: 'th-men', body: '@atlas ping', payload: { kind: 'note' } }),
      // Nor does a mention post whose payload is not an object — the
      // pending cut counts that row skipped, the mention scan refuses it.
      { ...post({ id: 'p-null', authorId: 'devin', threadId: 'th-null', body: '@atlas ping', payload: { kind: 'note' } }), payload: null } as unknown as ForumPost,
    ]);
    const result = await readBusWorkMineForum('atlas', { ...options, forum: { root } });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.items.map(item => item.postId)).toEqual(['p-rr-ok']);
    expect(result.matched).toBe(1);
    // Four stored rows the pending cut cannot classify — one skip each,
    // never an item and never a second count from the review-request or
    // mention scans.
    expect(result.skipped).toBe(4);
  });
});

describe('forum mention live-wake hand-off', () => {
  it('yields a mention to its live wake in the inbox, and takes over when the wake lapses', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-wake-'), [
      post({ id: 'p-men', authorId: 'devin', threadId: 'th-1', body: '@atlas can you check?', payload: { kind: 'note' } }),
    ]);
    const withForum = { ...options, forum: { root } };
    postMentionWake(withForum, 'p-men', 'atlas');

    // While the wake is live the durable mention item yields — the digest's
    // inbox section carries the same ask as mail instead.
    const live = await readBusWorkMineForum('atlas', withForum);
    expect(live.status).toBe('ok');
    if (live.status !== 'ok') throw new Error('unreachable');
    expect(live.matched).toBe(0);
    expect(live.items).toEqual([]);

    const digest = await readBusWorkMineWithSeats('atlas', { ...withForum, includeSeats: false });
    expect(digest.status).toBe('ok');
    if (digest.status !== 'ok') throw new Error('unreachable');
    expect(digest.forum?.status === 'ok' && digest.forum.matched).toBe(0);
    expect(digest.inbox.status).toBe('ok');
    if (digest.inbox.status !== 'ok') throw new Error('unreachable');
    expect(digest.inbox.messages.some(message => message.from === 'forum' && message.summary.includes('forum.mention'))).toBe(true);

    // Once the wake TTL lapses the durable item is the ask's only
    // representation again — unknown stays pending, never lost.
    options.clock.now += 700_000;
    const lapsed = await readBusWorkMineForum('atlas', withForum);
    expect(lapsed.status).toBe('ok');
    if (lapsed.status !== 'ok') throw new Error('unreachable');
    expect(lapsed.items.map(item => item.postId)).toEqual(['p-men']);
    expect(lapsed.items[0]?.kind).toBe('mention');
  });

  it('never suppresses on a wake addressed to another agent or another post', async () => {
    const options = setup();
    register(options, 'atlas', 'devin');
    const root = writeForum(scratch('bus-work-mine-forum-wake2-'), [
      post({ id: 'p-men', authorId: 'nova', threadId: 'th-1', body: '@atlas ping', payload: { kind: 'note' } }),
    ]);
    const withForum = { ...options, forum: { root } };
    // A live wake for the same post but addressed to devin is devin's mail,
    // never atlas's — atlas's durable mention stays.
    postMentionWake(withForum, 'p-men', 'devin');
    // A wake addressed to atlas but citing a different post suppresses
    // nothing here either.
    postMentionWake(withForum, 'p-other', 'atlas');
    const result = await readBusWorkMineForum('atlas', withForum);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.items.map(item => item.postId)).toEqual(['p-men']);
    expect(result.items[0]?.kind).toBe('mention');
  });

  it('keeps the durable item under any filter and for non-mention kinds', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-wake3-'), [
      post({ id: 'p-men', authorId: 'devin', threadId: 'th-1', body: '@atlas check the OVERLAP fix', payload: { kind: 'note' } }),
      reviewRequest({ reviewer: 'atlas', subject: 'review the plan' }, { id: 'p-rr', authorId: 'devin', threadId: 'th-2' }),
    ]);
    const withForum = { ...options, forum: { root } };
    postMentionWake(withForum, 'p-men', 'atlas');
    postMentionWake(withForum, 'p-rr', 'atlas');

    // A filtered read cannot prove the wake survives the inbox page's own
    // filters, so the durable items stay whole — mention and
    // review-request alike (the unified inbox never suppresses the
    // structured kinds either).
    const filtered = await readBusWorkMineForum('atlas', { ...withForum, contains: 'overlap' });
    expect(filtered.status === 'ok' && filtered.items.map(item => item.postId)).toEqual(['p-men']);

    const unfiltered = await readBusWorkMineForum('atlas', withForum);
    expect(unfiltered.status).toBe('ok');
    if (unfiltered.status !== 'ok') throw new Error('unreachable');
    // The mention yields to its live wake; the review-request — the
    // structured ask — keeps listing like the unified inbox's
    // forum-review-request item does beside its bus-mention wake.
    expect(unfiltered.items.map(item => item.postId)).toEqual(['p-rr']);
    expect(unfiltered.items[0]?.kind).toBe('review-request');
  });

  it('never suppresses for an agent the wake cannot resolve to', async () => {
    const options = setup();
    // No registration: the ref is a literal forum id only — the inbox
    // section reports unknown-agent, so no wake can be proven to land
    // there and the durable mention stays.
    const root = writeForum(scratch('bus-work-mine-forum-wake4-'), [
      post({ id: 'p-men', authorId: 'devin', threadId: 'th-1', body: '@atlas ping', payload: { kind: 'note' } }),
    ]);
    const withForum = { ...options, forum: { root } };
    postMentionWake(withForum, 'p-men', 'atlas');
    const result = await readBusWorkMineForum('atlas', withForum);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.items.map(item => item.postId)).toEqual(['p-men']);
    expect(result.items[0]?.kind).toBe('mention');
  });
});

describe('work mine forum section', () => {
  it('rides the async digest and survives includeSeats:false', async () => {
    const options = setup();
    register(options, 'atlas');
    const root = writeForum(scratch('bus-work-mine-forum-digest-'), [commitment({ owner: 'atlas' }, { id: 'p-atlas' })]);
    const withForum = { ...options, forum: { root } };

    const sync = readBusWorkMine('atlas', withForum);
    expect(sync.status).toBe('ok');
    if (sync.status !== 'ok') throw new Error('unreachable');
    expect(sync.forum).toBeUndefined();

    const full = await readBusWorkMineWithSeats('atlas', { ...withForum, includeSeats: false });
    expect(full.status).toBe('ok');
    if (full.status !== 'ok') throw new Error('unreachable');
    expect(full.seats).toBeUndefined();
    expect(full.forum).toMatchObject({ status: 'ok', matched: 1 });
    expect(full.forum?.status === 'ok' && full.forum.items[0]?.postId).toBe('p-atlas');
  });
});
