import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { busWorkFeedJobHold, projectBusWorkFeedView, readBusWorkFeed, type BusWorkFeedJob, type BusWorkFeedReadResult } from '../src/core/agents/bus-work-feed-read.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { acquireCoordination } from '../src/core/agents/claim-store.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import { cmdFleetWorkFeed } from '../src/cli/fleet-work-feed.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';

const post = { kind: 'work.post', jobId: 'fake-job', title: 'Review', repo: 'fake/repo',
  claimKeys: ['repo:fake/repo'], provider: 'devin' };
const envelope = <Body>(body: Body, cursor = 1, from = 'fake-agent', to = 'leaders',
  priority: 'P0' | 'P1' | 'P2' | 'P3' = 'P2') => ({
  id: `fake-message-${cursor}`, from, to, priority, ttl: 1000, body,
});
let root: string, now: number;
const append = (body: unknown, cursor = 1, from = 'fake-agent', to = 'leaders',
  priority: 'P0' | 'P1' | 'P2' | 'P3' = 'P2') => {
  expect(appendBusInbox(envelope(body, cursor, from, to, priority), { root, now: () => now }).status).toBe('posted');
};
const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
// Only fresh fixture paths may be secured; readers must never repair storage.
const secureFixturePath = (path: string, kind: 'file' | 'directory') => {
  chmodSync(path, kind === 'directory' ? 0o700 : 0o600);
  const secured = assurePrivateStoragePath(path, kind, 'secure-created', { anchorPath: root });
  expect(secured, secured.reason).toMatchObject({ ok: true });
};
const fixtureDirectory = (name: string) => {
  const directory = join(root, name);
  mkdirSync(directory, { mode: 0o700 });
  secureFixturePath(directory, 'directory');
  return directory;
};
const writeInboxFixture = (rows: BusInboxReceipt[]) => {
  const file = join(fixtureDirectory('bus-inbox'), 'messages.json');
  writeFileSync(file, JSON.stringify({ version: 2, highWater: rows.length, rows }), { mode: 0o600 });
  secureFixturePath(file, 'file');
  return file;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-feed-442c-'));
  // chmod alone does not establish a private Windows DACL.
  secureFixturePath(root, 'directory');
  now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('bus work feed reader and CLI', { timeout: 60_000 }, () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('work-feed')).toEqual({ module: './fleet-work-feed.js', exportName: 'cmdFleetWorkFeed' });
  });

  it('reads empty and missing inboxes without creating files, and prints jobs=0', async () => {
    const log = output();
    for (const directory of [root, join(root, 'missing')]) {
      expect(readBusWorkFeed({ root: directory })).toEqual({ status: 'ok', jobs: [], receipts: 0, skipped: 0, asOf: new Date(now).toISOString() });
      expect(await cmdFleetWorkFeed(['--root', directory])).toBe(0);
      expect(log.mock.calls.at(-1)?.[0]).toBe(`jobs=0 receipts=0 feed=ok as-of=${new Date(now).toISOString()}`);
      expect(readdirSync(root)).toEqual([]);
      expect(existsSync(join(directory, 'bus-inbox'))).toBe(false);
    }
  });

  it('refuses linked roots and inbox directories without writing through them', () => {
    const target = fixtureDirectory('target'), linked = join(root, 'bus-inbox');
    symlinkSync(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
    for (const directory of [linked, root]) {
      expect(readBusWorkFeed({ root: directory })).toEqual({ status: 'unavailable', asOf: new Date(now).toISOString() });
      expect(readdirSync(root).sort()).toEqual(['bus-inbox', 'target']);
      expect(readdirSync(target)).toEqual([]);
    }
  });

  it('resolves omitted providers through the identity registry newest runtime', () => {
    const { provider: _provider, ...withoutProvider } = post;
    append(withoutProvider, 1, 'agent:worker-bot');
    append({ ...withoutProvider, jobId: 'fake-alias-job' }, 2, 'lane-7');
    // Labels that resolve to no identity keep provider unknown: still refused,
    // and the refusal names the first retained receipt that lacked a provider.
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'refused', reason: 'missing-provider', receipts: 2,
      receipt: { id: 'fake-message-1', receivedAt: now, ttl: 1000 } });
    expect(registerAgentIdentity({ handle: 'worker-bot', aliases: ['lane-7'],
      runtime: { cli: 'codex', provider: 'codex-cmp', model: null } }, { root, now: () => now }).status).toBe('created');
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'ok', jobs: [
      { id: post.jobId, owner: 'agent:worker-bot', provider: 'codex-cmp' },
      { id: 'fake-alias-job', owner: 'lane-7', provider: 'codex-cmp' }] });
    // The newest runtime's provider is the hint; an explicit post provider still wins.
    registerAgentIdentity({ handle: 'worker-bot', runtime: { cli: 'devin', provider: 'devin', model: null } },
      { root, now: () => now + 1_000 });
    append({ ...withoutProvider, provider: 'claude', jobId: 'fake-explicit' }, 3, 'agent:worker-bot');
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'ok', jobs: [
      { id: post.jobId, provider: 'devin' }, { id: 'fake-alias-job', provider: 'devin' },
      { id: 'fake-explicit', provider: 'claude' }] });
    // An injected provider fallback replaces the registry hint.
    expect(readBusWorkFeed({ root, providerFor: () => 'glm' })).toMatchObject({ status: 'ok',
      jobs: [{ provider: 'glm' }, { provider: 'glm' }, { provider: 'claude' }] });
  });

  it('applies owner status updates, sorts newest first and filters text and JSON', async () => {
    append(post);
    now += 10;
    append({ ...post, jobId: 'fake-second' }, 2);
    now += 10;
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 3);
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', receipts: 3, jobs: [
      { id: post.jobId, status: 'running', updatedAt: now, postId: 'fake-message-1', statusId: 'fake-message-3' },
      { id: 'fake-second', status: 'queued', updatedAt: now - 10, postId: 'fake-message-2', statusId: null }] });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    expect(log.mock.calls[0]?.[0]).toBe(`fake-job running "Review" owner=fake-agent to=leaders provider=devin repo=fake/repo priority=P2 keys=repo:fake/repo updated=${new Date(now).toISOString()} post=fake-message-1 status=fake-message-3`);
    expect(log.mock.calls[1]?.[0]).toContain('fake-second queued');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--status', 'queued'])).toBe(0);
    expect(log.mock.calls).toHaveLength(2);
    expect(log.mock.calls[0]?.[0]).toContain('fake-second queued');
    expect(log.mock.calls[1]?.[0]).toContain('jobs=1 receipts=3 feed=ok');
    expect(await cmdFleetWorkFeed(['--root', root, '--status', 'running', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      ...result, jobs: result.status === 'ok' ? result.jobs.filter(job => job.status === 'running') : [],
    });
  });

  it('frames the feed as one bounded untrusted block under its own markers', async () => {
    append(post);
    const log = output();
    // --frame prints the same feed lines as a single marked block — the
    // agents bus work feed --frame twin — never the digest or inbox markers.
    expect(await cmdFleetWorkFeed(['--root', root, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK FEED');
    expect(framed).toContain('fake-job queued "Review"');
    expect(framed).toContain('feed=ok');
    expect(framed).toContain('END UNTRUSTED AGENT BUS WORK FEED');
    expect(framed).not.toContain('WORK DIGEST');
    expect(framed).not.toContain('AGENT BUS MESSAGES');
    log.mockClear();
    // --json carries the same block on `framed` beside the projection.
    expect(await cmdFleetWorkFeed(['--root', root, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS WORK FEED');
    expect(wire.framed).toContain('fake-job queued "Review"');
    // An unknown CLI is a usage error, like every other bad flag value.
    expect(await cmdFleetWorkFeed(['--root', root, '--frame', 'gemini'])).toBe(2);
  });

  it('scrubs and clips the title and claim keys on human lines while JSON keeps them', async () => {
    const dirty = `Fix\n  the\tfake sk-ant-api03-${'a'.repeat(40)} ${'t'.repeat(170)}`;
    const claimKeys = ['repo:fake/repo',
      ...Array.from({ length: 4 }, (_, i) => `queue:key-${i}-${'k'.repeat(110)}`)];
    append({ ...post, title: dirty, claimKeys });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toContain('"Fix the fake [REDACTED]');
    expect(line).not.toContain('sk-ant-api03');
    expect(line).toContain('…');
    const keysField = /keys=(\S+) updated=/.exec(line)?.[1] ?? '';
    expect(keysField.length).toBeLessThanOrEqual(480);
    expect(keysField.endsWith('…')).toBe(true);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { jobs: { title: string; claimKeys: string[] }[] };
    expect(wire.jobs[0]?.title).toBe(dirty);
    expect(wire.jobs[0]?.claimKeys).toEqual(claimKeys);
  });

  it('renders the newest status detail scrubbed and single-lined while JSON keeps it', async () => {
    append(post);
    now += 10;
    const dirty = `blocked\n  on\tsk-ant-api03-${'a'.repeat(40)} ${'x'.repeat(260)}`;
    append({ kind: 'work.status', jobId: post.jobId, status: 'blocked', detail: dirty }, 2);
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', jobs: [{ id: post.jobId, status: 'blocked', detail: dirty }] });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toContain('blocked "Review" detail="blocked on [REDACTED]');
    expect(line).not.toContain('sk-ant-api03');
    const detailField = /detail="([^"]*)"/.exec(line)?.[1] ?? '';
    expect(detailField.length).toBeLessThanOrEqual(200);
    expect(detailField.endsWith('…')).toBe(true);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { jobs: { detail?: string }[] };
    expect(wire.jobs[0]?.detail).toBe(dirty);
    // A later status without detail drops the field from the human line too.
    now += 10;
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 3);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).not.toContain('detail=');
  });

  it('carries the newest work.result citation onto the job and its human line', async () => {
    append(post);
    now += 10;
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 2);
    now += 10;
    append({ kind: 'work.result', jobId: post.jobId, claimKey: 'repo:fake/repo',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome: 'complete', reason: 'paths-not-allowed' }, 3, 'fake-worker');
    const result = readBusWorkFeed({ root });
    // The report is evidence on the citation — the job's status stays the
    // announcer's 'running', never the result's 'complete'.
    expect(result).toMatchObject({ status: 'ok', jobs: [{ id: post.jobId, status: 'running',
      result: { id: 'fake-message-3', from: 'fake-worker', outcome: 'complete',
        reason: 'paths-not-allowed' } }] });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain(
      'result=complete reason=paths-not-allowed by=fake-worker');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { jobs: { result?: { id: string } }[] };
    expect(wire.jobs[0]?.result?.id).toBe('fake-message-3');
  });

  it('refuses a status from a different owner and exits 1 in text and JSON', async () => {
    append(post);
    append({ kind: 'work.status', jobId: post.jobId, status: 'done' }, 2, 'fake-other');
    // The foreign status receipt is the one the projection blames.
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'refused', reason: 'owner-mismatch', receipts: 2,
      receipt: { id: 'fake-message-2', receivedAt: now, ttl: 1000 } });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(1);
    expect(log.mock.calls).toHaveLength(1);
    expect(log.mock.calls[0]?.[0]).toContain('jobs=unknown receipts=2 feed=refused:owner-mismatch receipt=fake-message-2');
    expect(await cmdFleetWorkFeed(['--root', root, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'refused', reason: 'owner-mismatch',
      receipt: { id: 'fake-message-2', receivedAt: now, ttl: 1000 } });
  });

  it('reads 130 retained posts and leaves the original journal unchanged', () => {
    // Exercise the full read with one secured snapshot, avoiding 130 locked
    // append/rename/ACL cycles. Other cases still exercise the real writer.
    const file = writeInboxFixture(Array.from({ length: 130 }, (_, i) => ({
      cursor: i + 1, receivedAt: now,
      envelope: envelope({ ...post, jobId: `fake-job-${i + 1}` }, i + 1),
    })));
    const before = readFileSync(file, 'utf8');
    now += 500;
    const result = readBusWorkFeed({ root });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('fixture refused');
    expect(result.receipts).toBe(130);
    expect(result.jobs.map(job => job.id)).toEqual(Array.from({ length: 130 }, (_, i) => `fake-job-${i + 1}`));
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads a retained store past the retired 1024-receipt feed cap', () => {
    // 1100 live receipts — more than the old feed bound refused — with one
    // announced job and the rest opaque traffic: the feed must still answer.
    const rows: BusInboxReceipt[] = Array.from({ length: 1100 }, (_, i) => ({
      cursor: i + 1, receivedAt: now,
      envelope: { id: `fake-busy-${i + 1}`, from: 'fake-agent', to: 'leaders',
        priority: 'P2', ttl: 1000, body: i === 0 ? post : { kind: 'note', n: i } },
    }));
    writeInboxFixture(rows);
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', receipts: 1100,
      jobs: [{ id: post.jobId, owner: 'fake-agent', provider: 'devin', status: 'queued' }] });
  });

  it('reports an unreadable inbox and prints a failure footer with exit 1', async () => {
    append(post);
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'invalid JSON');
    expect(readBusWorkFeed({ root })).toEqual({ status: 'unavailable', asOf: new Date(now).toISOString() });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(1);
    expect(log.mock.calls[0]?.[0]).toContain('jobs=unknown receipts=unknown feed=unavailable');
  });

  it('skips and counts a damaged retained row instead of hiding the whole feed', async () => {
    append(post);
    append({ kind: 'note', text: 'opaque traffic' }, 2);
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<{ envelope: unknown }> };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    // The strict paged read still fails the whole store; the feed's tolerant
    // scan skips the damaged row, counts it and still serves the announced job.
    expect(listBusInboxAfter(0, 50, { root, now: () => now }).status).toBe('unavailable');
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'ok', receipts: 1, skipped: 1,
      jobs: [{ id: post.jobId, owner: 'fake-agent', provider: 'devin', status: 'queued' }] });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('skipped=1');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--json'])).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({ status: 'ok', skipped: 1 });
  });

  it('reports the same damaged-row coverage when the projection refuses', () => {
    const { provider: _provider, ...withoutProvider } = post;
    append({ ...withoutProvider, jobId: 'fake-refused-job' });
    append({ kind: 'note', text: 'opaque traffic' }, 2);
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<{ envelope: unknown }> };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    // The scan ran before the projection refused, so the refused result
    // carries the same verified skipped count — never a hidden partial read.
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'refused', reason: 'missing-provider',
      receipts: 1, skipped: 1 });
  });

  it('joins live coordination holds with --claims and keeps hold state honest', async () => {
    append(post);
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-claim', now };
    expect(acquireCoordination(claim).status).toBe('acquired');
    const held = readBusWorkFeed({ root, claims: true });
    expect(held).toMatchObject({ status: 'ok', claims: { source: 'available', truncated: false,
      holds: [{ jobId: post.jobId, claimKey: 'repo:fake/repo', owner: 'fake-holder',
        origin: 'resource', sourceId: 'work:fake-claim' }] } });
    expect(JSON.stringify(held)).not.toContain('token');
    const plain = readBusWorkFeed({ root });
    expect(plain.status === 'ok' && plain.claims).toBeUndefined();
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root, '--claims'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`held ${post.jobId} repo:fake/repo owner=fake-holder`))).toBe(true);
    // The held line names the claim's origin class — the same detail
    // `work mine`'s holders and `claim list` already show — so a reader
    // never cross-references the claim table to learn what kind of hold
    // blocks the job.
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`held ${post.jobId} repo:fake/repo owner=fake-holder`) &&
      String(call[0]).includes(' origin=resource'))).toBe(true);
    expect(log.mock.calls.at(-1)?.[0]).toContain('claims=available');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--claims', '--status', 'done', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [],
      claims: { source: 'available', holds: [] } });
    rmSync(join(root, 'coordination'), { recursive: true, force: true });
    fixtureDirectory('coordination');
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(readBusWorkFeed({ root, claims: true })).toMatchObject({ status: 'ok',
      claims: { source: 'unavailable', holds: [] } });
    rmSync(join(root, 'coordination'), { recursive: true, force: true });
    expect(readBusWorkFeed({ root, claims: true })).toMatchObject({ status: 'ok',
      claims: { source: 'missing', holds: [] } });
  });

  it('annotates open jobs with per-key hold coverage under --claims and leaves other jobs bare', () => {
    append(post); // fake-job queued, keys ['repo:fake/repo']
    append({ ...post, jobId: 'fake-free', claimKeys: ['repo:fake/repo', 'queue:fake-free'] }, 2);
    append({ ...post, jobId: 'fake-running', claimKeys: ['queue:fake-running'] }, 3);
    append({ kind: 'work.status', jobId: 'fake-running', status: 'running' }, 4);
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-claim', now };
    expect(acquireCoordination(claim).status).toBe('acquired');

    const held = readBusWorkFeed({ root, claims: true });
    expect(held.status).toBe('ok');
    if (held.status !== 'ok') throw new Error('fixture refused');
    const byId = new Map(held.jobs.map(job => [job.id, job]));
    // Every declared key held: provably not claimable.
    expect(byId.get(post.jobId)).toMatchObject({ claimable: false, heldKeys: ['repo:fake/repo'], freeKeys: [] });
    // One key held, one provably free under complete coverage.
    expect(byId.get('fake-free')).toMatchObject({ claimable: true, heldKeys: ['repo:fake/repo'],
      freeKeys: ['queue:fake-free'] });
    // Non-open jobs keep no claim annotation — claimable has no meaning off the open set.
    expect(byId.get('fake-running')).not.toHaveProperty('claimable');
    expect(byId.get('fake-running')).not.toHaveProperty('freeKeys');
    expect(byId.get('fake-running')).not.toHaveProperty('heldKeys');
    // Without the claims join the fields stay absent entirely.
    const plain = readBusWorkFeed({ root });
    if (plain.status !== 'ok') throw new Error('fixture refused');
    expect(plain.jobs.every(job => !('claimable' in job))).toBe(true);
  });

  it('reports provably-free keys on a missing table and unknown coverage on an unreadable one', () => {
    append(post);
    // No coordination store at all: verified empty, so every declared key is free.
    const missing = readBusWorkFeed({ root, claims: true });
    expect(missing).toMatchObject({ status: 'ok', claims: { source: 'missing' },
      jobs: [{ claimable: true, heldKeys: [], freeKeys: ['repo:fake/repo'] }] });
    // An unreadable table means hold state is unknown, never a free set.
    fixtureDirectory('coordination');
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    const unreadable = readBusWorkFeed({ root, claims: true });
    expect(unreadable).toMatchObject({ status: 'ok', claims: { source: 'unavailable' },
      jobs: [{ claimable: null, heldKeys: null, freeKeys: null }] });
  });

  it('keeps claimable honest when the hold list truncates', () => {
    append(post, 1, 'fake-agent', 'leaders'); // fake-job — fills the hold cap first
    append({ ...post, jobId: 'fake-late', claimKeys: ['repo:fake/repo', 'repo:fake/other'] }, 2);
    // 1024 live rows all blocking repo:fake/repo — the store maximum — so the
    // first job's pairs fill HOLDS_MAX exactly and the second job's are cut.
    const claims = Array.from({ length: 1024 }, (_, i) => ({
      origin: 'resource', key: 'repo:fake/repo', owner: `fake-holder-${i}`, token: 'a'.repeat(64),
      leaseMs: 60_000, leaseUntil: now + 60_000, state: 'live', sourceId: `work:fake-${i}`,
      repo: null, branch: null, path: null,
    }));
    fixtureDirectory('coordination');
    writeFileSync(join(root, 'coordination', 'claims.json'),
      JSON.stringify({ version: 1, claims, statuses: [] }));

    const result = readBusWorkFeed({ root, claims: true });
    expect(result).toMatchObject({ status: 'ok', claims: { source: 'available', truncated: true } });
    if (result.status !== 'ok') throw new Error('fixture refused');
    const byId = new Map(result.jobs.map(job => [job.id, job]));
    // Shown holds are real: every declared key of the first job is provably held.
    expect(byId.get(post.jobId)).toMatchObject({ claimable: false, heldKeys: ['repo:fake/repo'], freeKeys: null });
    // The second job's holds were cut before any showed: nothing is provable.
    expect(byId.get('fake-late')).toMatchObject({ claimable: null, heldKeys: [], freeKeys: null });
  });

  it('joins holds identically across repos, origins, queue keys and dead rows', () => {
    // Two jobs whose declared keys span repos, path globs, a queue key and a PR
    // key; fake-job-b repeats repo:fake/repo so the per-key blocker cache is
    // exercised across jobs. The coordination rows cover every origin —
    // resource, message, team (with and without a repo target) and board
    // (unparseable and queue keys) — plus a released and an expired row that
    // must never list. Every emitted hold must match the overlap oracle's
    // verdict exactly: a bucketed candidate scan can skip only rows that
    // provably cannot overlap, never one that can.
    append({ ...post, jobId: 'fake-job-a',
      claimKeys: ['repo:fake/repo', 'path:fake/repo:src/**', 'queue:job-a', 'pr:fake/repo#7'] }, 1);
    append({ ...post, jobId: 'fake-job-b',
      claimKeys: ['repo:fake/repo', 'repo:other/repo', 'path:fake/repo:docs/*.md', 'queue:job-b'] }, 2);
    const row = (origin: string, key: string, owner: string, patch: Record<string, unknown> = {}) => ({
      origin, key, owner, token: 'b'.repeat(64), leaseMs: 60_000, leaseUntil: now + 60_000,
      state: 'live', sourceId: `lease-${owner}`, repo: null, branch: null, path: null, ...patch,
    });
    const claims = [
      row('resource', 'repo:fake/repo', 'res-repo'),
      row('resource', 'path:fake/repo:src/core/**', 'res-path-src'),
      row('resource', 'path:fake/repo:docs/**', 'res-path-docs'),
      row('resource', 'queue:job-a', 'res-queue'),
      row('resource', 'pr:fake/repo#7', 'res-pr'),
      row('resource', 'repo:other/repo', 'res-other'),
      row('message', 'path:fake/repo:lib/**', 'msg-path'),
      row('team', 'team:fake/repo::src', 'team-owner', { repo: 'fake/repo', path: 'src' }),
      row('team', 'team:::', 'team-null'),
      row('board', 'board:task-9', 'board-item'),
      row('board', 'queue:job-b', 'board-queue'),
      row('resource', 'repo:fake/repo', 'dead-holder', { state: 'released' }),
      row('resource', 'path:fake/repo:src/**', 'expired-holder', { leaseUntil: now - 1 }),
    ];
    fixtureDirectory('coordination');
    writeFileSync(join(root, 'coordination', 'claims.json'),
      JSON.stringify({ version: 1, claims, statuses: [] }));

    const result = readBusWorkFeed({ root, claims: true });
    expect(result).toMatchObject({ status: 'ok', claims: { source: 'available', truncated: false } });
    if (result.status !== 'ok') throw new Error('fixture refused');
    const seen = result.claims!.holds.map(hold => `${hold.jobId} ${hold.claimKey} ${hold.owner} ${hold.origin}`);
    expect(seen).toEqual([
      // repo:/path: claims on fake/repo block both the repo and path keys in it;
      // queue:, pr: and other-repo keys stay out, and the team claim joins by
      // its recorded repo target.
      'fake-job-a repo:fake/repo res-repo resource',
      'fake-job-a repo:fake/repo res-path-src resource',
      'fake-job-a repo:fake/repo res-path-docs resource',
      'fake-job-a repo:fake/repo msg-path message',
      'fake-job-a repo:fake/repo team-owner team',
      'fake-job-a path:fake/repo:src/** res-repo resource',
      'fake-job-a path:fake/repo:src/** res-path-src resource',
      'fake-job-a path:fake/repo:src/** team-owner team',
      'fake-job-a queue:job-a res-queue resource',
      'fake-job-a pr:fake/repo#7 res-pr resource',
      // The shared repo:fake/repo key resolves to the same five blockers; the
      // docs glob meets only the repo and docs claims, and the board queue
      // lease blocks its own queue key alone.
      'fake-job-b repo:fake/repo res-repo resource',
      'fake-job-b repo:fake/repo res-path-src resource',
      'fake-job-b repo:fake/repo res-path-docs resource',
      'fake-job-b repo:fake/repo msg-path message',
      'fake-job-b repo:fake/repo team-owner team',
      'fake-job-b repo:other/repo res-other resource',
      'fake-job-b path:fake/repo:docs/*.md res-repo resource',
      'fake-job-b path:fake/repo:docs/*.md res-path-docs resource',
      'fake-job-b queue:job-b board-queue board',
    ]);
    // The released and expired rows never listed, and the unparseable board
    // key and repo-less team claim blocked nothing.
    expect(seen.some(line => line.includes('dead-holder') || line.includes('expired-holder') ||
      line.includes('board-item') || line.includes('team-null'))).toBe(false);
    // Every declared key of both jobs is provably held under complete coverage.
    const byId = new Map(result.jobs.map(job => [job.id, job]));
    expect(byId.get('fake-job-a')).toMatchObject({ claimable: false });
    expect(byId.get('fake-job-b')).toMatchObject({ claimable: false });
  });

  it('prints claimable=yes|no|unknown on annotated job lines', async () => {
    append(post);
    append({ ...post, jobId: 'fake-free', claimKeys: ['repo:fake/repo', 'queue:fake-free'] }, 2);
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-claim', now };
    expect(acquireCoordination(claim).status).toBe('acquired');
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root, '--claims'])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines.some(line => line.startsWith(`${post.jobId} queued`) && line.includes('claimable=no'))).toBe(true);
    expect(lines.some(line => line.startsWith('fake-free queued') && line.includes('claimable=yes'))).toBe(true);
    log.mockClear();
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(await cmdFleetWorkFeed(['--root', root, '--claims'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes('claimable=unknown'))).toBe(true);
  });

  it('filters jobs by --since on last activity and refuses bad cutoffs', async () => {
    // The default fixture ttl is 1s; these receipts must outlive the minute-scale gaps.
    const appendLive = (body: unknown, cursor: number) => {
      expect(appendBusInbox({ id: `fake-live-${cursor}`, from: 'fake-agent', to: 'leaders',
        priority: 'P2', ttl: 86_400_000, body }, { root, now: () => now }).status).toBe('posted');
    };
    appendLive(post, 1);                            // fake-job announced at now
    now += 120_000;
    appendLive({ ...post, jobId: 'fake-new' }, 2);  // fake-new announced two minutes later
    const log = output();
    // An epoch-ms cutoff between the two announcement times keeps only the newer job.
    expect(await cmdFleetWorkFeed(['--root', root, '--since', String(now - 60_000)])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} queued`))).toBe(false);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1 receipts=2 feed=ok');
    log.mockClear();
    // The phm messages grammar resolves the same way: 1m back still drops the stale job.
    expect(await cmdFleetWorkFeed(['--root', root, '--since', '1m'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} queued`))).toBe(false);
    log.mockClear();
    // A status moves the older job's last activity to now — it re-enters the window.
    now += 10_000;
    appendLive({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 3);
    expect(await cmdFleetWorkFeed(['--root', root, '--since', '1m'])).toBe(0);
    const active = log.mock.calls.map(call => String(call[0])).filter(line => line.includes('queued') || line.includes('running'));
    expect(active.some(line => line.startsWith(`${post.jobId} running`))).toBe(true);
    expect(active.some(line => line.startsWith('fake-new queued'))).toBe(true);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=2 receipts=3 feed=ok');
    log.mockClear();
    // A future cutoff keeps none; epoch 0 keeps everything.
    expect(await cmdFleetWorkFeed(['--root', root, '--since', String(now + 3_600_000)])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=3 feed=ok');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--since', '0'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=2 receipts=3 feed=ok');
    // Unparseable and duplicate cutoffs are usage errors, never silently widened.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--since', 'bogus'], ['--root', root, '--since', '1m', '--since', '2m'],
      ['--root', root, '--since'], ['--root', root, '--since', '--json']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(4);
  });

  it('filters jobs by --before on last activity and refuses bad cutoffs', async () => {
    const appendLive = (body: unknown, cursor: number) => {
      expect(appendBusInbox({ id: `fake-live-${cursor}`, from: 'fake-agent', to: 'leaders',
        priority: 'P2', ttl: 86_400_000, body }, { root, now: () => now }).status).toBe('posted');
    };
    appendLive(post, 1);                            // fake-job announced at now
    const first = now;
    now += 120_000;
    appendLive({ ...post, jobId: 'fake-new' }, 2);  // fake-new announced two minutes later
    const log = output();
    // An epoch-ms cutoff between the two announcement times keeps only the older job.
    expect(await cmdFleetWorkFeed(['--root', root, '--before', String(now - 60_000)])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} queued`))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(false);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1 receipts=2 feed=ok');
    log.mockClear();
    // The shared grammar resolves the same way: 1m back still drops the newer job.
    expect(await cmdFleetWorkFeed(['--root', root, '--before', '1m'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} queued`))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(false);
    log.mockClear();
    // The bound is exclusive: the older job's own updatedAt drops it out too.
    expect(await cmdFleetWorkFeed(['--root', root, '--before', String(first)])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=2 feed=ok');
    log.mockClear();
    // since/before read one [since, before) window — the older job alone sits inside.
    expect(await cmdFleetWorkFeed(['--root', root, '--since', String(first), '--before', String(now)])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} queued`))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(false);
    log.mockClear();
    // A status moves the older job's last activity past the bound — only the
    // never-statused job stays under it.
    now += 10_000;
    appendLive({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 3);
    expect(await cmdFleetWorkFeed(['--root', root, '--before', String(now - 5_000)])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith(`${post.jobId} running`))).toBe(false);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-new queued'))).toBe(true);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1 receipts=3 feed=ok');
    // Unparseable and duplicate cutoffs are usage errors, never silently widened.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--before', 'bogus'], ['--root', root, '--before', '1m', '--before', '2m'],
      ['--root', root, '--before'], ['--root', root, '--before', '--json']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(4);
  });

  it('pages the feed with --limit and reports matched/omitted honestly', async () => {
    append(post);                                   // fake-job announced first
    now += 10;
    append({ ...post, jobId: 'fake-second' }, 2);
    now += 10;
    append({ ...post, jobId: 'fake-third' }, 3);
    const log = output();
    // Newest first: the page keeps the view's order and counts the rest.
    expect(await cmdFleetWorkFeed(['--root', root, '--limit', '2', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      jobs: { id: string }[]; matched: number; omitted: number };
    expect(wire.jobs.map(job => job.id)).toEqual(['fake-third', 'fake-second']);
    expect(wire).toMatchObject({ matched: 3, omitted: 1 });
    log.mockClear();
    // The human footer names the page; holds would regroup under shown jobs too.
    expect(await cmdFleetWorkFeed(['--root', root, '--limit', '2', '--claims'])).toBe(0);
    const footer = String(log.mock.calls.at(-1)?.[0]);
    expect(footer).toContain('jobs=2 receipts=3 feed=ok');
    expect(footer).toContain('matched=3 omitted=1');
    // A page wider than the match reports zero omitted; no --limit pages nothing.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--limit', '200'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('matched=3 omitted=0');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).not.toContain('matched=');
    // Out-of-range, malformed and duplicate limits are usage errors, never a silent widen.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--limit', '0'], ['--root', root, '--limit', '201'],
      ['--root', root, '--limit', 'abc'], ['--root', root, '--limit', '1.5'], ['--root', root, '--limit', '-1'],
      ['--root', root, '--limit', '2', '--limit', '3'], ['--root', root, '--limit']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(7);
  });

  it('filters jobs by --contains over title, status detail and dispatch text', async () => {
    append({ ...post, jobId: 'fake-drain', title: 'Drain the queue',
      dispatch: { tier: 'work', scope: 'Migrate the drain path', acceptance: 'Drain lands green' } }, 1);
    append({ ...post, jobId: 'fake-polish', title: 'Polish the docs' }, 2);
    now += 10;
    append({ kind: 'work.status', jobId: 'fake-polish', status: 'running', detail: 'waiting on drain review' }, 3);
    const log = output();
    // 'drain' matches the first job's title and dispatch and the second's
    // newest status detail — every descriptive field the job line renders.
    expect(await cmdFleetWorkFeed(['--root', root, '--contains', 'DRAIN'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'))).toEqual([
      expect.stringContaining('fake-polish running'),
      expect.stringContaining('fake-drain queued'),
    ]);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=2 receipts=3 feed=ok');
    log.mockClear();
    // A phrase only the dispatch scope carries narrows to that one job.
    expect(await cmdFleetWorkFeed(['--root', root, '--contains', 'drain path', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', jobs: [{ id: 'fake-drain' }], receipts: 3 });
    log.mockClear();
    // Whitespace collapses on both sides like every other --contains read.
    expect(await cmdFleetWorkFeed(['--root', root, '--contains', '  drain\n  lands  '])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'))).toEqual([
      expect.stringContaining('fake-drain queued'),
    ]);
    log.mockClear();
    // A needle nothing carries is an honest empty view; ids, keys, statuses
    // and labels are structured fields, never search text.
    for (const needle of ['bogus-needle', 'fake-drain', 'running', 'repo:fake/repo', 'leaders', 'devin']) {
      expect(await cmdFleetWorkFeed(['--root', root, '--contains', needle])).toBe(0);
      expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=3 feed=ok');
      log.mockClear();
    }
    // Blank, duplicate and overlong needles are usage errors, never a silent widen.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--contains', ''], ['--root', root, '--contains', '   '],
      ['--root', root, '--contains', 'x'.repeat(513)], ['--root', root, '--contains', 'a', '--contains', 'b'],
      ['--root', root, '--contains']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(5);
  });

  it('filters jobs by --key claim-key overlap like every other bus read', async () => {
    append({ ...post, jobId: 'fake-repo', claimKeys: ['repo:fake/repo', 'path:fake/repo:src/**'] });
    append({ ...post, jobId: 'fake-queue', claimKeys: ['queue:RQ-QUEUE'], repo: 'other/repo' }, 2);
    append({ ...post, jobId: 'fake-pr', claimKeys: ['pr:other/repo#7'], repo: 'other/repo' }, 3);
    append({ ...post, jobId: 'fake-nokeys', claimKeys: [], repo: 'ghost/repo' }, 4);
    const log = output();
    // A repo: query matches repo:/path: declarations in that repo only —
    // case-insensitive like every claim-key repo comparison.
    for (const key of ['repo:fake/repo', 'repo:Fake/Repo']) {
      expect(await cmdFleetWorkFeed(['--root', root, '--key', key, '--json'])).toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
        .toEqual(['fake-repo']);
      log.mockClear();
    }
    // A path: query matches overlapping path globs plus the covering repo: claim.
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'path:fake/repo:src/core/**', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-repo']);
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'path:fake/repo:docs/**'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-')))
      .toEqual([expect.stringContaining('fake-repo queued')]);
    log.mockClear();
    // queue:/pr: queries match same-kind keys only — other kinds never cross.
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'queue:RQ-QUEUE', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-queue']);
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'pr:other/repo#7'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-')))
      .toEqual([expect.stringContaining('fake-pr queued')]);
    log.mockClear();
    // A well-formed key nothing overlaps — and a keyless job — is an honest
    // empty match, and the filter composes with the other feed dimensions.
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'repo:ghost/repo'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=4 feed=ok');
    expect(await cmdFleetWorkFeed(['--root', root, '--key', 'repo:fake/repo', '--status', 'done', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs).toEqual([]);
    // Malformed keys and duplicates are usage errors, never silent widened matches.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--key', 'bogus'], ['--root', root, '--key', 'has space'],
      ['--root', root, '--key', 'repo:no-slash'], ['--root', root, '--key', 'repo:'],
      ['--root', root, '--key', 'queue:'], ['--root', root, '--key', 'path:fake/repo:/abs'],
      ['--root', root, '--key', 'repo:fake/repo', '--key', 'queue:x'], ['--root', root, '--key']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(8);
  });

  it('filters to jobs still open for a worker with --open and implies the claims join', async () => {
    const hold = (key: string, sourceId: string) => {
      expect(acquireCoordination({ root, origin: 'resource', key, owner: 'fake-holder',
        leaseMs: 60_000, leaseUntil: now + 60_000, sourceId, now }).status).toBe('acquired');
    };
    // queued with every key free -> open
    append({ ...post, jobId: 'fake-open', claimKeys: ['queue:RQ-OPEN', 'repo:fake/repo'] });
    // queued with its only key held -> closed
    append({ ...post, jobId: 'fake-held', claimKeys: ['queue:RQ-HELD'] }, 2);
    hold('queue:RQ-HELD', 'work:fake-held');
    // queued with one of two keys held -> still open on the free key
    append({ ...post, jobId: 'fake-part', claimKeys: ['queue:RQ-PART-A', 'queue:RQ-PART-B'] }, 3);
    hold('queue:RQ-PART-A', 'work:fake-part');
    // queued with no claim keys -> nothing to acquire
    append({ ...post, jobId: 'fake-nokeys', claimKeys: [] }, 4);
    // running and done are not open statuses even with free keys
    append({ ...post, jobId: 'fake-running' }, 5);
    append({ kind: 'work.status', jobId: 'fake-running', status: 'running' }, 6);
    append({ ...post, jobId: 'fake-done' }, 7);
    append({ kind: 'work.status', jobId: 'fake-done', status: 'done' }, 8);
    // rescheduled is still open for a worker
    append({ ...post, jobId: 'fake-resched' }, 9);
    append({ kind: 'work.status', jobId: 'fake-resched', status: 'rescheduled' }, 10);

    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--json'])).toBe(0);
    const view = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(view.status).toBe('ok');
    // --open implied the claims join even though --claims was not passed.
    expect(view.claims).toMatchObject({ source: 'available', truncated: false });
    expect(view.jobs.map((job: { id: string }) => job.id).sort())
      .toEqual(['fake-open', 'fake-part', 'fake-resched']);
    // Holds regroup under shown jobs only: the hidden fake-held lease is dropped,
    // the partial fake-part lease stays.
    expect(view.claims.holds).toEqual([expect.objectContaining({ jobId: 'fake-part', claimKey: 'queue:RQ-PART-A' })]);
    expect(JSON.stringify(view)).not.toContain('token');

    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--open'])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines.some(line => line.startsWith('fake-open queued'))).toBe(true);
    expect(lines.some(line => line.startsWith('fake-part queued'))).toBe(true);
    expect(lines.some(line => line.startsWith('fake-resched rescheduled'))).toBe(true);
    expect(lines.some(line => line.startsWith('fake-held'))).toBe(false);
    expect(lines.some(line => line.startsWith('fake-running'))).toBe(false);
    expect(lines.at(-1)).toContain('claims=available');

    // --open composes with --status as an intersection.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--status', 'rescheduled', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-resched']);
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--status', 'done', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs).toEqual([]);
  });

  it('keeps open candidates rather than proving them closed when holds are unknown', async () => {
    append({ ...post, jobId: 'fake-open', claimKeys: ['queue:RQ-OPEN'] });
    append({ ...post, jobId: 'fake-held', claimKeys: ['queue:RQ-HELD'] }, 2);
    expect(acquireCoordination({ root, origin: 'resource', key: 'queue:RQ-HELD', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-held', now }).status).toBe('acquired');
    append({ ...post, jobId: 'fake-nokeys', claimKeys: [] }, 3);
    const log = output();

    // An unreadable coordination table means holds are unknown: every open-status
    // job with claim keys stays a candidate, including the fully held one.
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--json'])).toBe(0);
    const blind = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(blind.claims).toMatchObject({ source: 'unavailable', holds: [] });
    expect(blind.jobs.map((job: { id: string }) => job.id).sort()).toEqual(['fake-held', 'fake-open']);
    expect(blind.jobs.every((job: { claimable: unknown }) => job.claimable === null)).toBe(true);
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--claimable', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs).toEqual([]);

    // A verified-empty table is known state, not unknown: every declared key is
    // free. Removing the directory drops the hold itself, so the same jobs list
    // — but now proven open rather than candidates, as claims.source shows.
    rmSync(join(root, 'coordination'), { recursive: true, force: true });
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--open', '--json'])).toBe(0);
    const empty = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(empty.claims).toMatchObject({ source: 'missing', holds: [] });
    expect(empty.jobs.map((job: { id: string }) => job.id).sort()).toEqual(['fake-held', 'fake-open']);
  });

  it('treats truncated or absent hold joins as unknown candidates for --open', () => {
    const job = (id: string, status: BusWorkFeedJob['status'], claimKeys: string[]): BusWorkFeedJob =>
      ({ id, title: id, to: 'leaders', postId: id, statusId: null, owner: 'fake-agent', provider: 'devin', repo: 'fake/repo', claimKeys, status, updatedAt: now });
    const base: BusWorkFeedReadResult = { status: 'ok', receipts: 2, skipped: 0, asOf: new Date(now).toISOString(),
      jobs: [job('fake-a', 'queued', ['queue:RQ-A']), job('fake-b', 'queued', ['queue:RQ-B'])] };
    const ids = (result: BusWorkFeedReadResult) => result.status === 'ok' ? result.jobs.map(j => j.id) : [];
    // A truncated hold list cannot prove a job closed: both stay candidates.
    const truncated = projectBusWorkFeedView({ ...base, claims: { source: 'available', truncated: true,
      holds: [{ jobId: 'fake-a', claimKey: 'queue:RQ-A', owner: 'fake-holder', leaseUntil: now + 1,
        origin: 'resource', sourceId: 'work:x' }] } }, { open: true });
    expect(ids(truncated)).toEqual(['fake-a', 'fake-b']);
    // No claims join at all is likewise unknown, never proven free or closed.
    expect(ids(projectBusWorkFeedView(base, { open: true }))).toEqual(['fake-a', 'fake-b']);
    // A verified-empty table proves every key free: both are open, not candidates.
    const missing = projectBusWorkFeedView({ ...base, claims: { source: 'missing', truncated: false, holds: [] } },
      { open: true });
    expect(ids(missing)).toEqual(['fake-a', 'fake-b']);
    expect(missing.status === 'ok' && missing.claims?.source).toBe('missing');
  });

  it('rejects relative roots and invalid flags with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', 'relative/path'], ['--status', 'unknown'], ['--root'],
      ['--status', 'queued', '--status', 'done'], ['--claims', '--claims'], ['--open', '--open'], ['--bogus'],
      ['--to'], ['--to', 'two words'], ['--to', 'a\nb'], ['--to', 'x', '--to', 'y']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(11);
    expect(error.mock.calls[0]?.[0]).toContain('Usage: ashlr fleet work-feed');
    expect(await cmdFleetWorkFeed(['--help'])).toBe(0);
  });

  it('answers --json usage refusals with the typed command envelope', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // --json can sit after the failing token or be the failing token itself
    // (a repeated flag); stderr keeps the usage text either way.
    for (const args of [['--bogus', '--json'], ['--json', '--bogus'], ['--json', '--json'],
      ['--since', 'bogus', '--json'], ['--root', root, '--with', 'peer', '--json']]) {
      log.mockClear(); error.mockClear();
      expect(await cmdFleetWorkFeed(args)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schemaVersion: 1, command: 'work-feed',
        readOnly: true, error: { code: 'usage', fix: 'Run: phm fleet work-feed --help' } });
      expect(error).toHaveBeenCalled();
    }
    // --json consumed as the failing --since value still counts off raw argv.
    log.mockClear(); error.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--since', '--json'])).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ command: 'work-feed' });
  });
});

describe('work-feed owner matching through the identity registry', () => {
  it('lets one identity status its job from any registered label, and refuses other identities', () => {
    append(post, 1, 'agent:worker-bot');
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 2, 'lane-7');
    // No registry yet: sibling labels are different routing owners, feed refuses.
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'refused', reason: 'owner-mismatch', receipts: 2 });
    expect(registerAgentIdentity({ handle: 'worker-bot', aliases: ['lane-7'],
      runtime: { cli: 'codex', provider: 'codex-cmp', model: null } }, { root, now: () => now }).status).toBe('created');
    // Handle address and alias now name one owner; the job keeps its posting label.
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'ok',
      jobs: [{ id: post.jobId, owner: 'agent:worker-bot', status: 'running' }] });
    // A different registered identity still cannot move the job.
    expect(registerAgentIdentity({ handle: 'other-bot',
      runtime: { cli: 'devin', provider: 'devin', model: null } }, { root, now: () => now }).status).toBe('created');
    append({ kind: 'work.status', jobId: post.jobId, status: 'done' }, 3, 'agent:other-bot');
    expect(readBusWorkFeed({ root })).toMatchObject({ status: 'refused', reason: 'owner-mismatch', receipts: 3 });
    // An injected ownerKeyFor replaces the registry fallback entirely.
    expect(readBusWorkFeed({ root, ownerKeyFor: () => 'same-owner' })).toMatchObject({ status: 'ok',
      jobs: [{ id: post.jobId, status: 'done' }] });
  });
});

describe('work-feed --to announcement-address filter', () => {
  it('keeps only jobs whose post was addressed to the label, in text and JSON', async () => {
    append(post, 1, 'fake-agent', 'leaders');
    append({ ...post, jobId: 'fake-directed' }, 2, 'fake-agent', 'agent:worker-bot');
    now += 10;
    append({ kind: 'work.status', jobId: 'fake-directed', status: 'running' }, 3, 'fake-agent', 'leaders');
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', jobs: [
      { id: 'fake-job', to: 'leaders', status: 'queued' },
      { id: 'fake-directed', to: 'agent:worker-bot', status: 'running' }] });
    const log = output();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'agent:worker-bot'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0]))).toEqual([
      `fake-directed running "Review" owner=fake-agent to=agent:worker-bot provider=devin repo=fake/repo priority=P2 keys=repo:fake/repo updated=${new Date(now).toISOString()} post=fake-message-2 status=fake-message-3`,
      `jobs=1 receipts=3 feed=ok as-of=${new Date(now).toISOString()}`]);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'leaders', '--status', 'queued', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      ...result, jobs: result.status === 'ok' ? result.jobs.filter(job => job.to === 'leaders' && job.status === 'queued') : [],
    });
    // An address no post used is an honest empty view, not an error.
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'ghost'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=3 feed=ok');
  });

  it('matches --to under every label of one agent identity and never widens on unknown identity', async () => {
    append(post, 1, 'fake-agent', 'agent:worker-bot');
    append({ ...post, jobId: 'fake-sink' }, 2, 'fake-agent', 'leaders');
    const jobLines = (calls: unknown[][]) => calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    const log = output();
    // No registry: only the literal announcement label matches.
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'worker-bot'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    log.mockClear();
    expect(registerAgentIdentity({ handle: 'worker-bot', aliases: ['lane-7'],
      runtime: { cli: 'codex', provider: 'codex-cmp', model: null } }, { root, now: () => now }).status).toBe('created');
    for (const ref of ['worker-bot', 'agent:worker-bot', 'lane-7']) {
      log.mockClear();
      expect(await cmdFleetWorkFeed(['--root', root, '--to', ref])).toBe(0);
      expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-job')]);
    }
    // The fleet sink job stays out of every identity-scoped view.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'leaders'])).toBe(0);
    expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-sink')]);
  });
});

describe('work-feed --with exchange filter', () => {
  it('keeps only the --to agent and --with peer exchange on the announcement endpoints, either direction', async () => {
    for (const identity of [{ handle: 'worker-bot' }, { handle: 'other-bot' },
      { handle: 'peer-bot', aliases: ['pb-1'] }]) {
      expect(registerAgentIdentity(identity, { root, now: () => now }).status).toBe('created');
    }
    // peer -> agent, agent -> peer, third party -> agent and peer -> room:
    // only the two worker-bot<->peer-bot legs are the exchange.
    append({ ...post, jobId: 'fake-in' }, 1, 'agent:peer-bot', 'agent:worker-bot');
    now += 10;
    append({ ...post, jobId: 'fake-out' }, 2, 'agent:worker-bot', 'agent:peer-bot');
    now += 10;
    append({ ...post, jobId: 'fake-third' }, 3, 'agent:other-bot', 'agent:worker-bot');
    now += 10;
    append({ ...post, jobId: 'fake-room' }, 4, 'agent:peer-bot', 'group:eng:alerts');
    const log = output();
    // Both legs list newest-first — the agent's own outbound announcement
    // included, which --to alone (the addressed-to predicate the pairwise
    // replaces) never shows.
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'worker-bot', '--with', 'peer-bot', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-out', 'fake-in']);
    // Refs resolve through the registry like every bus address filter —
    // agent: addresses and aliases name the same exchange.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'agent:worker-bot', '--with', 'pb-1', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-out', 'fake-in']);
    // --to alone keeps the pending-address view: the two inbound legs.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'worker-bot', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-third', 'fake-in']);
    // A peer nothing pairs with is an honest empty view, not an error.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--to', 'worker-bot', '--with', 'ghost'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
  });

  it('rejects --with without --to and malformed peer labels with usage on stderr and exit 2', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--root', root, '--with', 'peer-bot'],
      ['--root', root, '--with', 'two words', '--to', 'worker-bot'],
      ['--root', root, '--with', 'a\nb', '--to', 'worker-bot'],
      ['--root', root, '--with', 'peer-bot', '--with', 'other-bot', '--to', 'worker-bot'],
      ['--root', root, '--with'],
    ]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(5);
  });
});

describe('work-feed --channel room filter', () => {
  it('keeps only jobs announced to group:<channel>:* under every topic', async () => {
    append(post, 1, 'fake-agent', 'group:release:general');
    now += 10;
    append({ ...post, jobId: 'fake-room-topic' }, 2, 'fake-agent', 'group:release:deploy');
    now += 10;
    append({ ...post, jobId: 'fake-other-room' }, 3, 'fake-agent', 'group:ops:deploy');
    now += 10;
    append({ ...post, jobId: 'fake-direct' }, 4, 'fake-agent', 'agent:worker-bot');
    now += 10;
    append({ ...post, jobId: 'fake-sink' }, 5, 'fake-agent', 'leaders');
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', receipts: 5 });
    const log = output();
    // The room's whole traffic under every topic — the same group:<name>:
    // prefix agents bus inbox --channel and channel read match.
    expect(await cmdFleetWorkFeed(['--root', root, '--channel', 'release', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', receipts: 5, jobs: [{ id: 'fake-room-topic' }, { id: 'fake-job' }] });
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--channel', 'ops'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-')))
      .toEqual([expect.stringContaining('fake-other-room')]);
    log.mockClear();
    // A room nothing was announced to is an honest empty view, not an error.
    expect(await cmdFleetWorkFeed(['--root', root, '--channel', 'ghost'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=5 feed=ok');
    // The prefix needs the topic separator: lookalike labels never match.
    now += 10;
    append({ ...post, jobId: 'fake-lookalike' }, 6, 'fake-agent', 'group:release2:x');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--channel', 'release', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-room-topic', 'fake-job']);
  });

  it('rejects channel names outside the bus channel grammar', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--channel', 'Has Space'], ['--root', root, '--channel', 'UPPER'],
      ['--root', root, '--channel', ''], ['--root', root, '--channel', 'x'.repeat(33)],
      ['--root', root, '--channel', 'a:b'], ['--root', root, '--channel', 'release', '--channel', 'ops'],
      ['--root', root, '--channel']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(7);
  });
});

describe('work-feed --topic filter', () => {
  it('keeps only jobs announced to group:<room>:<topic> under the exact topic', async () => {
    append(post, 1, 'fake-agent', 'group:release:general');
    now += 10;
    append({ ...post, jobId: 'fake-room-deploy' }, 2, 'fake-agent', 'group:release:deploy');
    now += 10;
    append({ ...post, jobId: 'fake-ops-deploy' }, 3, 'fake-agent', 'group:ops:deploy');
    now += 10;
    append({ ...post, jobId: 'fake-bare-room' }, 4, 'fake-agent', 'group:release');
    now += 10;
    append({ ...post, jobId: 'fake-direct' }, 5, 'fake-agent', 'agent:worker-bot');
    now += 10;
    append({ ...post, jobId: 'fake-sink' }, 6, 'fake-agent', 'leaders');
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', receipts: 6 });
    const log = output();
    // The topic component matches across every room — the same
    // groupAddressTopicOf parse work next --topic and comms bus next --topic
    // apply on the raw routing label.
    expect(await cmdFleetWorkFeed(['--root', root, '--topic', 'deploy', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', receipts: 6, jobs: [{ id: 'fake-ops-deploy' }, { id: 'fake-room-deploy' }] });
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--topic', 'general'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-')))
      .toEqual([expect.stringContaining('fake-job')]);
    log.mockClear();
    // A bare group:<room>, a non-group label and an unknown topic are honest
    // empty views, never errors or widened matches.
    for (const topic of ['release', 'ghost', 'worker-bot']) {
      expect(await cmdFleetWorkFeed(['--root', root, '--topic', topic])).toBe(0);
      expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=6 feed=ok');
      log.mockClear();
    }
    // The filter composes with --channel into one room AND one topic.
    expect(await cmdFleetWorkFeed(['--root', root, '--channel', 'release', '--topic', 'deploy', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-room-deploy']);
  });

  it('rejects topic values outside the bus channel-name grammar', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--root', root, '--topic', 'Has Space'], ['--root', root, '--topic', 'UPPER'],
      ['--root', root, '--topic', ''], ['--root', root, '--topic', 'x'.repeat(33)],
      ['--root', root, '--topic', 'a:b'], ['--root', root, '--topic', 'deploy', '--topic', 'ops'],
      ['--root', root, '--topic']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(error).toHaveBeenCalledTimes(7);
  });
});

describe('work-feed --id filter', () => {
  it('keeps jobs citing the wire id across post, status and result slots', async () => {
    append(post, 1, 'fake-agent');
    now += 10;
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 2, 'fake-agent');
    now += 10;
    append({ ...post, jobId: 'fake-other' }, 3, 'fake-agent');
    now += 10;
    append({ kind: 'work.result', jobId: post.jobId, claimKey: 'repo:fake/repo',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, 4, 'agent:worker');
    const result = readBusWorkFeed({ root });
    // fake-job cites post=fake-message-1, status=fake-message-2 and
    // receipt=fake-message-4; fake-other cites only its post=fake-message-3.
    // The read keeps post order — the view's newest-first sort is a filter
    // step, and the result never moves updatedAt anyway.
    expect(result).toMatchObject({ status: 'ok', jobs: [
      { id: post.jobId, postId: 'fake-message-1', statusId: 'fake-message-2',
        result: { id: 'fake-message-4', outcome: 'complete' } },
      { id: 'fake-other', postId: 'fake-message-3', statusId: null }] });
    const log = output();
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    // Every citation slot resolves to the same job in text and JSON.
    for (const id of ['fake-message-1', 'fake-message-2', 'fake-message-4']) {
      log.mockClear();
      expect(await cmdFleetWorkFeed(['--root', root, '--id', id])).toBe(0);
      expect(jobLines()).toEqual([expect.stringContaining(`${post.jobId} running`)]);
      expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1');
    }
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--id', 'fake-message-3', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-other']);
    log.mockClear();
    // An id nothing on the feed cites is an honest empty view, and the match
    // is exact wire-id equality — never a substring or the job id itself.
    for (const id of ['fake-message', post.jobId]) {
      log.mockClear();
      expect(await cmdFleetWorkFeed(['--root', root, '--id', id])).toBe(0);
      expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    }
    // The filter composes with the others.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--id', 'fake-message-4', '--status', 'queued'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--id', 'fake-message-4', '--status', 'running', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual([post.jobId]);
  });

  it('rejects bad --id values with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--id'], ['--id', 'two words'], ['--id', 'a\nb'], ['--id', 'x'.repeat(129)],
      ['--id', 'x', '--id', 'y'], ['--root', root, '--id', '']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(6);
    expect(error.mock.calls[0]?.[0]).toContain('Usage: ashlr fleet work-feed');
  });
});

describe('work-feed --job and --owner filters', () => {
  it('keeps one job id and jobs announced by an agent label in text and JSON', async () => {
    append(post, 1, 'fake-agent');
    append({ ...post, jobId: 'fake-second' }, 2, 'lane-7');
    now += 10;
    append({ kind: 'work.status', jobId: post.jobId, status: 'running' }, 3, 'fake-agent');
    const result = readBusWorkFeed({ root });
    expect(result).toMatchObject({ status: 'ok', jobs: [
      { id: post.jobId, owner: 'fake-agent', status: 'running' },
      { id: 'fake-second', owner: 'lane-7', status: 'queued' }] });
    const log = output();
    // --job resolves the exact id through the whole lifecycle, status included.
    expect(await cmdFleetWorkFeed(['--root', root, '--job', 'fake-second'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0]))).toEqual([
      `fake-second queued "Review" owner=lane-7 to=leaders provider=devin repo=fake/repo priority=P2 keys=repo:fake/repo updated=${new Date(now - 10).toISOString()} post=fake-message-2`,
      `jobs=1 receipts=3 feed=ok as-of=${new Date(now).toISOString()}`]);
    log.mockClear();
    // An unknown id is an honest empty view, not an error.
    expect(await cmdFleetWorkFeed(['--root', root, '--job', 'fake-gone'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0 receipts=3 feed=ok');
    log.mockClear();
    // --owner keeps jobs announced by that label; --job composes with --status.
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'fake-agent', '--status', 'running', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      ...result, jobs: result.status === 'ok' ? result.jobs.filter(job => job.owner === 'fake-agent' && job.status === 'running') : [],
    });
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'lane-7'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).startsWith('fake-second queued'))).toBe(true);
  });

  it('matches --owner under every label of one agent identity and never widens on unknown identity', async () => {
    append(post, 1, 'agent:worker-bot');
    append({ ...post, jobId: 'fake-sink' }, 2, 'fake-other');
    const jobLines = (calls: unknown[][]) => calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    const log = output();
    // No registry: only the literal announcer label matches.
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'worker-bot'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    log.mockClear();
    expect(registerAgentIdentity({ handle: 'worker-bot', aliases: ['lane-7'],
      runtime: { cli: 'codex', provider: 'codex-cmp', model: null } }, { root, now: () => now }).status).toBe('created');
    for (const ref of ['worker-bot', 'agent:worker-bot', 'lane-7']) {
      log.mockClear();
      expect(await cmdFleetWorkFeed(['--root', root, '--owner', ref])).toBe(0);
      expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-job')]);
    }
    // The other announcer's job stays out of every identity-scoped view.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'fake-other'])).toBe(0);
    expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-sink')]);
  });

  it('matches --exclude-owner under every label of one agent identity and never widens on unknown identity', async () => {
    append(post, 1, 'agent:worker-bot');
    append({ ...post, jobId: 'fake-sink' }, 2, 'fake-other');
    const jobLines = (calls: unknown[][]) => calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    const log = output();
    // No registry: only the literal announcer label is excluded — 'worker-bot'
    // resolves to no identity, so 'agent:worker-bot' survives under it.
    expect(await cmdFleetWorkFeed(['--root', root, '--exclude-owner', 'worker-bot'])).toBe(0);
    expect(jobLines(log.mock.calls)).toHaveLength(2);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--exclude-owner', 'agent:worker-bot'])).toBe(0);
    expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-sink')]);
    log.mockClear();
    expect(registerAgentIdentity({ handle: 'worker-bot', aliases: ['lane-7'],
      runtime: { cli: 'codex', provider: 'codex-cmp', model: null } }, { root, now: () => now }).status).toBe('created');
    for (const ref of ['worker-bot', 'agent:worker-bot', 'lane-7']) {
      log.mockClear();
      expect(await cmdFleetWorkFeed(['--root', root, '--exclude-owner', ref])).toBe(0);
      expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-sink')]);
    }
    // The other announcer's exclusion keeps worker-bot's job, and an
    // unresolvable ref excludes nothing — exact-label matching, never widened.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--exclude-owner', 'fake-other'])).toBe(0);
    expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-job')]);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--exclude-owner', 'ghost'])).toBe(0);
    expect(jobLines(log.mock.calls)).toHaveLength(2);
    // --owner and --exclude-owner compose include-then-exclude.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'worker-bot', '--exclude-owner', 'worker-bot'])).toBe(0);
    expect(jobLines(log.mock.calls)).toHaveLength(0);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--owner', 'worker-bot', '--exclude-owner', 'fake-other'])).toBe(0);
    expect(jobLines(log.mock.calls)).toEqual([expect.stringContaining('fake-job')]);
  });

  it('rejects bad --job, --owner, --exclude-owner and --holder values with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--job'], ['--job', 'two words'], ['--job', 'a\nb'], ['--job', 'x', '--job', 'y'],
      ['--owner'], ['--owner', 'two words'], ['--owner', 'a\nb'], ['--owner', 'x', '--owner', 'y'],
      ['--exclude-owner'], ['--exclude-owner', 'two words'], ['--exclude-owner', 'a\nb'],
      ['--exclude-owner', 'x', '--exclude-owner', 'y'],
      ['--holder'], ['--holder', 'two words'], ['--holder', 'a\nb'], ['--holder', 'x', '--holder', 'y'],
      ['--job', 'x', '--owner', 'bad owner'], ['--exclude-owner', 'bad owner'], ['--holder', 'bad owner']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(19);
  });
});

describe('work-feed --repo, --provider and --claimable filters', () => {
  it('keeps jobs by announced repo case-insensitively and by provider, in text and JSON', async () => {
    append({ ...post, repo: 'Fake/Repo' }, 1, 'fake-agent');
    append({ ...post, jobId: 'fake-other', repo: 'fake/other', provider: 'claude',
      claimKeys: ['repo:fake/other'] }, 2, 'fake-agent');
    const log = output();
    // --repo normalizes to the lowercase claim-key slug: announced case never matters.
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    expect(await cmdFleetWorkFeed(['--root', root, '--repo', 'fake/repo'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining(`${post.jobId} queued`)]);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--repo', 'FAKE/OTHER', '--provider', 'claude', '--json'])).toBe(0);
    const json = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(json.jobs.map((job: { id: string }) => job.id)).toEqual(['fake-other']);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--provider', 'devin'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining(`${post.jobId} queued`)]);
    log.mockClear();
    // An unmatched repo is an honest empty view, and filters compose.
    expect(await cmdFleetWorkFeed(['--root', root, '--repo', 'ghost/repo'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--repo', 'fake/repo', '--provider', 'claude'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
  });

  it('keeps only provably-claimable open jobs under --claimable, implying the claims join', async () => {
    append(post, 1, 'fake-agent'); // fake-job queued, sole key repo:fake/repo — free
    append({ ...post, jobId: 'fake-held', claimKeys: ['repo:fake/held'] }, 2, 'fake-agent');
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/held', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-held-claim', now };
    expect(acquireCoordination(claim).status).toBe('acquired');
    const log = output();
    // --claimable alone performs the claims join and keeps only the free job.
    expect(await cmdFleetWorkFeed(['--root', root, '--claimable'])).toBe(0);
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines.some(line => line.startsWith(`${post.jobId} queued`) && line.includes('claimable=yes'))).toBe(true);
    expect(lines.some(line => line.startsWith('fake-held queued'))).toBe(false);
    expect(lines.at(-1)).toContain('claims=available');
    log.mockClear();
    // It composes with the other filters and stays honest when nothing matches.
    expect(await cmdFleetWorkFeed(['--root', root, '--claimable', '--repo', 'fake/held', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [],
      claims: { source: 'available' } });
    log.mockClear();
    // Unknown hold coverage never counts as claimable: an unreadable table empties the view honestly.
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(await cmdFleetWorkFeed(['--root', root, '--claimable'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
  });

  it('keeps only jobs one agent holds a live claim on under --holder, implying the claims join', async () => {
    append(post, 1, 'fake-agent'); // fake-job queued, sole key repo:fake/repo
    append({ ...post, jobId: 'fake-free', claimKeys: ['repo:fake/free'] }, 2, 'fake-agent');
    append({ ...post, jobId: 'fake-other', claimKeys: ['repo:fake/other'] }, 3, 'fake-agent');
    const claim = { root, origin: 'resource' as const, key: 'repo:fake/repo', owner: 'fake-holder',
      leaseMs: 60_000, leaseUntil: now + 60_000, sourceId: 'work:fake-claim', now };
    expect(acquireCoordination(claim).status).toBe('acquired');
    const log = output();
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    // --holder alone performs the claims join and keeps only the held job —
    // the holder-side counterpart of --owner/--exclude-owner.
    expect(await cmdFleetWorkFeed(['--root', root, '--holder', 'fake-holder'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining(`${post.jobId} queued`)]);
    expect(log.mock.calls.at(-1)?.[0]).toContain('claims=available');
    log.mockClear();
    // A holder nothing holds is an honest empty view; the join still ran.
    expect(await cmdFleetWorkFeed(['--root', root, '--holder', 'ghost', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [],
      claims: { source: 'available' } });
    log.mockClear();
    // It composes with the other filters like every feed dimension.
    expect(await cmdFleetWorkFeed(['--root', root, '--holder', 'fake-holder', '--status', 'done', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [] });
    // An unreadable hold table decides over nothing — honest empty, never a guessed holder.
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(await cmdFleetWorkFeed(['--root', root, '--holder', 'fake-holder'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
  });

  it('rejects bad --repo, --provider and --claimable values with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--repo'], ['--repo', 'no-slash'], ['--repo', 'a/b/c'], ['--repo', 'x', '--repo', 'y'],
      ['--provider'], ['--provider', 'bogus'], ['--provider', 'x', '--provider', 'y'],
      ['--claimable', '--claimable'], ['--repo', 'a/b', '--provider', 'devin', '--claimable', '--bogus']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(9);
  });
});

describe('work-feed --tier filter', () => {
  it('keeps jobs by declared dispatch tier, in text and JSON', async () => {
    append({ ...post, jobId: 'fake-fast', dispatch: { tier: 'fast', scope: 's', acceptance: 'a' } }, 1);
    append({ ...post, jobId: 'fake-work', dispatch: { tier: 'work', scope: 's', acceptance: 'a' } }, 2);
    append({ ...post, jobId: 'fake-plain' }, 3);
    const log = output();
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    // --tier keeps only jobs whose work.post declared that dispatch tier.
    expect(await cmdFleetWorkFeed(['--root', root, '--tier', 'fast'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining('fake-fast queued')]);
    expect(String(log.mock.calls[0]?.[0])).toContain('tier=fast');
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1 receipts=3 feed=ok');
    log.mockClear();
    // A job carrying no dispatch spec declares no tier and never matches.
    expect(await cmdFleetWorkFeed(['--root', root, '--tier', 'mid', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [], receipts: 3 });
    log.mockClear();
    // The filter composes with the other structured filters.
    expect(await cmdFleetWorkFeed(['--root', root, '--tier', 'work', '--provider', 'claude'])).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=0');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--tier', 'work', '--repo', 'fake/repo', '--status', 'queued'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining('fake-work queued')]);
  });

  it('rejects bad --tier values with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--tier'], ['--tier', 'bogus'], ['--tier', 'x', '--tier', 'y'],
      ['--tier', 'fast', '--tier', 'mid'], ['--root', root, '--tier', 'FAST']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(5);
    expect(error.mock.calls[0]?.[0]).toContain('Usage: ashlr fleet work-feed');
  });
});

describe('work-feed --priority filter', () => {
  it('keeps jobs by the work.post announcement band, in text and JSON', async () => {
    append({ ...post, jobId: 'fake-urgent' }, 1, 'fake-agent', 'leaders', 'P0');
    append({ ...post, jobId: 'fake-calm' }, 2, 'fake-agent', 'leaders', 'P2');
    append({ ...post, jobId: 'fake-late' }, 3, 'fake-agent', 'leaders', 'P3');
    const log = output();
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    // --priority keeps only jobs whose announcement envelope carried that
    // exact band — the same envelope.priority equality every bus read shares.
    expect(await cmdFleetWorkFeed(['--root', root, '--priority', 'P0'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining('fake-urgent queued')]);
    expect(String(log.mock.calls[0]?.[0])).toContain('priority=P0');
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--priority', 'P3', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual(['fake-late']);
    log.mockClear();
    // A band nothing announced is an honest empty view, and the filter
    // composes with the other structured filters.
    expect(await cmdFleetWorkFeed(['--root', root, '--priority', 'P1', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'ok', jobs: [] });
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--priority', 'P2', '--provider', 'devin', '--status', 'queued'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining('fake-calm queued')]);
  });

  it('rejects bad --priority values with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--priority'], ['--priority', 'P4'], ['--priority', 'p0'], ['--priority', 'high'],
      ['--priority', 'P0', '--priority', 'P1'], ['--root', root, '--priority', 'P0', '--bogus']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(6);
    expect(error.mock.calls[0]?.[0]).toContain('Usage: ashlr fleet work-feed');
  });
});

describe('work-feed --diverged filter', () => {
  it('keeps only jobs whose newest work.result diverges from the last status move', async () => {
    // fake-job: a complete report lands after the post with no status move —
    // reported done but never reconciled.
    append(post, 1, 'fake-agent');
    now += 10;
    append({ kind: 'work.result', jobId: post.jobId, claimKey: 'queue:fake-job',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, 2, 'agent:worker');
    // fake-reflected: the report lands first, then the running status the
    // announcer posts to reconcile it — the result no longer diverges.
    now += 10;
    append({ ...post, jobId: 'fake-reflected' }, 3, 'fake-agent');
    now += 10;
    append({ kind: 'work.result', jobId: 'fake-reflected', claimKey: 'queue:fake-reflected',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, 4, 'agent:worker');
    now += 10;
    append({ kind: 'work.status', jobId: 'fake-reflected', status: 'running' }, 5, 'fake-agent');
    // fake-plain: announced with no result at all — nothing to diverge.
    now += 10;
    append({ ...post, jobId: 'fake-plain' }, 6, 'fake-agent');

    const log = output();
    const jobLines = () => log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith('fake-'));
    expect(await cmdFleetWorkFeed(['--root', root, '--diverged'])).toBe(0);
    expect(jobLines()).toEqual([expect.stringContaining(`${post.jobId} queued`)]);
    expect(log.mock.calls.at(-1)?.[0]).toContain('jobs=1');
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--diverged', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.map((job: { id: string }) => job.id))
      .toEqual([post.jobId]);
    // The verdict composes with the other filters and an honest empty page
    // means nothing diverges — it never implies the claims join.
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--diverged', '--result', 'failed', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs).toEqual([]);
    log.mockClear();
    expect(await cmdFleetWorkFeed(['--root', root, '--diverged', '--job', 'fake-plain', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs).toEqual([]);
  });

  it('rejects a valued or repeated --diverged with usage on stderr and exit 2', async () => {
    const log = output();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [['--diverged', 'true'], ['--diverged=false'], ['--diverged', '--diverged'],
      ['--root', root, '--diverged', '--claims=false']]) {
      expect(await cmdFleetWorkFeed(args)).toBe(2);
    }
    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(4);
    expect(error.mock.calls[0]?.[0]).toContain('Usage: ashlr fleet work-feed');
  });
});

describe('busWorkFeedJobHold', () => {
  const feedJob = (claimKeys: string[]): BusWorkFeedJob => ({ id: 'J', owner: 'agent:o', to: 'leaders',
    provider: 'devin', repo: 'a/b', title: 'T', claimKeys, status: 'queued', updatedAt: 1,
    postId: 'm-post', statusId: null });

  it('marks provably free, provably held and unknown coverage honestly', () => {
    const held = new Set(['queue:J', 'repo:a/b']);
    // Complete coverage: unheld declared keys are free, held ones are not.
    expect(busWorkFeedJobHold(feedJob(['queue:J', 'path:x']), held, 'complete'))
      .toEqual({ freeKeys: ['path:x'], heldKeys: ['queue:J'], claimable: true });
    expect(busWorkFeedJobHold(feedJob(['queue:J', 'repo:a/b']), held, 'complete'))
      .toEqual({ freeKeys: [], heldKeys: ['queue:J', 'repo:a/b'], claimable: false });
    // Truncated coverage: shown holds are real, but an unshown key might still be held.
    expect(busWorkFeedJobHold(feedJob(['queue:J', 'path:x']), held, 'truncated'))
      .toEqual({ freeKeys: null, heldKeys: ['queue:J'], claimable: null });
    expect(busWorkFeedJobHold(feedJob(['queue:J', 'repo:a/b']), held, 'truncated'))
      .toEqual({ freeKeys: null, heldKeys: ['queue:J', 'repo:a/b'], claimable: false });
    // Unknown coverage: nothing is provable, so nothing is claimed free or held.
    expect(busWorkFeedJobHold(feedJob(['queue:J']), undefined, 'unknown'))
      .toEqual({ freeKeys: null, heldKeys: null, claimable: null });
  });
});
