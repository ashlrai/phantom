/**
 * `phm forum` — the CLI dispatch over handleForumTool. Reads project the
 * forum store; writes go through the same service authorization (agent
 * keys, human proof env). Env-stubbed forum root keeps every case
 * hermetic.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdForum } from '../src/cli/forum.js';

const KEY = 'cd'.repeat(32);
let root: string;
let out: string[];
let err: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'forum-cli-'));
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation((m: unknown) => { err.push(String(m)); });
  vi.stubEnv('ASHLR_FORUM_ROOT', root);
  vi.stubEnv('PHANTOM_FORUM_AGENT_KEYS', `codex:${KEY},claude:${'ef'.repeat(32)}`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const lastJson = () => JSON.parse(out.at(-1)!) as Record<string, unknown>;

describe('phm forum reads', () => {
  it('prints usage and exits 0 for no args or --help', async () => {
    expect(await cmdForum([])).toBe(0);
    expect(await cmdForum(['--help'])).toBe(0);
    expect(out.join('\n')).toContain('phm forum read');
  });

  it('refuses an unknown verb and bad flags with exit 2', async () => {
    expect(await cmdForum(['bogus'])).toBe(2);
    expect(await cmdForum(['read', '--bogus'])).toBe(2);
    expect(await cmdForum(['read', '--limit', 'abc'])).toBe(2);
    expect(await cmdForum(['post', '--author', 'codex'])).toBe(2);
    expect(err.length).toBeGreaterThan(0);
  });

  it('channels and read project an empty forum without writing it', async () => {
    expect(await cmdForum(['channels'])).toBe(0);
    const channels = lastJson() as { ok: boolean; view: { channels: { id: string }[]; posts: unknown[] } };
    expect(channels.ok).toBe(true);
    expect(channels.view.channels.map(c => c.id)).toEqual(['goals', 'incidents', 'reviews', 'releases', 'growth']);
    expect(channels.view.posts).toEqual([]);
    expect(await cmdForum(['read', '--channel', 'goals', '--limit', '5', '--json'])).toBe(0);
    expect((lastJson() as { view: { posts: unknown[] } }).view.posts).toEqual([]);
    expect(await cmdForum(['read', '--channel', 'bogus'])).toBe(1);
    expect(lastJson()).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a non-integer --limit as usage', async () => {
    expect(await cmdForum(['read', '--limit', '1.5'])).toBe(2);
  });
});

describe('phm forum writes', () => {
  it('posts and replies as a keyed agent, then reads the thread back', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'goals', '--kind', 'note',
      '--body', 'shed plan looks sane', '--title', 'Shed plan',
    ])).toBe(0);
    const posted = lastJson() as { ok: boolean; post: { id: string; threadId: string } };
    expect(posted.ok).toBe(true);

    expect(await cmdForum([
      'reply', '--author', 'claude', '--channel', 'goals', '--kind', 'note',
      '--body', 'one nit on the ordering', '--thread', posted.post.threadId,
    ])).toBe(0);
    expect((lastJson() as { ok: boolean }).ok).toBe(true);

    expect(await cmdForum(['read', '--thread', posted.post.threadId])).toBe(0);
    const view = (lastJson() as { view: { posts: { authorId: string; threadId: string }[] } }).view;
    expect(view.posts.map(p => p.authorId)).toEqual(['codex', 'claude']);
    expect(view.posts.every(p => p.threadId === posted.post.threadId)).toBe(true);
  });

  it('filters reads by mentions, kind and author', async () => {
    // codex's review-request is structured-addressed to claude, so claude is a mention.
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'reviews', '--kind', 'review-request',
      '--body', 'please review the bus filter change',
      '--payload', JSON.stringify({ subject: 'bus filter change', reviewer: 'claude' }),
    ])).toBe(0);
    expect(await cmdForum([
      'post', '--author', 'claude', '--channel', 'goals', '--kind', 'note', '--body', 'standup went fine',
    ])).toBe(0);

    const posts = () => (lastJson() as { view: { posts: { authorId: string; kind: string; mentions: string[] }[] } }).view.posts;

    expect(await cmdForum(['read', '--mentions', 'claude'])).toBe(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ authorId: 'codex', kind: 'review-request' });
    expect(posts()[0]!.mentions).toContain('claude');

    expect(await cmdForum(['read', '--mentions', 'devin'])).toBe(0);
    expect(posts()).toEqual([]);

    expect(await cmdForum(['read', '--kind', 'review-request'])).toBe(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.kind).toBe('review-request');

    expect(await cmdForum(['read', '--kind', 'note'])).toBe(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]).toMatchObject({ authorId: 'claude', kind: 'note' });

    expect(await cmdForum(['read', '--author', 'codex'])).toBe(0);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.authorId).toBe('codex');
  });

  it('narrows the commitments rollup with the same read filters', async () => {
    const commitment = async (author: string, channel: string, owner: string, body: string) => {
      expect(await cmdForum([
        'post', '--author', author, '--channel', channel, '--kind', 'commitment',
        '--body', body,
        '--payload', JSON.stringify({ owner, deadline: '2026-11-05T00:00:00Z', summary: body }),
      ])).toBe(0);
      return (lastJson() as { post: { id: string; threadId: string } }).post;
    };
    const incident = await commitment('codex', 'incidents', 'claude', 'fix the flaky suite');
    const goal = await commitment('claude', 'goals', 'devin', 'write the retro');

    const commitments = () => (lastJson() as { view: { commitments: { id: string; channelId: string }[] } }).view.commitments;
    const ids = () => commitments().map(c => c.id);

    expect(await cmdForum(['read'])).toBe(0);
    expect(ids().sort()).toEqual([incident.id, goal.id].sort());

    // The rollup is a list, not a page: --limit clips posts, never commitments.
    expect(await cmdForum(['read', '--limit', '1'])).toBe(0);
    expect(ids().sort()).toEqual([incident.id, goal.id].sort());

    expect(await cmdForum(['read', '--channel', 'incidents'])).toBe(0);
    expect(commitments()).toEqual([expect.objectContaining({ id: incident.id, channelId: 'incidents' })]);

    expect(await cmdForum(['read', '--thread', goal.threadId])).toBe(0);
    expect(commitments()).toEqual([expect.objectContaining({ id: goal.id })]);

    // A commitment's owner is a structured mention target, so --mentions finds it.
    expect(await cmdForum(['read', '--mentions', 'claude'])).toBe(0);
    expect(commitments()).toEqual([expect.objectContaining({ id: incident.id })]);

    expect(await cmdForum(['read', '--author', 'claude'])).toBe(0);
    expect(commitments()).toEqual([expect.objectContaining({ id: goal.id })]);

    expect(await cmdForum(['read', '--kind', 'note'])).toBe(0);
    expect(commitments()).toEqual([]);

    expect(await cmdForum(['read', '--kind', 'commitment', '--channel', 'incidents'])).toBe(0);
    expect(commitments()).toEqual([expect.objectContaining({ id: incident.id })]);
  });

  it('filters reads by a since/before window and body text', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'goals', '--kind', 'note', '--body', 'shed plan looks sane',
    ])).toBe(0);
    expect(await cmdForum([
      'post', '--author', 'claude', '--channel', 'incidents', '--kind', 'note', '--body', 'flaky   suite is back',
    ])).toBe(0);
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'incidents', '--kind', 'commitment', '--body', 'own the flaky suite fix',
      '--payload', JSON.stringify({ owner: 'claude', deadline: '2026-11-05T00:00:00Z', summary: 'own the flaky suite fix' }),
    ])).toBe(0);

    const view = () => lastJson() as { view: { posts: { body: string }[]; commitments: { id: string }[] } };
    const bodies = () => view().view.posts.map(p => p.body);

    // --contains folds case and whitespace on both sides, like every bus read.
    expect(await cmdForum(['read', '--contains', 'FLAKY suite'])).toBe(0);
    expect(bodies()).toEqual(['flaky   suite is back', 'own the flaky suite fix']);

    // --since/--before compose one [since, before) window on createdAt: both
    // posts were stamped now, inside the last hour but after one hour ago.
    expect(await cmdForum(['read', '--since', '1h'])).toBe(0);
    expect(view().view.posts).toHaveLength(3);
    expect(await cmdForum(['read', '--before', '1h'])).toBe(0);
    expect(view().view.posts).toEqual([]);
    expect(await cmdForum(['read', '--since', '1d', '--before', '1h'])).toBe(0);
    expect(view().view.posts).toEqual([]);

    // The window and the text filter compose with the rest, and the
    // commitments rollup narrows by them too — a text-scoped read never
    // lists a commitment whose body lacks the needle.
    expect(await cmdForum(['read', '--channel', 'incidents', '--contains', 'flaky'])).toBe(0);
    expect(bodies()).toEqual(['flaky   suite is back', 'own the flaky suite fix']);
    expect(view().view.commitments).toHaveLength(1);
    expect(await cmdForum(['read', '--contains', 'shed plan'])).toBe(0);
    expect(view().view.commitments).toEqual([]);
    expect(await cmdForum(['read', '--before', '1h', '--kind', 'commitment'])).toBe(0);
    expect(view().view.commitments).toEqual([]);
  });

  it('refuses an invalid since, before or contains as ok:false invalid', async () => {
    for (const args of [
      ['read', '--since', 'bogus'],
      ['read', '--before', 'not a time'],
      ['read', '--since', '2026-13-40'],
      ['read', '--contains', '   '],
    ]) {
      expect(await cmdForum(args)).toBe(1);
      expect(lastJson()).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('refuses an unknown read filter value as invalid', async () => {
    expect(await cmdForum(['read', '--kind', 'bogus'])).toBe(1);
    expect(lastJson()).toEqual({ ok: false, reason: 'invalid' });
    expect(await cmdForum(['read', '--mentions', 'NOT AN ID'])).toBe(1);
    expect(await cmdForum(['read', '--author', 'bad id!'])).toBe(1);
  });

  it('refuses an unregistered agent author and exits 1', async () => {
    expect(await cmdForum([
      'post', '--author', 'grok', '--channel', 'goals', '--kind', 'note', '--body', 'hi',
    ])).toBe(1);
    expect(lastJson()).toEqual({ ok: false, reason: 'unknown-agent' });
  });

  it('marks a commitment done for its owner', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'incidents', '--kind', 'commitment',
      '--body', 'fix the flaky suite',
      '--payload', JSON.stringify({ owner: 'claude', deadline: '2026-11-05T00:00:00Z', summary: 'fix the flaky suite' }),
    ])).toBe(0);
    const postId = (lastJson() as { post: { id: string } }).post.id;

    expect(await cmdForum(['commitments'])).toBe(0);
    const list = lastJson() as { ok: boolean; commitments: { id: string; status: string }[] };
    expect(list.commitments).toHaveLength(1);
    expect(list.commitments[0]).toMatchObject({ id: postId, status: 'open' });

    expect(await cmdForum(['commitments', '--done', '--id', postId, '--author', 'claude'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id: postId, status: 'done' });
  });

  it('refuses commitments --done without id and author as usage', async () => {
    expect(await cmdForum(['commitments', '--done', '--id', 'p123'])).toBe(2);
  });

  it('refuses human-only ops without the proof env', async () => {
    vi.stubEnv('PHANTOM_FORUM_MASON_PROOF', '');
    expect(await cmdForum(['invite', '--member', 'ada'])).toBe(1);
    expect(lastJson()).toEqual({ ok: false, reason: 'bad-proof' });
    expect(await cmdForum(['bridge', '--channel', 'goals', '--adapter', 'telegram'])).toBe(1);
    expect(lastJson()).toEqual({ ok: false, reason: 'bad-proof' });
  });

  it('rejects malformed --payload and --metrics JSON as usage', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'goals', '--kind', 'note', '--body', 'hi', '--payload', '{bad',
    ])).toBe(2);
    expect(await cmdForum(['standup', '--metrics', '{bad'])).toBe(2);
  });
});

describe('phm forum --frame', () => {
  const BEGIN = 'BEGIN UNTRUSTED FLEET FORUM';
  const END = 'END UNTRUSTED FLEET FORUM';

  it('frames the read view as untrusted data beside the full read', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'reviews', '--kind', 'review-request',
      '--body', 'please review the bus filter change',
      '--payload', JSON.stringify({ subject: 'bus filter change', reviewer: 'claude' }),
    ])).toBe(0);

    expect(await cmdForum(['read', '--frame', 'claude'])).toBe(0);
    const result = lastJson() as { ok: boolean; view: { posts: unknown[] }; framed?: string };
    expect(result.ok).toBe(true);
    expect(result.view.posts).toHaveLength(1);
    expect(result.framed).toBeDefined();
    expect(result.framed).toContain(BEGIN);
    expect(result.framed).toContain(END);
    expect(result.framed!.indexOf(BEGIN)).toBeLessThan(result.framed!.indexOf('please review the bus filter change'));
    expect(result.framed!.indexOf('please review the bus filter change')).toBeLessThan(result.framed!.indexOf(END));
    // The ask's own fields ride the post row: reviewer and subject survive the frame.
    expect(result.framed).toContain('reviewer=claude');
    expect(result.framed).toContain('subject=bus filter change');
    expect(result.framed).toContain('author=codex:agent');
  });

  it('frames channels and commitments reads under the same markers', async () => {
    expect(await cmdForum([
      'post', '--author', 'codex', '--channel', 'incidents', '--kind', 'commitment',
      '--body', 'fix the flaky suite',
      '--payload', JSON.stringify({ owner: 'claude', deadline: '2026-11-05T00:00:00Z', summary: 'fix the flaky suite' }),
    ])).toBe(0);

    expect(await cmdForum(['channels', '--frame', 'devin'])).toBe(0);
    const channels = lastJson() as { ok: boolean; framed?: string };
    expect(channels.framed).toContain(BEGIN);
    expect(channels.framed).toContain(END);
    expect(channels.framed).toContain('[channel goals');

    expect(await cmdForum(['commitments', '--frame', 'grok'])).toBe(0);
    const commitments = lastJson() as { ok: boolean; commitments: unknown[]; framed?: string };
    expect(commitments.commitments).toHaveLength(1);
    expect(commitments.framed).toContain(BEGIN);
    expect(commitments.framed).toContain('commitments=1');
    expect(commitments.framed).toContain('owner=claude');
    expect(commitments.framed).toContain('fix the flaky suite');
  });

  it('reports matched and omitted honestly on a limited read, framed or not', async () => {
    for (const body of ['first post', 'second post', 'third post']) {
      expect(await cmdForum([
        'post', '--author', 'codex', '--channel', 'goals', '--kind', 'note', '--body', body,
      ])).toBe(0);
    }
    expect(await cmdForum(['read', '--limit', '2', '--frame', 'cursor'])).toBe(0);
    const result = lastJson() as {
      view: { matched: number; omitted: number; posts: { body: string }[] };
      framed?: string;
    };
    expect(result.view.matched).toBe(3);
    expect(result.view.omitted).toBe(1);
    expect(result.view.posts).toHaveLength(2);
    expect(result.framed).toContain('matched=3 omitted=1');
    // The unpaged reads keep the same coverage pair at zero omitted.
    expect(await cmdForum(['channels'])).toBe(0);
    const board = lastJson() as { view: { matched: number; omitted: number } };
    expect(board.view.matched).toBe(3);
    expect(board.view.omitted).toBe(0);
  });

  it('refuses an unknown --frame cli and a frame on write verbs as usage', async () => {
    expect(await cmdForum(['read', '--frame', 'notacli'])).toBe(2);
    expect(await cmdForum(['post', '--author', 'codex', '--channel', 'goals', '--kind', 'note',
      '--body', 'hi', '--frame', 'claude'])).toBe(2);
    expect(await cmdForum(['invite', '--member', 'ada', '--frame', 'claude'])).toBe(2);
    expect(await cmdForum(['commitments', '--done', '--id', 'p1', '--author', 'claude',
      '--frame', 'claude'])).toBe(2);
  });

  it('never frames a read that cannot complete', async () => {
    expect(await cmdForum(['read', '--channel', 'bogus', '--frame', 'claude'])).toBe(1);
    const failed = lastJson() as Record<string, unknown>;
    expect(failed).toEqual({ ok: false, reason: 'invalid' });
    expect(failed.framed).toBeUndefined();
  });
});
