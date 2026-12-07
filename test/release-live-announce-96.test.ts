import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendReleaseLiveObservation, planReleaseAnnouncement, readLiveRelease, readLiveReleaseObservation,
  releaseAnnounceJournalPath, releaseLiveObservationsPath, RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES,
  RELEASE_OBSERVATION_HEARTBEAT_MS, runReleaseAnnouncement,
  type LiveReleaseObservation, type ObservedRelease, type ReleaseAnnounceDeps,
} from '../src/core/fleet/release-live-announce.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';
import type { MilestoneObservation, ReleaseRunner } from '../src/core/fleet/release-live-notice.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'rla96-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const statePath = () => join(dir, 'release-announce.json');
function harness(release: ObservedRelease | null, installed: string | null) {
  const posts: string[] = [];
  const state = { release, installed };
  const run = () => runReleaseAnnouncement({
    stateDir: dir, readRelease: async () => state.release, readInstalled: () => state.installed, post: t => { posts.push(t); },
  });
  return { posts, state, run };
}

describe('release live announcement', () => {
  it('posts a new live version once and records it', async () => {
    const h = harness({ version: '3.30.33', live: true }, '3.30.32');
    await h.run();
    expect(h.posts).toEqual(['Phantom v3.30.33 is published and the update feed is live. Installed here: v3.30.32.']);
    expect(JSON.parse(readFileSync(statePath(), 'utf8'))).toEqual({ announced: '3.30.33', installedAnnounced: null });
  });

  it('posts nothing when the release is not live or unreadable', async () => {
    const h = harness({ version: '3.30.33', live: false }, '3.30.32');
    await h.run();
    h.state.release = null;
    await h.run();
    expect(h.posts).toEqual([]);
  });

  it('posts nothing on a repeat run', async () => {
    const h = harness({ version: '3.30.33', live: true }, '3.30.32');
    await h.run(); await h.run();
    expect(h.posts).toHaveLength(1);
  });

  it('posts the installed follow-up once after catch-up', async () => {
    const h = harness({ version: '3.30.33', live: true }, '3.30.32');
    await h.run();
    h.state.installed = '3.30.33';
    await h.run(); await h.run();
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]).toBe('Installed v3.30.33 on this Mac');
  });

  it('a concurrent double run posts once', async () => {
    const h = harness({ version: '3.30.33', live: true }, '3.30.32');
    await Promise.all([h.run(), h.run()]);
    expect(h.posts).toHaveLength(1);
  });

  it('treats a corrupt state file as empty without throwing', async () => {
    writeFileSync(statePath(), '{not json', { mode: 0o600 });
    const h = harness({ version: '3.30.33', live: true }, '3.30.32');
    await expect(h.run()).resolves.toMatchObject({ posted: expect.any(Array) });
    expect(h.posts).toHaveLength(1);
  });

  it('does not re-announce on first run when the app already has the release', () => {
    const plan = planReleaseAnnouncement({ announced: null, installedAnnounced: null }, { version: '3.30.33', live: true }, '3.30.33');
    expect(plan.messages).toEqual([]);
    expect(plan.state).toEqual({ announced: '3.30.33', installedAnnounced: '3.30.33' });
  });

  it('retries after a failed post', async () => {
    const h = harness({ version: '3.30.33', live: true }, null);
    await expect(runReleaseAnnouncement({ stateDir: dir, readRelease: async () => h.state.release, readInstalled: () => null,
      post: () => { throw new Error('thread down'); } })).rejects.toThrow('thread down');
    await h.run();
    expect(h.posts).toEqual(['Phantom v3.30.33 is published and the update feed is live. Installed here: unknown.']);
  });
});

describe('readLiveRelease', () => {
  const tag = 'v3.30.33';
  const v = '3.30.33';
  const names = [`ashlr-phantom-${v}.tgz`, `ashlr-phantom-${v}.tgz.sig`, `Phantom_${v}_aarch64.app.tar.gz`,
    `Phantom_${v}_aarch64.app.tar.gz.sig`, 'manifest.json', 'manifest.json.sig', 'latest.json'];
  const body = (assets: string[], draft = false) => JSON.stringify({
    tag_name: tag, published_at: '2025-01-01T00:00:00Z', html_url: `https://github.com/ashlrai/phantom/releases/tag/${tag}`,
    draft, prerelease: false,
    assets: assets.map(name => ({ name, state: 'uploaded', size: 10,
      browser_download_url: `https://github.com/ashlrai/phantom/releases/download/${tag}/${name}` })),
  });
  const runner = (assets: string[]): ReleaseRunner => async () => ({ code: 0, stdout: body(assets) });
  const feedOk = async () => ({ repo: 'ashlrai/phantom', version: v, observedAt: new Date().toISOString() });

  it('is live with full assets and a serving feed', async () => {
    expect(await readLiveRelease(runner(names), feedOk)).toEqual({ version: v, live: true });
  });
  it('is not live with 0 assets', async () => {
    expect(await readLiveRelease(runner([]), feedOk)).toEqual({ version: v, live: false });
  });
  it('is not live when the feed is a 404', async () => {
    expect(await readLiveRelease(runner(names), async () => null)).toEqual({ version: v, live: false });
  });
  it('ignores drafts', async () => {
    const run: ReleaseRunner = async () => ({ code: 0, stdout: body(names, true) });
    expect(await readLiveRelease(run, feedOk)).toBeNull();
  });

  it('readLiveReleaseObservation returns the verdict plus every milestone row', async () => {
    const observation = await readLiveReleaseObservation(runner(names), feedOk);
    expect(observation.release).toEqual({ version: v, live: true });
    expect(observation.milestones.map(m => m.stage)).toEqual(['published', 'feed-ready', 'installed']);
    expect(observation.milestones.every(m => m.repo === 'ashlrai/phantom' && m.tag === tag)).toBe(true);
  });

  it('readLiveReleaseObservation reports null release with no milestones when unreadable', async () => {
    const run: ReleaseRunner = async () => ({ code: 0, stdout: body(names, true) });
    expect(await readLiveReleaseObservation(run, feedOk)).toEqual({ release: null, milestones: [] });
  });
});

describe('appendReleaseLiveObservation', () => {
  const milestone = (stage: MilestoneObservation['stage'], status: 'observed' | 'unknown', reason: string | null): MilestoneObservation => ({
    stage, status, repo: 'ashlrai/phantom', tag: 'v3.30.33',
    version: status === 'observed' ? 'v3.30.33' : null,
    source: stage === 'published' ? 'github-release' : stage === 'feed-ready' ? 'public-update-feed' : 'local-installed-version',
    observedAt: status === 'observed' ? '2025-01-01T00:00:00Z' : null, reason,
  });
  const dark: LiveReleaseObservation = {
    release: { version: '3.30.33', live: false },
    milestones: [
      milestone('published', 'observed', null),
      milestone('feed-ready', 'unknown', 'feed unavailable or unsupported'),
      milestone('installed', 'unknown', 'no safe desktop installed-version read contract available'),
    ],
  };
  const liveObs: LiveReleaseObservation = {
    release: { version: '3.30.33', live: true },
    milestones: [
      milestone('published', 'observed', null),
      milestone('feed-ready', 'observed', null),
      milestone('installed', 'unknown', 'no safe desktop installed-version read contract available'),
    ],
  };
  const journalPath = () => releaseLiveObservationsPath(dir);
  const lines = () => readFileSync(journalPath(), 'utf8').trim().split('\n').filter(Boolean);

  it('appends one bounded row per observation', () => {
    const now = new Date('2026-11-30T00:00:00Z');
    expect(appendReleaseLiveObservation(dir, dark, now)).toBe(true);
    const rows = lines().map(line => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ v: 1, at: now.toISOString(), repo: 'ashlrai/phantom', version: '3.30.33', live: false });
    expect(rows[0].milestones).toHaveLength(3);
  });

  it('collapses identical observations inside the heartbeat window', () => {
    const t0 = new Date('2026-11-30T00:00:00Z');
    expect(appendReleaseLiveObservation(dir, dark, t0)).toBe(true);
    expect(appendReleaseLiveObservation(dir, dark, new Date(t0.getTime() + 60_000))).toBe(false);
    expect(lines()).toHaveLength(1);
    // Past the heartbeat the same verdict re-journals as duration evidence.
    expect(appendReleaseLiveObservation(dir, dark, new Date(t0.getTime() + RELEASE_OBSERVATION_HEARTBEAT_MS + 1))).toBe(true);
    expect(lines()).toHaveLength(2);
  });

  it('writes immediately when the verdict changes', () => {
    const t0 = new Date('2026-11-30T00:00:00Z');
    appendReleaseLiveObservation(dir, dark, t0);
    expect(appendReleaseLiveObservation(dir, liveObs, new Date(t0.getTime() + 60_000))).toBe(true);
    expect(lines()).toHaveLength(2);
  });

  it('writes nothing without a release or milestones', () => {
    const now = new Date('2026-11-30T00:00:00Z');
    expect(appendReleaseLiveObservation(dir, { release: null, milestones: [] }, now)).toBe(false);
    expect(appendReleaseLiveObservation(dir, { release: { version: '3.30.33', live: false }, milestones: [] }, now)).toBe(false);
    expect(() => readFileSync(journalPath(), 'utf8')).toThrow();
  });

  it('appends anyway when the newest retained line is torn', () => {
    writeFileSync(journalPath(), '{"v":1,"at":"2026-11-30T00:00:00Z","rep', { mode: 0o600 });
    expect(appendReleaseLiveObservation(dir, dark, new Date('2026-11-30T01:00:00Z'))).toBe(true);
    expect(lines()).toHaveLength(2);
  });
});

describe('runReleaseAnnouncement pass journal', () => {
  const journalPath = () => releaseAnnounceJournalPath(dir);
  const journalRows = (): Array<Record<string, unknown>> =>
    readFileSync(journalPath(), 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>);
  const deps = (over: Partial<ReleaseAnnounceDeps> = {}): ReleaseAnnounceDeps => ({
    stateDir: dir,
    readRelease: async () => ({ version: '3.30.33', live: true }),
    readInstalled: () => '3.30.32',
    post: () => {},
    ...over,
  });

  it('appends one ok row per pass and never stores the message text', async () => {
    const posted: string[] = [];
    await runReleaseAnnouncement(deps({ post: text => { posted.push(text); } }));
    await runReleaseAnnouncement(deps({ post: text => { posted.push(text); } }));
    const rows = journalRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      v: 1, outcome: 'ok', stage: 'write',
      release: { version: '3.30.33', live: true, detail: null },
      installed: '3.30.32', announced: '3.30.33', installedAnnounced: null, posted: 1,
    });
    expect(rows[1]).toMatchObject({ outcome: 'ok', posted: 0, announced: '3.30.33' });
    expect(posted).toHaveLength(1);
    expect(readFileSync(journalPath(), 'utf8')).not.toContain('update feed is live');
  });

  it('journals release:null when the read returns nothing', async () => {
    await runReleaseAnnouncement(deps({ readRelease: async () => null }));
    expect(journalRows()[0]).toMatchObject({ outcome: 'ok', release: null, posted: 0 });
  });

  it('scrubs a token-shaped version before it reaches the journal', async () => {
    const token = 'ghp_FAKEFAKEFAKEFAKE';
    await runReleaseAnnouncement(deps({ readRelease: async () => ({ version: token, live: false }) }));
    const text = readFileSync(journalPath(), 'utf8');
    expect(text).not.toContain(token);
    expect(text).toContain('[REDACTED]');
  });

  it('journals a locked row and still returns skipped', async () => {
    const held = acquireLocalStoreLockWithOutcome(join(dir, 'release-announce.json.lock'));
    expect(held.state).toBe('acquired');
    try {
      const result = await runReleaseAnnouncement(deps());
      expect(result).toEqual({ posted: [], skipped: 'locked' });
    } finally {
      if (held.state === 'acquired') releaseLocalStoreLock(held.lock);
    }
    expect(journalRows()[0]).toMatchObject({
      outcome: 'locked', stage: 'lock', release: { version: '3.30.33', live: true },
    });
  });

  it('journals the dying stage and rethrows without storing the error text', async () => {
    const token = 'ghp_FAKEFAKEFAKEFAKE';
    await expect(runReleaseAnnouncement(deps({
      post: () => { throw new Error(`thread down ${token}`); },
    }))).rejects.toThrow('thread down');
    await expect(runReleaseAnnouncement(deps({
      readRelease: async () => { throw new Error('github down'); },
    }))).rejects.toThrow('github down');
    const rows = journalRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ outcome: 'error', stage: 'post', release: { version: '3.30.33', live: true } });
    expect(rows[1]).toMatchObject({ outcome: 'error', stage: 'read' });
    expect('release' in rows[1]!).toBe(false);
    expect(readFileSync(journalPath(), 'utf8')).not.toContain(token);
  });

  it('a journal failure never fails the announcement', async () => {
    mkdirSync(journalPath());
    const posted: string[] = [];
    const result = await runReleaseAnnouncement(deps({ post: text => { posted.push(text); } }));
    expect(result.skipped).toBeNull();
    expect(posted).toHaveLength(1);
  });

  it('compacts the journal to its newest whole rows past the byte cap', async () => {
    const line = '{"v":1,"at":"2026-01-01T00:00:00.000Z","outcome":"ok","stage":"write","release":null}\n';
    const count = Math.ceil((RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES + 64 * 1024) / Buffer.byteLength(line));
    writeFileSync(journalPath(), line.repeat(count));
    await runReleaseAnnouncement(deps());
    const text = readFileSync(journalPath(), 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThan(RELEASE_ANNOUNCE_JOURNAL_MAX_BYTES);
    const lines = text.split('\n').filter(entry => entry.trim() !== '');
    const last = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
    expect(last).toMatchObject({ v: 1, outcome: 'ok', release: { version: '3.30.33', live: true } });
    for (const kept of lines.slice(-3)) expect(() => JSON.parse(kept)).not.toThrow();
  });
});
