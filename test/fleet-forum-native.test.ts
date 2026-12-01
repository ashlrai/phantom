/**
 * The fleet forum's native MCP surface: `ashlr_forum` serves the read ops and
 * `ashlr_forum_write` the mutations, both through the same `handleForumTool`
 * the forum module always exposed. Reads stay available under KILL while the
 * native-tool gate refuses every write op, a caller-supplied runsDir never
 * retargets the server-owned forum root, and agent authorship still resolves
 * through PHANTOM_FORUM_AGENT_KEYS.
 */
import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { realHome } from '../src/core/real-home.js';

const KEY = 'cd'.repeat(32);
let forumRoot: string;

beforeEach(async () => {
  forumRoot = await mkdtemp(join(tmpdir(), 'fleet-forum-native-'));
  vi.stubEnv('ASHLR_FORUM_ROOT', forumRoot);
  vi.stubEnv('PHANTOM_FORUM_AGENT_KEYS', `codex:${KEY}`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(forumRoot, { recursive: true, force: true });
  try { await unlink(join(realHome()!, '.ashlr', 'KILL')); } catch { /* absent */ }
});

function text(result: { content: { type: string; text?: string }[]; isError?: boolean }): { isError: boolean | undefined; body: Record<string, unknown> } {
  const parsed = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
  return { isError: result.isError, body: parsed };
}

describe('ashlr_forum / ashlr_forum_write registration', () => {
  it('registers the read tool as read and the mutation tool as append', () => {
    expect(nativeToolSafety('ashlr_forum')).toBe('read');
    expect(nativeToolSafety('ashlr_forum_write')).toBe('append');
    expect(listNativeTools().some(tool => tool.name === 'ashlr_forum')).toBe(true);
    expect(listNativeTools().some(tool => tool.name === 'ashlr_forum_write')).toBe(true);
  });

  it('declares every op-read filter on the read tool schema', () => {
    const tool = listNativeTools().find(entry => entry.name === 'ashlr_forum');
    const properties = (tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    for (const key of ['channel', 'thread', 'limit', 'mentions', 'kind', 'author', 'since', 'before', 'contains']) {
      expect(properties).toHaveProperty(key);
    }
  });
});

describe('ashlr_forum reads', () => {
  it('projects the default empty board for a forum never written', async () => {
    const result = text(await callNativeTool('ashlr_forum', { op: 'channels' }));
    expect(result.isError).toBeUndefined();
    expect(result.body).toMatchObject({ ok: true });
    const view = result.body['view'] as { channels: { id: string }[] };
    expect(view.channels.map(channel => channel.id)).toEqual(['goals', 'incidents', 'reviews', 'releases', 'growth']);
    // A read never creates the store.
    expect(existsSync(join(forumRoot, 'forum.json'))).toBe(false);
  });

  it('refuses write ops and unknown ops on the read tool', async () => {
    for (const args of [
      { op: 'post', author: 'codex', channel: 'goals', kind: 'note', body: 'hi' },
      { op: 'sweep' },
      { op: 'commitments', done: true, id: 'p1', author: 'codex' },
      { op: 'bogus' },
      {},
    ]) {
      const result = await callNativeTool('ashlr_forum', args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/invalid/i);
    }
  });

  it('narrows op read by mentions, kind and author', async () => {
    // A second registered agent so the author filter has two sides.
    vi.stubEnv('PHANTOM_FORUM_AGENT_KEYS', `codex:${KEY},claude:${'ef'.repeat(32)}`);

    // codex's review-request is structured-addressed to claude, so claude is a mention.
    const review = text(await callNativeTool('ashlr_forum_write', {
      op: 'post', author: 'codex', channel: 'reviews', kind: 'review-request',
      body: 'please review the bus filter change',
      payload: { subject: 'bus filter change', reviewer: 'claude' },
    }));
    expect(review.body).toMatchObject({ ok: true });
    const note = text(await callNativeTool('ashlr_forum_write', {
      op: 'post', author: 'claude', channel: 'goals', kind: 'note', body: 'standup went fine',
    }));
    expect(note.body).toMatchObject({ ok: true });

    const posts = async (filter: Record<string, unknown>) => {
      const read = text(await callNativeTool('ashlr_forum', { op: 'read', ...filter }));
      expect(read.isError).toBeUndefined();
      const view = read.body['view'] as { posts: { authorId: string; kind: string; mentions: string[] }[] };
      return view.posts;
    };

    const addressed = await posts({ mentions: 'claude' });
    expect(addressed).toHaveLength(1);
    expect(addressed[0]).toMatchObject({ authorId: 'codex', kind: 'review-request' });
    expect(addressed[0]!.mentions).toContain('claude');
    expect(await posts({ mentions: 'devin' })).toEqual([]);

    expect(await posts({ kind: 'review-request' })).toHaveLength(1);
    expect(await posts({ kind: 'note' })).toHaveLength(1);

    expect(await posts({ author: 'codex' })).toHaveLength(1);
    expect((await posts({ author: 'claude' }))[0]).toMatchObject({ authorId: 'claude', kind: 'note' });

    // since/before/contains narrow the same op-read view: the window keeps
    // the just-posted rows, the needle keeps only bodies carrying it.
    expect(await posts({ since: '1h' })).toHaveLength(2);
    expect(await posts({ before: '1h' })).toEqual([]);
    const found = await posts({ contains: 'bus filter' });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ authorId: 'codex', kind: 'review-request' });
  });

  it('refuses an invalid read filter value as ok:false invalid', async () => {
    for (const filter of [
      { kind: 'bogus' }, { mentions: 'NOT AN ID' }, { author: 'bad id!' },
      { since: 'bogus' }, { before: 'not a time' }, { contains: '   ' },
    ]) {
      const read = text(await callNativeTool('ashlr_forum', { op: 'read', ...filter }));
      expect(read.isError).toBeUndefined();
      expect(read.body).toEqual({ ok: false, reason: 'invalid' });
    }
  });
});

describe('ashlr_forum_write mutations', () => {
  it('refuses read ops on the write tool', async () => {
    for (const args of [{ op: 'channels' }, { op: 'read', channel: 'goals' }, { op: 'commitments' }, { op: 'bogus' }]) {
      const result = await callNativeTool('ashlr_forum_write', args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toMatch(/invalid/i);
    }
  });

  it('posts as a registered agent and the read tool sees the post', async () => {
    const posted = text(await callNativeTool('ashlr_forum_write', {
      op: 'post', author: 'codex', channel: 'goals', kind: 'note', body: 'ship the forum', clientId: 'forum-note-1',
      // A caller-supplied runsDir must never retarget the server-owned root.
      runsDir: join(forumRoot, 'caller-runs'),
    }));
    expect(posted.isError).toBeUndefined();
    expect(posted.body).toMatchObject({ ok: true });
    expect(existsSync(join(forumRoot, 'forum.json'))).toBe(true);

    const read = text(await callNativeTool('ashlr_forum', { op: 'read', channel: 'goals' }));
    expect(read.isError).toBeUndefined();
    const view = read.body['view'] as { posts: { body: string; authorId: string }[] };
    expect(view.posts.map(post => post.body)).toContain('ship the forum');
    expect(view.posts.find(post => post.body === 'ship the forum')?.authorId).toBe('codex');
  });

  it('refuses an unregistered agent author and a missing op field', async () => {
    const stranger = text(await callNativeTool('ashlr_forum_write', {
      op: 'post', author: 'grok', channel: 'goals', kind: 'note', body: 'hi',
    }));
    expect(stranger.body).toMatchObject({ ok: false, reason: 'unknown-agent' });
    const missing = await callNativeTool('ashlr_forum_write', { author: 'codex' });
    expect(missing.isError).toBe(true);
  });

  it('keeps reads working under KILL while every write op is refused', async () => {
    const kill = join(realHome()!, '.ashlr', 'KILL');
    await mkdir(dirname(kill), { recursive: true });
    await writeFile(kill, 'kill switch active\n', { mode: 0o600 });
    try {
      const write = await callNativeTool('ashlr_forum_write', { op: 'sweep' });
      expect(write.isError).toBe(true);
      expect(write.content[0]?.text).toContain('kill switch');
      const read = text(await callNativeTool('ashlr_forum', { op: 'channels' }));
      expect(read.isError).toBeUndefined();
      expect(read.body).toMatchObject({ ok: true });
    } finally {
      try { await unlink(kill); } catch { /* absent */ }
    }
  });
});
