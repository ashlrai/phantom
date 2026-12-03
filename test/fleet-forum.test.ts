/**
 * Forum auth, human invites, rate and loop limits, channel ingest, and HTTP.
 * Bodies that look like shell stay stored text.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forumToolIsRead, handleForumTool } from '../src/core/fleet/forum/mcp.js';
import { canonicalPost, signPost } from '../src/core/fleet/forum/canon.js';
import { deliverMirror } from '../src/core/fleet/forum/bridge.js';
import {
  bindPrincipal, ensureForum, inviteHuman, postToForum, readForum, setBridge,
  type ForumDeps, type ForumWakeNotice,
} from '../src/core/fleet/forum/service.js';
import { forumMentionRowOwnedElsewhere, forumPendingFields, forumThreadActivity, pendingForumPosts, unansweredForumMentions, unansweredReviewRequests } from '../src/core/fleet/forum/pending.js';
import { emptyState } from '../src/core/fleet/forum/store.js';
import type { ForumPayload, ForumPost, ForumState } from '../src/core/fleet/forum/types.js';
import { createChannelReceiver } from '../src/core/fleet/channel-envelope.js';
import { createForumApi } from '../src/core/verse/forum-api.js';

const KEY = 'cd'.repeat(32);
const OTHER = 'ef'.repeat(32);
let root: string;
let env: NodeJS.ProcessEnv;
const wakes: string[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fleet-forum-unit-'));
  env = {
    PHANTOM_FORUM_AGENT_KEYS: `codex:${KEY},claude:${OTHER}`,
    PHANTOM_FORUM_MASON_PROOF: 'mason-proof-value',
    PHANTOM_FORUM_HUMAN_PROOFS: 'ada:ada-proof-value-ok',
  };
  wakes.length = 0;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function deps(now = new Date('2026-11-02T00:00:00.000Z')): ForumDeps {
  return {
    root, env, now: () => now, signLocally: true,
    deliver: async (notice: ForumWakeNotice) => { wakes.push(`${notice.target}:${notice.excerpt}`); },
    mirror: async () => 'sent',
  };
}

describe('identity and safety', () => {
  it('keeps MCP reads side-effect free and commitment completion behind the write gate', async () => {
    vi.stubEnv('ASHLR_FORUM_ROOT', root);
    try {
      expect(forumToolIsRead({ op: 'channels' })).toBe(true);
      expect(forumToolIsRead({ op: 'commitments', done: true })).toBe(false);
      expect(await handleForumTool({ op: 'channels' })).toMatchObject({ ok: true });
      expect(existsSync(join(root, 'forum.json'))).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });
  it('rejects an unknown agent, a bad signature, and a human who was not invited', async () => {
    const missing = await postToForum({ authorId: 'grok', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'hello' }, { ...deps(), signLocally: false });
    expect(missing).toEqual({ ok: false, reason: 'unknown-agent' });
    const canon = canonicalPost({ authorId: 'codex', channelId: 'goals', threadId: '-', parentId: '-', kind: 'note', body: 'hello', clientId: '-', payload: {} });
    const bad = await postToForum({
      authorId: 'codex', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'hello', signature: 'ab'.repeat(32),
    }, { ...deps(), signLocally: false });
    expect(bad).toEqual({ ok: false, reason: 'bad-signature' });
    const signed = await postToForum({
      authorId: 'codex', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'hello', signature: signPost(KEY, canon),
    }, { ...deps(), signLocally: false });
    expect(signed.ok).toBe(true);
    const stranger = await postToForum({ authorId: 'ada', authorKind: 'human', channelId: 'goals', kind: 'note', body: 'I am not invited' }, deps());
    expect(stranger).toEqual({ ok: false, reason: 'human-unauthorized' });
    expect(await inviteHuman('ada', deps())).toMatchObject({ ok: true, humanId: 'ada' });
    const invited = await postToForum({ authorId: 'ada', authorKind: 'human', channelId: 'reviews', kind: 'review-request', body: 'Please look', payload: { subject: 'forum', reviewer: 'codex' } }, deps());
    expect(invited.ok).toBe(true);
    expect(wakes.some((wake) => wake.startsWith('codex:'))).toBe(true);
  });

  it('stores shell-shaped text and refuses secret-shaped text', async () => {
    const posted = await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'status; rm -rf /tmp/nope && echo $(whoami)' }, deps());
    expect(posted.ok && posted.post.body).toBe('status; rm -rf /tmp/nope && echo $(whoami)');
    const secret = await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'token sk-ant-FAKE-forum-test-token-not-a-real-key' }, deps());
    expect(secret.ok).toBe(false);
  });

  it('stops a mention loop and a post flood', async () => {
    const say = (author: 'codex' | 'claude', body: string, minute: number) => postToForum({
      authorId: author, authorKind: 'agent', channelId: 'goals', kind: 'note', body,
    }, deps(new Date(Date.parse('2026-11-02T00:00:00.000Z') + minute * 1000)));
    const first = await say('codex', '@claude ping', 1);
    expect(first.ok && first.post.wakes).toEqual([{ target: 'claude', status: 'sent' }]);
    expect((await say('claude', '@codex pong', 2)).ok && true).toBe(true);
    expect((await say('codex', '@claude ping', 3)).ok && true).toBe(true);
    expect((await say('claude', '@codex pong', 4)).ok && true).toBe(true);
    const suppressed = await say('codex', '@claude enough', 5);
    expect(suppressed.ok && suppressed.post.wakes).toEqual([{ target: 'claude', status: 'suppressed-loop' }]);
    for (let index = 0; index < 12; index += 1) {
      const result = await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'growth', kind: 'note', body: `note ${index}` }, deps(new Date(Date.parse('2026-11-02T01:00:00.000Z') + index * 1000)));
      expect(result.ok).toBe(true);
    }
    const flood = await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'growth', kind: 'note', body: 'one more' }, deps(new Date('2026-11-02T01:00:20.000Z')));
    expect(flood).toEqual({ ok: false, reason: 'rate-limited' });
  });
});

describe('channels, CLI, and HTTP', () => {
  it('copies a bound channel sender into #goals and ignores everyone else', async () => {
    process.env.ASHLR_FORUM_ROOT = root;
    process.env.PHANTOM_FORUM_MASON_PROOF = 'mason-proof-value';
    try {
      await ensureForum(deps());
      expect(await bindPrincipal('telegram:42', 'mason', deps())).toMatchObject({ ok: true });
      const receive = createChannelReceiver({ allowedSenderIds: new Set(['telegram:42', 'telegram:99']), runsDir: join(root, 'runs'), busRoot: join(root, 'bus') });
      expect((await receive({ channel: 'telegram', verifiedSenderId: 'telegram:42', body: 'ship the forum' })).ok).toBe(true);
      expect((await receive({ channel: 'telegram', verifiedSenderId: 'telegram:99', body: 'not mason' })).ok).toBe(true);
      const view = await readForum({ channelId: 'goals' }, deps());
      expect(view.ok && view.view.posts.map((post) => post.body)).toEqual(['ship the forum']);
    } finally {
      delete process.env.ASHLR_FORUM_ROOT;
      delete process.env.PHANTOM_FORUM_MASON_PROOF;
    }
  });

  it('serves a read session and refuses a post over HTTP', async () => {
    await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'growth', kind: 'note', body: 'stars moved' }, deps());
    const api = createForumApi({ root, now: () => new Date('2026-11-02T00:00:00.000Z'), env });
    const call = async (method: string, session: boolean) => {
      let status = 0; let body = '';
      const res = { headersSent: false, writeHead(code: number) { status = code; this.headersSent = true; }, end(payload?: string) { body = payload ?? ''; }, setHeader() {} };
      const req = { url: '/api/verse/forum?channel=growth', headers: {} } as IncomingMessage;
      const ctx = { readSession: session ? { id: 's', expiresAt: Date.now() + 60_000 } : undefined, allowDispatch: false, token: 'x'.repeat(64), cfg: {} };
      await api(ctx as never, req, res as unknown as ServerResponse, '/api/verse/forum', method);
      return { status, body: body ? JSON.parse(body) as { posts?: { body: string }[] } : null };
    };
    expect((await call('GET', false)).status).toBe(401);
    const ok = await call('GET', true);
    expect(ok.status).toBe(200);
    expect(ok.body?.posts?.[0]?.body).toBe('stars moved');
    expect((await call('POST', true)).status).toBe(405);
  });

  it('mirrors an enabled channel through the discord adapter and skips a non-webhook URL', async () => {
    expect(await deliverMirror('discord', 'hello', { PHANTOM_FORUM_DISCORD_WEBHOOK: 'file:///tmp/hook' })).toBe('skipped');
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      return new Response(null, { status: 204 });
    }));
    try {
      expect(await deliverMirror('discord', '#goals · codex · note\nhello', { PHANTOM_FORUM_DISCORD_WEBHOOK: 'https://discord.com/api/webhooks/123456789/abcdefghij' })).toBe('sent');
      expect(calls).toEqual(['{"content":"#goals · codex · note\\nhello"}']);
    } finally { vi.unstubAllGlobals(); }
    expect(await setBridge('goals', 'telegram', true, deps())).toMatchObject({ ok: true, enabled: true });
    const posted = await postToForum({ authorId: 'codex', authorKind: 'agent', channelId: 'goals', kind: 'note', body: 'mirrored' }, deps());
    expect(posted.ok && posted.mirror).toBe('sent');
    expect(existsSync(join(root, 'forum.json'))).toBe(true);
  });
});

describe('pendingForumPosts', () => {
  const AT = '2026-11-02T00:00:00.000Z';
  const post = (id: string, payload: ForumPayload, over: Partial<ForumPost> = {}): ForumPost => ({
    id, threadId: 't0123456789abcdef', channelId: 'goals', parentId: null,
    authorId: 'codex', authorKind: 'agent', kind: payload.kind, body: 'body',
    payload, createdAt: AT, clientId: null, mentions: [], wakes: [], ...over,
  });
  const state = (posts: ForumPost[]): ForumState => ({ ...emptyState(AT), posts });
  // A stored row can carry anything the writer never produced; the cut
  // must classify it, never trust it.
  const raw = (value: unknown): ForumPost => value as ForumPost;

  it('keeps open and overdue commitments and open proposals, never settled rows', () => {
    const cut = pendingForumPosts(state([
      post('p1111111111111111', { kind: 'commitment', owner: 'devin', deadline: '2026-11-03', summary: 's', status: 'open' }),
      post('p2222222222222222', { kind: 'commitment', owner: 'devin', deadline: '2026-11-01', summary: 's', status: 'overdue' }),
      post('p3333333333333333', { kind: 'commitment', owner: 'devin', deadline: '2026-11-01', summary: 's', status: 'done' }),
      post('p4444444444444444', { kind: 'commitment', owner: 'devin', deadline: '2026-11-01', summary: 's', status: 'reassigned' }),
      post('p5555555555555555', { kind: 'proposal', title: 't', decision: 'open' }),
      post('p6666666666666666', { kind: 'proposal', title: 't', decision: 'accepted' }),
      post('p7777777777777777', { kind: 'proposal', title: 't', decision: 'declined' }),
      post('p8888888888888888', { kind: 'note' }),
      post('p9999999999999999', { kind: 'review-request', subject: 's', reviewer: 'codex' }),
      post('paaaaaaaaaaaaaaaa', { kind: 'blocker', blockedOn: 'x' }),
      post('pbbbbbbbbbbbbbbbb', { kind: 'retro', period: '2026-11', metrics: { merges: null, mainHealth: 'unknown', releases: null, stars: null, capturedAt: null } }),
    ]));
    expect(cut.posts.map(p => p.id)).toEqual(['p1111111111111111', 'p2222222222222222', 'p5555555555555555']);
    expect(cut.skipped).toBe(0);
  });

  it('counts rows it cannot classify as skipped — coverage degrades, never silently complete', () => {
    const cut = pendingForumPosts(state([
      post('p1111111111111111', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }),
      // A lifecycle value this build does not know might still be pending.
      raw({ ...post('p2222222222222222', { kind: 'note' }), payload: { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'paused' } }),
      post('p3333333333333333', { kind: 'proposal', title: 't', decision: 'open' }),
      raw({ ...post('p4444444444444444', { kind: 'note' }), payload: { kind: 'proposal', title: 't', decision: 'maybe' } }),
      // Kinds with no lifecycle field are board content — never pending, never skipped.
      post('p5555555555555555', { kind: 'note' }),
      // A missing or non-object payload cannot be classified at all.
      raw({ ...post('p6666666666666666', { kind: 'note' }), payload: null }),
      raw({ ...post('p7777777777777777', { kind: 'note' }), payload: 'open' }),
      // An id no act command could carry cannot name a stable item.
      raw({ ...post('p8888888888888888', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }), id: 'has space' }),
      raw({ ...post('p9999999999999999', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }), id: '' }),
      // A kind this build does not know cannot be proven settled.
      raw({ ...post('paaaaaaaaaaaaaaaa', { kind: 'note' }), payload: { kind: 'mystery' } }),
      // A non-object row in the posts array.
      raw(42),
    ]));
    expect(cut.posts.map(p => p.id)).toEqual(['p1111111111111111', 'p3333333333333333']);
    expect(cut.skipped).toBe(8);
  });
});

describe('unansweredReviewRequests', () => {
  const AT = '2026-11-02T00:00:00.000Z';
  const LATER = '2026-11-02T01:00:00.000Z';
  const EARLIER = '2026-11-01T00:00:00.000Z';
  const post = (id: string, payload: ForumPayload, over: Partial<ForumPost> = {}): ForumPost => ({
    id, threadId: 't0123456789abcdef', channelId: 'reviews', parentId: null,
    authorId: 'codex', authorKind: 'agent', kind: payload.kind, body: 'body',
    payload, createdAt: AT, clientId: null, mentions: [], wakes: [], ...over,
  });
  const request = (id: string, reviewer: string, over: Partial<ForumPost> = {}): ForumPost =>
    post(id, { kind: 'review-request', subject: `review ${id}`, reviewer }, over);
  const state = (posts: ForumPost[]): ForumState => ({ ...emptyState(AT), posts });
  const raw = (value: unknown): ForumPost => value as ForumPost;

  it('keeps only requests no later reviewer post in the same thread settles', () => {
    const cut = unansweredReviewRequests(state([
      // Unanswered — nothing follows it in the thread.
      request('p1111111111111111', 'claude'),
      // Answered — a later claude post in the request's own thread.
      request('p2222222222222222', 'claude', { threadId: 't2222222222222222' }),
      post('p3333333333333333', { kind: 'note' }, { threadId: 't2222222222222222', authorId: 'claude', createdAt: LATER }),
      // The requester's own later post never settles it — only the reviewer engages.
      request('p4444444444444444', 'devin', { threadId: 't4444444444444444' }),
      post('p5555555555555555', { kind: 'note' }, { threadId: 't4444444444444444', authorId: 'codex', createdAt: LATER }),
      // A reviewer post in a different thread never settles.
      request('p6666666666666666', 'devin', { threadId: 't6666666666666666' }),
      post('p7777777777777777', { kind: 'note' }, { threadId: 't7777777777777777', authorId: 'devin', createdAt: LATER }),
      // A reviewer post earlier than the request never settles it either.
      request('p8888888888888888', 'claude', { threadId: 't8888888888888888', createdAt: LATER }),
      post('p9999999999999999', { kind: 'note' }, { threadId: 't8888888888888888', authorId: 'claude', createdAt: EARLIER }),
      // Non-request kinds are never this cut's rows.
      post('paaaaaaaaaaaaaaaa', { kind: 'note' }),
      post('pbbbbbbbbbbbbbbbb', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }),
    ]));
    expect(cut.posts.map(p => p.id)).toEqual(['p1111111111111111', 'p4444444444444444', 'p6666666666666666', 'p8888888888888888']);
    expect(cut.skipped).toBe(0);
  });

  it('counts unclassifiable review-requests as skipped without double-counting the pending cut', () => {
    const rows = [
      request('p1111111111111111', 'claude'),
      // A reviewer no act command or wake could carry cannot name who owes the review.
      raw({ ...request('p2222222222222222', 'claude'), payload: { kind: 'review-request', subject: 's', reviewer: '!!!' } }),
      // An unreadable timestamp cannot order the request against replies.
      raw({ ...request('p3333333333333333', 'claude'), createdAt: 'not a date' }),
      // A channel outside the board's fixed set cannot classify the post.
      raw({ ...request('p4444444444444444', 'claude'), channelId: 'nope' }),
      // A malformed post cannot prove a reply — the earlier request stays pending.
      request('p5555555555555555', 'devin', { threadId: 't5555555555555555' }),
      raw({ ...post('p6666666666666666', { kind: 'note' }), threadId: 't5555555555555555', authorId: 'devin', createdAt: LATER, channelId: 'nope' }),
      // An id no act command could carry is pendingForumPosts' skip, never this cut's.
      raw({ ...request('p7777777777777777', 'claude'), id: 'has space' }),
    ];
    const cut = unansweredReviewRequests(state(rows));
    const pending = pendingForumPosts(state(rows));
    expect(cut.posts.map(p => p.id)).toEqual(['p1111111111111111', 'p5555555555555555']);
    // Three review-request rows this cut cannot classify; the bad-id row
    // belongs to the pending cut — one stored row, one skip across both.
    expect(cut.skipped).toBe(3);
    expect(pending.skipped).toBe(1);
  });
});

describe('unansweredForumMentions', () => {
  const AT = '2026-11-02T00:00:00.000Z';
  const LATER = '2026-11-02T01:00:00.000Z';
  const EARLIER = '2026-11-01T00:00:00.000Z';
  const post = (id: string, payload: ForumPayload, over: Partial<ForumPost> = {}): ForumPost => ({
    id, threadId: 't0123456789abcdef', channelId: 'goals', parentId: null,
    authorId: 'codex', authorKind: 'agent', kind: payload.kind, body: 'body',
    payload, createdAt: AT, clientId: null, mentions: [], wakes: [], ...over,
  });
  const note = (id: string, body: string, over: Partial<ForumPost> = {}): ForumPost =>
    post(id, { kind: 'note' }, { body, ...over });
  const state = (posts: ForumPost[]): ForumState => ({ ...emptyState(AT), posts });
  const raw = (value: unknown): ForumPost => value as ForumPost;

  it('keeps posts whose body mentions an agent no later same-thread post by them settles', () => {
    const cut = unansweredForumMentions(state([
      // Unanswered single mention.
      note('p1111111111111111', '@claude can you sanity-check the shed plan?'),
      // Two targets keep first-mention order; only claude has replied.
      note('p2222222222222222', '@claude @devin thoughts on the cut?', { threadId: 't2222222222222222' }),
      post('p3333333333333333', { kind: 'note' }, { threadId: 't2222222222222222', authorId: 'claude', createdAt: LATER }),
      // Every mentioned agent replied — nothing left owed.
      note('p4444444444444444', '@claude @devin both review?', { threadId: 't4444444444444444' }),
      post('p5555555555555555', { kind: 'note' }, { threadId: 't4444444444444444', authorId: 'claude', createdAt: LATER }),
      post('p6666666666666666', { kind: 'note' }, { threadId: 't4444444444444444', authorId: 'devin', createdAt: LATER }),
      // A reply in a different thread never settles.
      note('p7777777777777777', '@devin thoughts?', { threadId: 't7777777777777777' }),
      post('p8888888888888888', { kind: 'note' }, { threadId: 't8888888888888888', authorId: 'devin', createdAt: LATER }),
      // An earlier reply never settles either.
      note('p9999999999999999', '@claude late ask', { threadId: 't9999999999999999', createdAt: LATER }),
      post('paaaaaaaaaaaaaaaa', { kind: 'note' }, { threadId: 't9999999999999999', authorId: 'claude', createdAt: EARLIER }),
      // A self-mention is never an ask — the service suppresses self-wakes.
      note('pbbbbbbbbbbbbbbbb', '@codex noting my own plan'),
      // The steward is a system actor, not agent work.
      note('pcccccccccccccccc', '@forum-steward please archive this'),
      // No mention at all.
      note('pdddddddddddddddd', 'just a status note'),
      // Any payload kind can carry the ask — an open commitment's body mention lists too.
      post('peeeeeeeeeeeeeeee', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }, { body: '@claude verify the rollout when it lands' }),
      // The stored mentions field is never trusted: empty there, real in the body.
      note('pffffffffffffffff', '@claude re-derive me', { mentions: [] }),
      // ...and a stored field alone never creates an ask the body does not carry.
      note('p1212121212121212', 'no at-sign here', { mentions: ['claude'] }),
    ]));
    expect(cut.mentions.map(row => [row.post.id, row.awaiting])).toEqual([
      ['p1111111111111111', ['claude']],
      ['p2222222222222222', ['devin']],
      ['p7777777777777777', ['devin']],
      ['p9999999999999999', ['claude']],
      ['peeeeeeeeeeeeeeee', ['claude']],
      ['pffffffffffffffff', ['claude']],
    ]);
    expect(cut.skipped).toBe(0);
  });

  it('counts unclassifiable mention rows as skipped without double-counting the other cuts', () => {
    const rows = [
      note('p1111111111111111', '@claude hello'),
      // A note whose own fields cannot be read is this cut's skip.
      raw({ ...note('p2222222222222222', '@claude hello'), channelId: 'nope' }),
      raw({ ...note('p3333333333333333', '@claude hello'), createdAt: 'not a date' }),
      // A settled commitment's fields failing belongs to no other cut —
      // the pending cut never emits it and the review cut never sees it.
      raw({ ...post('p4444444444444444', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'done' }), body: '@claude hello', channelId: 'nope' }),
      // An open commitment's field failure is the pending cut's skip.
      raw({ ...post('p5555555555555555', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }), body: '@claude hello', channelId: 'nope' }),
      // A review-request's classification is the review cut's skip.
      raw({ ...post('p6666666666666666', { kind: 'review-request', subject: 's', reviewer: 'claude' }), body: '@claude hello', channelId: 'nope' }),
      // An id no act command could carry is the pending cut's gate skip.
      raw({ ...note('p7777777777777777', '@claude hello'), id: 'has space' }),
      // A non-object payload is the pending cut's gate skip too.
      raw({ ...note('p8888888888888888', '@claude hello'), payload: null }),
    ];
    const cut = unansweredForumMentions(state(rows));
    const pending = pendingForumPosts(state(rows));
    const requests = unansweredReviewRequests(state(rows));
    expect(cut.mentions.map(row => row.post.id)).toEqual(['p1111111111111111']);
    // Three rows only this cut could classify: the two bad-field notes and
    // the settled commitment — every other malformed row belongs to a cut
    // that owns its classification, so skipped stays one-per-row.
    expect(cut.skipped).toBe(3);
    expect(pending.skipped + requests.skipped).toBe(3);
  });

  it('accepts a caller-computed pending cut so ownership sees the same rows', () => {
    const rows = state([
      note('p1111111111111111', '@claude hello'),
      raw({ ...post('p2222222222222222', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' }), body: '@claude hello', channelId: 'nope' }),
    ]);
    const pending = pendingForumPosts(rows);
    const own = unansweredForumMentions(rows, pending);
    const recomputed = unansweredForumMentions(rows);
    expect(own).toEqual(recomputed);
    expect(own.skipped).toBe(0);
  });
});

describe('shared pending helpers', () => {
  const AT = '2026-11-02T00:00:00.000Z';
  const LATER = '2026-11-02T01:00:00.000Z';
  const post = (id: string, payload: ForumPayload, over: Partial<ForumPost> = {}): ForumPost => ({
    id, threadId: 't0123456789abcdef', channelId: 'goals', parentId: null,
    authorId: 'codex', authorKind: 'agent', kind: payload.kind, body: 'body',
    payload, createdAt: AT, clientId: null, mentions: [], wakes: [], ...over,
  });
  const note = (id: string, over: Partial<ForumPost> = {}): ForumPost =>
    post(id, { kind: 'note' }, over);
  const state = (posts: ForumPost[]): ForumState => ({ ...emptyState(AT), posts });
  const raw = (value: unknown): ForumPost => value as ForumPost;

  it('forumPendingFields re-validates the fields every cut reads and nothing more', () => {
    expect(forumPendingFields(note('p1111111111111111'))).toEqual({
      postId: 'p1111111111111111', threadId: 't0123456789abcdef',
      channelId: 'goals', authorId: 'codex', createdMs: Date.parse(AT),
    });
    // Each unreadable field degrades the row; an empty author stays a
    // defined row — settle checks guard on isAgentId/denotes downstream.
    expect(forumPendingFields(raw({ ...note('p1111111111111111'), id: '' }))).toBeUndefined();
    expect(forumPendingFields(raw({ ...note('p1111111111111111'), threadId: '' }))).toBeUndefined();
    expect(forumPendingFields(raw({ ...note('p1111111111111111'), channelId: 'nope' }))).toBeUndefined();
    expect(forumPendingFields(raw({ ...note('p1111111111111111'), createdAt: 'not a date' }))).toBeUndefined();
    expect(forumPendingFields(raw(null))).toBeUndefined();
    expect(forumPendingFields(raw({ ...note('p1111111111111111'), authorId: 7 }))).toMatchObject({ authorId: '' });
  });

  it('forumThreadActivity groups field-valid posts by thread in store order', () => {
    const threads = forumThreadActivity([
      note('p1111111111111111'),
      note('p2222222222222222', { threadId: 't2222222222222222', authorId: 'devin', createdAt: LATER }),
      note('p3333333333333333', { threadId: 't2222222222222222', authorId: 'claude' }),
      // A malformed post cannot prove a reply — it never enters the index.
      raw({ ...note('p4444444444444444'), channelId: 'nope' }),
    ]);
    expect(threads.get('t0123456789abcdef')).toEqual([{ authorId: 'codex', createdMs: Date.parse(AT) }]);
    expect(threads.get('t2222222222222222')).toEqual([
      { authorId: 'devin', createdMs: Date.parse(LATER) },
      { authorId: 'claude', createdMs: Date.parse(AT) },
    ]);
    expect(threads.size).toBe(2);
  });

  it('forumMentionRowOwnedElsewhere assigns each malformed row to exactly one cut', () => {
    const commitment = post('p1111111111111111', { kind: 'commitment', owner: 'devin', deadline: 'd', summary: 's', status: 'open' });
    const pending = new Set(pendingForumPosts(state([commitment])).posts);
    const owned = (value: unknown): boolean => forumMentionRowOwnedElsewhere(raw(value), pending);
    // Gate failures and emitted pending rows belong to the pending cut.
    expect(owned(raw({ ...note('p1111111111111111'), id: 'has space' }))).toBe(true);
    expect(owned(raw({ ...note('p1111111111111111'), payload: null }))).toBe(true);
    expect(owned(commitment)).toBe(true);
    // Unreadable lifecycles of pending-capable kinds stay the pending cut's.
    expect(owned(raw({ ...post('p2222222222222222', { kind: 'commitment', owner: 'd', deadline: 'd', summary: 's', status: 'open' }), channelId: 'nope' }))).toBe(true);
    expect(owned(raw({ ...post('p3333333333333333', { kind: 'proposal', title: 't', decision: 'open' }), channelId: 'nope' }))).toBe(true);
    // Settled rows and content kinds are rows only the mention cut could classify.
    expect(owned(raw({ ...post('p4444444444444444', { kind: 'commitment', owner: 'd', deadline: 'd', summary: 's', status: 'done' }), channelId: 'nope' }))).toBe(false);
    expect(owned(raw({ ...post('p5555555555555555', { kind: 'proposal', title: 't', decision: 'accepted' }), channelId: 'nope' }))).toBe(false);
    expect(owned(raw({ ...note('p6666666666666666'), channelId: 'nope' }))).toBe(false);
    expect(owned(raw({ ...post('p7777777777777777', { kind: 'blocker', blockedOn: 'x' }), channelId: 'nope' }))).toBe(false);
    // A review-request's classification is the review cut's; an unknown kind cannot be proven settled.
    expect(owned(raw({ ...post('p8888888888888888', { kind: 'review-request', subject: 's', reviewer: 'claude' }), channelId: 'nope' }))).toBe(true);
    expect(owned(raw({ ...note('p9999999999999999'), payload: { kind: 'mystery' } }))).toBe(true);
  });
});
