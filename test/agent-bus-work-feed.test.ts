import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectBusWorkFeed } from '../src/core/agents/bus-work-feed.js';
import { busWorkFeedExchangeMatcher, busWorkFeedHolderMatcher, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey, busWorkJobDispatch, busWorkJobDivergedResult, formatBusWorkFeed, formatBusWorkFeedJob, projectBusWorkFeedView,
  sliceBusWorkFeedView, type BusWorkFeedClaims, type BusWorkFeedJob, type BusWorkFeedReadResult } from '../src/core/agents/bus-work-feed-read.js';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { workFeedSchema, type Participant, WORK_STATUSES } from '../src/core/agents/bus-v2-schema.js';
import { isClaimableWork } from '../src/core/fleet/bus-envelope.js';
import { appendBusInbox, BUS_INBOX_MAX_MESSAGES, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';

const post = { kind: 'work.post', jobId: 'job', title: 'Review', repo: 'a/b', claimKeys: ['repo:a/b'], provider: 'devin' };
const receipt = (body: unknown, cursor = 1, from = 'agent', to = 'leaders') => ({ cursor, receivedAt: cursor * 100,
  envelope: { id: `m-${cursor}`, from, to, priority: 'P2', ttl: 1000, body } });
const participant: Participant = { participantId: 'agent', provider: 'claude', displayName: 'Agent',
  capabilities: [], wake: { kind: 'poll', target: 'agent' }, status: 'active' };

describe('retained v2 work projection', () => {
  it('reads a v1 journal and preserves legacy records across a versioned append', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-v2-legacy-'));
    try {
      mkdirSync(join(root, 'bus-inbox'), { mode: 0o700 });
      const file = join(root, 'bus-inbox', 'messages.json');
      const legacy = receipt({ note: 'legacy' });
      writeFileSync(file, JSON.stringify([legacy]), { mode: 0o600 });
      expect(listBusInboxAfter(0, 100, { root, now: () => 100 })).toMatchObject({ status: 'ok', messages: [legacy] });
      expect(appendBusInbox(receipt(post, 2).envelope, { root, now: () => 200 }).status).toBe('posted');
      const page = listBusInboxAfter(0, 100, { root, now: () => 200 });
      if (page.status !== 'ok') throw new Error('fixture unavailable');
      expect(page.messages[0]?.envelope.body).toEqual(legacy.envelope.body);
      expect(projectBusWorkFeed(page.messages)).toMatchObject({ status: 'ok', feed: { v: 2, jobs: [{ id: 'job' }] } });
      expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(2);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('writes a versioned feed and applies every status in cursor order', () => {
    const rows = [receipt(post), ...WORK_STATUSES.map((status, n) => receipt({ kind: 'work.status', jobId: 'job', status }, n + 2))];
    const result = projectBusWorkFeed(rows);
    expect(result).toEqual({ status: 'ok', feed: { v: 2, jobs: [{ id: 'job', owner: 'agent', to: 'leaders', provider: 'devin',
      repo: 'a/b', title: 'Review', priority: 'P2', claimKeys: ['repo:a/b'], status: 'terminated', updatedAt: 900 }] },
      citations: new Map([['job', { post: 'm-1', status: 'm-9' }]]) });
    if (result.status !== 'ok') throw new Error('fixture refused');
    expect(workFeedSchema.parse(JSON.parse(JSON.stringify(result.feed)))).toEqual(result.feed);
    expect(rows[0]!.envelope.body).toEqual(post);
    expect(isClaimableWork(post)).toBe(false);
  });
  it('keeps the post announcement address on the job across status updates', () => {
    const directed = receipt(post, 1, 'agent', 'agent:worker');
    const rows = [directed, receipt({ kind: 'work.status', jobId: 'job', status: 'running' }, 2, 'agent', 'leaders')];
    expect(projectBusWorkFeed(rows)).toMatchObject({ status: 'ok',
      feed: { jobs: [{ id: 'job', owner: 'agent', to: 'agent:worker', status: 'running' }] } });
  });
  it('carries the announcement title and optional dispatch spec onto the job', () => {
    const dispatch = { tier: 'work', scope: 'the scope', acceptance: 'the check' };
    const announced = { ...post, title: 'Fix the feed', dispatch };
    const result = projectBusWorkFeed([receipt(announced)]);
    expect(result).toMatchObject({ status: 'ok', feed: { jobs: [{ id: 'job', title: 'Fix the feed', dispatch }] } });
    if (result.status !== 'ok') throw new Error('fixture refused');
    // The optional spec stays absent, never null, when the post omits it.
    const plain = projectBusWorkFeed([receipt(post)]);
    if (plain.status !== 'ok') throw new Error('fixture refused');
    expect(plain.feed.jobs[0]).not.toHaveProperty('dispatch');
    expect(plain.feed.jobs[0]?.title).toBe('Review');
    expect(workFeedSchema.parse(JSON.parse(JSON.stringify(result.feed)))).toEqual(result.feed);
  });
  it('keeps each declared claim scope once when a post repeats one', () => {
    // A work.post claimKeys list names a scope set; a repeated spelling would
    // only make the claim-next walk retry an identical acquire and repeat the
    // key across the hold, block and display projections. The job keeps each
    // declared scope once, in declaration order.
    const repeated = { ...post, claimKeys: ['repo:a/b', 'path:a/b:src/**', 'repo:a/b', 'queue:job-9', 'path:a/b:src/**'] };
    const result = projectBusWorkFeed([receipt(repeated)]);
    if (result.status !== 'ok') throw new Error('fixture refused');
    expect(result.feed.jobs[0]?.claimKeys).toEqual(['repo:a/b', 'path:a/b:src/**', 'queue:job-9']);
    expect(workFeedSchema.parse(JSON.parse(JSON.stringify(result.feed)))).toEqual(result.feed);
  });
  it('carries the announcement envelope\'s priority band onto the job and keeps it across status moves', () => {
    const urgent = { ...post, jobId: 'urgent' };
    const quiet = { ...post, jobId: 'quiet' };
    const rows = [
      { ...receipt(urgent, 1), envelope: { ...receipt(urgent, 1).envelope, priority: 'P0' as const } },
      receipt(quiet, 2),
      { ...receipt({ kind: 'work.status', jobId: 'urgent', status: 'running' }, 3),
        envelope: { ...receipt({ kind: 'work.status', jobId: 'urgent', status: 'running' }, 3).envelope, priority: 'P3' as const } },
    ];
    const result = projectBusWorkFeed(rows);
    if (result.status !== 'ok') throw new Error('fixture refused');
    const byId = new Map(result.feed.jobs.map(job => [job.id, job]));
    // The band is the work.post announcement's own — a later status posted at
    // another band never rewrites the job's urgency.
    expect(byId.get('urgent')).toMatchObject({ priority: 'P0', status: 'running' });
    expect(byId.get('quiet')).toMatchObject({ priority: 'P2', status: 'queued' });
    expect(workFeedSchema.parse(JSON.parse(JSON.stringify(result.feed)))).toEqual(result.feed);
  });
  it('carries the newest status detail onto the job and clears it when a newer status omits one', () => {
    const status = (cursor: number, body: Record<string, unknown>) =>
      receipt({ kind: 'work.status', jobId: 'job', ...body }, cursor);
    const detailOf = (rows: ReturnType<typeof receipt>[]) => {
      const result = projectBusWorkFeed(rows);
      if (result.status !== 'ok') throw new Error('fixture refused');
      return result.feed.jobs[0]?.detail;
    };
    // A status detail rides the job so a blocked job says why.
    expect(detailOf([receipt(post), status(2, { status: 'blocked', detail: 'waiting on review' })]))
      .toBe('waiting on review');
    // A newer status without detail clears it — never a stale reason on a newer state.
    expect(detailOf([receipt(post), status(2, { status: 'blocked', detail: 'waiting on review' }),
      status(3, { status: 'running' })])).toBeUndefined();
    // The newest detail wins when consecutive statuses both carry one.
    expect(detailOf([receipt(post), status(2, { status: 'blocked', detail: 'old reason' }),
      status(3, { status: 'blocked', detail: 'new reason' })])).toBe('new reason');
    // With no detail ever posted the job keeps no detail key at all.
    const result = projectBusWorkFeed([receipt(post), status(2, { status: 'done' })]);
    if (result.status !== 'ok') throw new Error('fixture refused');
    expect(result.feed.jobs[0]).not.toHaveProperty('detail');
    expect(workFeedSchema.parse(JSON.parse(JSON.stringify(result.feed)))).toEqual(result.feed);
  });
  it('preserves v1 and peer bodies as opaque data and ignores orphan statuses', () => {
    expect(projectBusWorkFeed([
      receipt({ arbitrary: 'legacy' }), receipt('legacy string', 2), receipt({ kind: 'peer.message', peer: {} }, 3),
      receipt({ kind: 'work.status', jobId: 'evicted', status: 'done' }, 4), receipt({ kind: 'note', legacy: true }, 5),
    ])).toEqual({ status: 'ok', feed: { v: 2, jobs: [] }, citations: new Map() });
  });
  it('cites the post and newest accepted status envelopes behind each job', () => {
    const status = (cursor: number, jobId: string, s: string) =>
      receipt({ kind: 'work.status', jobId, status: s }, cursor);
    const result = projectBusWorkFeed([
      status(1, 'job', 'running'),                     // orphan before the post — ignored
      receipt(post, 2),                                 // m-2 announces 'job'
      status(3, 'job', 'blocked'),                      // m-3
      status(4, 'job', 'running'),                      // m-4 — the newest status wins the citation
      receipt({ ...post, jobId: 'other' }, 5, 'agent', 'agent:worker'), // m-5, no status yet
      status(6, 'ghost', 'done'),                       // m-6 — orphan, no job behind it
    ]);
    if (result.status !== 'ok') throw new Error('fixture refused');
    expect(result.citations).toEqual(new Map([
      ['job', { post: 'm-2', status: 'm-4' }],
      ['other', { post: 'm-5', status: null }],
    ]));
  });
  it('cites the newest schema-clean work.result as evidence without moving the job', () => {
    const workResult = (cursor: number, jobId: string, outcome: string,
      extra: Record<string, unknown> = {}, from = 'agent:worker') =>
      receipt({ kind: 'work.result', jobId, claimKey: 'repo:a/b',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome, ...extra }, cursor, from);
    const projected = projectBusWorkFeed([
      workResult(1, 'job', 'complete'),                        // orphan — no job yet
      receipt(post, 2),
      workResult(3, 'job', 'admitted'),
      workResult(4, 'job', 'complete', { reason: 'paths-not-allowed' }),  // newest wins
      workResult(5, 'ghost', 'failed'),                        // orphan — ignored
      receipt({ kind: 'work.result', jobId: 'job', claimKey: 'repo:a/b' }, 6),  // malformed — skipped
      receipt({ kind: 'work.result', jobId: 'job', claimKey: 'repo:a/b',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'failed',
        unexpected: true }, 7),                                 // strict schema — skipped
    ]);
    if (projected.status !== 'ok') throw new Error('fixture refused');
    expect(projected.feed.jobs).toHaveLength(1);
    // The result is evidence only: the job stays queued at the post's receipt
    // time — status, detail and updatedAt all belong to work.status alone.
    expect(projected.feed.jobs[0]).toMatchObject({ id: 'job', status: 'queued', updatedAt: 200 });
    expect(projected.citations.get('job')).toEqual({ post: 'm-2', status: null,
      result: { id: 'm-4', from: 'agent:worker', outcome: 'complete',
        reason: 'paths-not-allowed', receivedAt: 400 } });
  });
  it('keeps the announcer status authoritative when a result lands after it', () => {
    const projected = projectBusWorkFeed([
      receipt(post, 1),
      receipt({ kind: 'work.status', jobId: 'job', status: 'running', detail: 'halfway' }, 2),
      receipt({ kind: 'work.result', jobId: 'job', claimKey: 'repo:a/b',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, 3, 'agent:worker'),
    ]);
    if (projected.status !== 'ok') throw new Error('fixture refused');
    expect(projected.feed.jobs[0]).toMatchObject({ status: 'running', detail: 'halfway', updatedAt: 200 });
    expect(projected.citations.get('job')).toEqual({ post: 'm-1', status: 'm-2',
      result: { id: 'm-3', from: 'agent:worker', outcome: 'complete', receivedAt: 300 } });
  });
  it('keeps cursor order for status and result citations when receipt clocks move backwards', () => {
    // `receivedAt` is receipt-clock evidence, never ordering: the projection
    // walks rows in cursor order, so a later-cursor envelope stamped with an
    // earlier clock must still win its citation slot — the same rule the
    // monotonic-clock cases prove, here with the clocks inverted.
    const status = (cursor: number, s: string, receivedAt: number) =>
      ({ ...receipt({ kind: 'work.status', jobId: 'job', status: s }, cursor), receivedAt });
    const result = (cursor: number, outcome: string, receivedAt: number) =>
      ({ ...receipt({ kind: 'work.result', jobId: 'job', claimKey: 'repo:a/b',
        queueId: `peer-work-${'a'.repeat(32)}`, receiptId: `pw-${'b'.repeat(32)}`, outcome },
        cursor, 'agent:worker'), receivedAt });
    const projected = projectBusWorkFeed([
      { ...receipt(post, 1), receivedAt: 900 },
      status(2, 'running', 800),
      status(3, 'blocked', 100),   // newest status — smallest clock on the page
      result(4, 'complete', 50),
      result(5, 'failed', 10),     // newest result — smallest clock on the page
    ]);
    if (projected.status !== 'ok') throw new Error('fixture refused');
    // m-3 and m-5 are the cursor-last envelopes of their kind even though
    // their receivedAt values are the oldest on the page: cursor order, not
    // the receipt clock, decides which envelopes a job cites.
    expect(projected.citations.get('job')).toEqual({ post: 'm-1', status: 'm-3',
      result: { id: 'm-5', from: 'agent:worker', outcome: 'failed', receivedAt: 10 } });
    expect(projected.feed.jobs[0]).toMatchObject({ status: 'blocked', updatedAt: 100 });
  });
  it('resolves omitted providers only through explicit participant metadata', () => {
    const { provider: _provider, ...withoutProvider } = post;
    expect(projectBusWorkFeed([receipt(withoutProvider)])).toEqual({ status: 'refused', reason: 'missing-provider',
      receipt: { id: 'm-1', receivedAt: 100, ttl: 1000 } });
    const result = projectBusWorkFeed([receipt(withoutProvider)], [participant]);
    expect(result.status === 'ok' && result.feed.jobs[0]?.provider).toBe('claude');
    expect(projectBusWorkFeed([], [participant, participant])).toEqual({ status: 'refused', reason: 'invalid-participants' });
  });
  it('consults the provider resolver only after the post and participant metadata', () => {
    const { provider: _provider, ...withoutProvider } = post;
    const byLabel = (from: string) => (from === 'other' ? 'glm' : undefined);
    // Participant metadata still wins over the resolver.
    expect(projectBusWorkFeed([receipt(withoutProvider)], [participant], byLabel))
      .toMatchObject({ status: 'ok', feed: { jobs: [{ provider: 'claude' }] } });
    // The resolver supplies a provider the post and participants lack.
    expect(projectBusWorkFeed([receipt(withoutProvider, 1, 'other')], [], byLabel))
      .toMatchObject({ status: 'ok', feed: { jobs: [{ provider: 'glm' }] } });
    // An explicit post provider wins over both.
    expect(projectBusWorkFeed([receipt(post, 1, 'other')], [participant], byLabel))
      .toMatchObject({ status: 'ok', feed: { jobs: [{ provider: 'devin' }] } });
    // Unknown and invalid hints still refuse rather than guessing.
    expect(projectBusWorkFeed([receipt(withoutProvider, 1, 'other')], [], () => undefined))
      .toEqual({ status: 'refused', reason: 'missing-provider',
        receipt: { id: 'm-1', receivedAt: 100, ttl: 1000 } });
    expect(projectBusWorkFeed([receipt(withoutProvider, 1, 'other')], [], () => 'not-a-provider' as never))
      .toEqual({ status: 'refused', reason: 'missing-provider',
        receipt: { id: 'm-1', receivedAt: 100, ttl: 1000 } });
  });
  it.each([
    { ...post, claimKeys: ['path:a/b:../x'] }, { ...post, provider: 'unknown' }, { ...post, extra: true },
    { kind: 'work.status', jobId: 'job', status: 'unknown' },
  ])('refuses malformed v2 work data: %j', body => {
    expect(projectBusWorkFeed([receipt(body)])).toEqual({ status: 'refused', reason: 'invalid-body',
      receipt: { id: 'm-1', receivedAt: 100, ttl: 1000 } });
  });
  it('refuses duplicate posts and status updates from a different routing owner', () => {
    expect(projectBusWorkFeed([receipt(post), receipt(post, 2)])).toEqual({ status: 'refused', reason: 'duplicate-job',
      receipt: { id: 'm-2', receivedAt: 200, ttl: 1000 } });
    expect(projectBusWorkFeed([receipt(post), receipt({ kind: 'work.status', jobId: 'job', status: 'done' }, 2, 'other')]))
      .toEqual({ status: 'refused', reason: 'owner-mismatch',
        receipt: { id: 'm-2', receivedAt: 200, ttl: 1000 } });
  });
  it.each([
    [null], [receipt(post), receipt(post)], [{ ...receipt(post), receivedAt: -1 }],
    [{ ...receipt(post), cursor: 1.5 }], [receipt({ bad: Number.NaN })], Array(BUS_INBOX_MAX_MESSAGES + 1).fill(null),
  ])('refuses invalid receipt snapshots (row %#)', (...rows) => {
    expect(projectBusWorkFeed(rows)).toEqual({ status: 'refused', reason: 'invalid-receipts' });
  });
  it('uses cursor order for sparse retained rows even with reversed receipt clocks', () => {
    expect(projectBusWorkFeed([receipt(post), { ...receipt({ kind: 'work.status', jobId: 'job', status: 'done' }, 10), receivedAt: 1 }]))
      .toMatchObject({ status: 'ok', feed: { jobs: [{ status: 'done', updatedAt: 1 }] } });
  });
  it('projects any snapshot the bus store can retain and refuses only past its bounds', () => {
    // More live receipts than the retired 1024 cap: opaque bodies plus one
    // announced job still read ok — non-feed receipts cost a validation, not a refusal.
    const busy = Array.from({ length: 1100 }, (_, i) =>
      receipt(i === 0 ? post : { kind: 'note', n: i }, i + 1));
    expect(projectBusWorkFeed(busy)).toMatchObject({ status: 'ok',
      feed: { v: 2, jobs: [{ id: 'job', status: 'queued' }] } });
    // The store's own retained bound still refuses, as does a snapshot that
    // would emit more jobs than the feed's 1024-job wire bound.
    expect(projectBusWorkFeed(Array(BUS_INBOX_MAX_MESSAGES + 1).fill(null)))
      .toEqual({ status: 'refused', reason: 'invalid-receipts' });
    const announced = (count: number) => Array.from({ length: count }, (_, i) =>
      receipt({ ...post, jobId: `job-${i}` }, i + 1));
    expect(projectBusWorkFeed(announced(1024))).toMatchObject({ status: 'ok' });
    expect(projectBusWorkFeed(announced(1025))).toEqual({ status: 'refused', reason: 'invalid-receipts' });
  });
  it('matches status owners through ownerKeyFor only when both labels resolve to one key', () => {
    const keys: Record<string, string> = { 'agent:bot': 'agt_one', 'bot-alias': 'agt_one', 'agent:other': 'agt_two' };
    const ownerKeyFor = (from: string) => keys[from];
    const status = (cursor: number, from: string) => receipt({ kind: 'work.status', jobId: 'job', status: 'running' }, cursor, from);
    // Sibling labels of one identity update the job; owner stays the posting label.
    expect(projectBusWorkFeed([receipt(post, 1, 'agent:bot'), status(2, 'bot-alias')], [], undefined, ownerKeyFor))
      .toMatchObject({ status: 'ok', feed: { jobs: [{ owner: 'agent:bot', status: 'running' }] } });
    // Different identities, and labels the resolver cannot place, still refuse.
    for (const from of ['agent:other', 'stranger']) {
      expect(projectBusWorkFeed([receipt(post, 1, 'agent:bot'), status(2, from)], [], undefined, ownerKeyFor))
        .toEqual({ status: 'refused', reason: 'owner-mismatch',
          receipt: { id: 'm-2', receivedAt: 200, ttl: 1000 } });
    }
    // Empty keys never match, and without a resolver labels must be identical.
    expect(projectBusWorkFeed([receipt(post, 1, 'agent:bot'), status(2, 'bot-alias')], [], undefined, () => ''))
      .toEqual({ status: 'refused', reason: 'owner-mismatch',
        receipt: { id: 'm-2', receivedAt: 200, ttl: 1000 } });
    expect(projectBusWorkFeed([receipt(post, 1, 'agent:bot'), status(2, 'bot-alias')]))
      .toEqual({ status: 'refused', reason: 'owner-mismatch',
        receipt: { id: 'm-2', receivedAt: 200, ttl: 1000 } });
  });
  it('names the retained receipt behind each body-level refusal and none for shape refusals', () => {
    const { provider: _provider, ...withoutProvider } = post;
    const cases: Array<[unknown[], string, { id: string; receivedAt: number; ttl: number } | undefined]> = [
      [[receipt(withoutProvider)], 'missing-provider', { id: 'm-1', receivedAt: 100, ttl: 1000 }],
      [[receipt({ ...post, extra: true })], 'invalid-body', { id: 'm-1', receivedAt: 100, ttl: 1000 }],
      [[receipt(post), receipt(post, 2)], 'duplicate-job', { id: 'm-2', receivedAt: 200, ttl: 1000 }],
      [[receipt(post), receipt({ kind: 'work.status', jobId: 'job', status: 'done' }, 2, 'other')],
        'owner-mismatch', { id: 'm-2', receivedAt: 200, ttl: 1000 }],
      // Receipt-shape, participant-metadata and volume refusals blame no single receipt.
      [[null], 'invalid-receipts', undefined],
      [Array(BUS_INBOX_MAX_MESSAGES + 1).fill(null), 'invalid-receipts', undefined],
      [[], 'invalid-participants', undefined],
    ];
    for (const [rows, reason, receiptSite] of cases) {
      const participants = reason === 'invalid-participants' ? [participant, participant] : [];
      expect(projectBusWorkFeed(rows, participants)).toEqual({ status: 'refused', reason,
        ...(receiptSite === undefined ? {} : { receipt: receiptSite }) });
    }
  });
});

describe('work-feed view filters', () => {
  const viewJob = (over: Partial<BusWorkFeedJob> = {}): BusWorkFeedJob => ({
    id: 'job', owner: 'agent', to: 'leaders', provider: 'devin', repo: 'AshlrAI/Phantom',
    title: 'Review', claimKeys: ['repo:ashlrai/phantom'], status: 'queued', updatedAt: 100,
    postId: 'm-1', statusId: null, ...over,
  });
  const okResult = (jobs: BusWorkFeedJob[], claims?: BusWorkFeedClaims): BusWorkFeedReadResult => ({
    status: 'ok', jobs, receipts: jobs.length, skipped: 0, asOf: 'now',
    ...(claims === undefined ? {} : { claims }),
  });
  const ids = (result: BusWorkFeedReadResult) => result.status === 'ok' ? result.jobs.map(job => job.id) : result.status;

  it('normalizes --repo to the lowercase claim-key slug and refuses non-slugs', () => {
    expect(busWorkFeedRepoKey('AshlrAI/Phantom')).toBe('ashlrai/phantom');
    expect(busWorkFeedRepoKey('a/b')).toBe('a/b');
    for (const bad of ['', 'no-slash', 'a/b/c', 'a b/c', 'a//b', '/a', 'a/', 'a\nb/c']) {
      expect(busWorkFeedRepoKey(bad)).toBeUndefined();
    }
  });

  it('keeps jobs by announced repo case-insensitively and by provider', () => {
    const result = okResult([
      viewJob({ id: 'one', repo: 'AshlrAI/Phantom', provider: 'devin' }),
      viewJob({ id: 'two', repo: 'ashlrai/other', provider: 'claude' }),
      viewJob({ id: 'three', repo: 'third/repo', provider: 'devin' }),
    ]);
    expect(ids(projectBusWorkFeedView(result, { repo: 'ashlrai/phantom' }))).toEqual(['one']);
    expect(ids(projectBusWorkFeedView(result, { repo: busWorkFeedRepoKey('ASHLRAI/PHANTOM')! }))).toEqual(['one']);
    expect(ids(projectBusWorkFeedView(result, { repo: 'ashlrai/other' }))).toEqual(['two']);
    expect(ids(projectBusWorkFeedView(result, { repo: 'ghost/repo' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { provider: 'devin' }))).toEqual(['one', 'three']);
    expect(ids(projectBusWorkFeedView(result, { provider: 'claude' }))).toEqual(['two']);
    // Every dimension narrows: repo and provider compose.
    expect(ids(projectBusWorkFeedView(result, { repo: 'ashlrai/phantom', provider: 'claude' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { repo: 'ashlrai/phantom', provider: 'devin' }))).toEqual(['one']);
  });

  it('keeps jobs by the announcement priority band; a job with no band never matches', () => {
    const result = okResult([
      viewJob({ id: 'urgent', priority: 'P0' }),
      viewJob({ id: 'high', priority: 'P1' }),
      viewJob({ id: 'plain' }),
      viewJob({ id: 'low', priority: 'P3' }),
    ]);
    expect(ids(projectBusWorkFeedView(result, { priority: 'P0' }))).toEqual(['urgent']);
    expect(ids(projectBusWorkFeedView(result, { priority: 'P3' }))).toEqual(['low']);
    // Exact band equality — P1 is not "at least P1", and a job record
    // synthesized without the retained announcement names no provable band.
    expect(ids(projectBusWorkFeedView(result, { priority: 'P2' }))).toEqual([]);
    // The filter composes with the other structured filters like every dim.
    expect(ids(projectBusWorkFeedView(result, { priority: 'P0', provider: 'claude' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { priority: 'P0', status: 'queued' }))).toEqual(['urgent']);
  });

  it('keeps jobs by declared dispatch tier; a job with no spec never matches', () => {
    const result = okResult([
      viewJob({ id: 'fast', dispatch: { tier: 'fast', scope: 's', acceptance: 'a' } }),
      viewJob({ id: 'work', dispatch: { tier: 'work', scope: 's', acceptance: 'a' } }),
      viewJob({ id: 'frontier', dispatch: { tier: 'frontier', scope: 's', acceptance: 'a' } }),
      viewJob({ id: 'plain' }),
    ]);
    expect(ids(projectBusWorkFeedView(result, { tier: 'work' }))).toEqual(['work']);
    expect(ids(projectBusWorkFeedView(result, { tier: 'fast' }))).toEqual(['fast']);
    expect(ids(projectBusWorkFeedView(result, { tier: 'frontier' }))).toEqual(['frontier']);
    // A job carrying no dispatch spec declares no tier and never matches.
    expect(ids(projectBusWorkFeedView(result, { tier: 'mid' }))).toEqual([]);
    // The filter composes with the other structured filters and holds regroup.
    expect(ids(projectBusWorkFeedView(result, { tier: 'work', provider: 'claude' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { tier: 'work', status: 'queued' }))).toEqual(['work']);
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'work', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'fast', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(result.status === 'ok' ? result.jobs : [], claims), { tier: 'work' });
    expect(ids(view)).toEqual(['work']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['work']);
  });

  it('keeps only provably-claimable open jobs under --claimable and regroups holds', () => {
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'held', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
    ] };
    const result = okResult([
      viewJob({ id: 'free', claimable: true }),
      viewJob({ id: 'held', claimable: false }),
      viewJob({ id: 'unknown', claimable: null }),
      viewJob({ id: 'done', status: 'done', claimable: undefined }),
    ], claims);
    const view = projectBusWorkFeedView(result, { claimable: true });
    expect(ids(view)).toEqual(['free']);
    // The claims block stays but holds regroup under the shown job only.
    expect(view.status === 'ok' && view.claims?.holds).toEqual([]);
    // Unknown coverage and a read without the claims join never count as claimable.
    expect(ids(projectBusWorkFeedView(okResult([viewJob({ id: 'a', claimable: null })]), { claimable: true }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(okResult([viewJob({ id: 'a' })]), { claimable: true }))).toEqual([]);
  });

  it('keeps jobs whose last activity reaches the --since cutoff and regroups holds', () => {
    const jobs = [
      viewJob({ id: 'old', updatedAt: 100 }),
      viewJob({ id: 'edge', updatedAt: 200 }),
      viewJob({ id: 'new', status: 'done', updatedAt: 300 }),
    ];
    const result = okResult(jobs);
    // Inclusive like every --since bus read: updatedAt == cutoff still shows.
    expect(ids(projectBusWorkFeedView(result, { since: 200 }))).toEqual(['new', 'edge']);
    expect(ids(projectBusWorkFeedView(result, { since: 201 }))).toEqual(['new']);
    expect(ids(projectBusWorkFeedView(result, { since: 400 }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { since: 200, status: 'done' }))).toEqual(['new']);
    // Holds regroup under the jobs still shown: a hidden job's hold never lists.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'old', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'new', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { since: 200 });
    expect(ids(view)).toEqual(['new', 'edge']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['new']);
  });

  it('keeps jobs whose last activity precedes the --before cutoff and composes with --since', () => {
    const jobs = [
      viewJob({ id: 'old', updatedAt: 100 }),
      viewJob({ id: 'edge', updatedAt: 200 }),
      viewJob({ id: 'new', status: 'done', updatedAt: 300 }),
    ];
    const result = okResult(jobs);
    // Exclusive like the window's upper bound: updatedAt == cutoff drops out.
    expect(ids(projectBusWorkFeedView(result, { before: 200 }))).toEqual(['old']);
    expect(ids(projectBusWorkFeedView(result, { before: 201 }))).toEqual(['edge', 'old']);
    expect(ids(projectBusWorkFeedView(result, { before: 100 }))).toEqual([]);
    // since/before read one [since, before) window — the boundary job counts once.
    expect(ids(projectBusWorkFeedView(result, { since: 200, before: 300 }))).toEqual(['edge']);
    expect(ids(projectBusWorkFeedView(result, { since: 200, before: 200 }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { before: 250, status: 'done' }))).toEqual([]);
    // Holds regroup under the jobs still shown: a hidden job's hold never lists.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'old', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'new', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { before: 200 });
    expect(ids(view)).toEqual(['old']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['old']);
  });

  it('keeps jobs whose descriptive text carries the --contains needle', () => {
    const dispatch = { tier: 'work' as const, scope: 'Migrate the queue drain path', acceptance: 'Drain finishes green' };
    const jobs = [
      viewJob({ id: 'title', title: 'Fix the Feed drain' }),
      viewJob({ id: 'detail', title: 'Unrelated', detail: 'blocked on mailbox backlog review' }),
      viewJob({ id: 'scope', title: 'Unrelated', dispatch }),
      viewJob({ id: 'accept', title: 'Unrelated', dispatch: { ...dispatch, scope: 'Other scope', acceptance: 'queue DRAIN lands' } }),
      viewJob({ id: 'none', title: 'Polish the docs', repo: 'ashlrai/other', provider: 'claude' }),
    ];
    const result = okResult(jobs);
    // Case-insensitive substring across title, newest status detail and the
    // declared dispatch spec — the fields the job line renders.
    expect(ids(projectBusWorkFeedView(result, { contains: 'feed drain' }))).toEqual(['title']);
    expect(ids(projectBusWorkFeedView(result, { contains: 'MAILBOX BACKLOG' }))).toEqual(['detail']);
    expect(ids(projectBusWorkFeedView(result, { contains: 'queue drain path' }))).toEqual(['scope']);
    expect(ids(projectBusWorkFeedView(result, { contains: 'drain lands' }))).toEqual(['accept']);
    // Whitespace collapses on both sides, so a multi-line needle still finds its job.
    expect(ids(projectBusWorkFeedView(result, { contains: '  queue\n  drain  ' }))).toEqual(['scope', 'accept']);
    // Ids, claim keys, statuses and routing labels are structured fields with
    // their own filters — never search text.
    for (const needle of ['job', 'none', 'queued', 'devin', 'claude', 'ashlrai/phantom',
      'repo:ashlrai/phantom', 'leaders', 'agent', 'm-1']) {
      expect(ids(projectBusWorkFeedView(result, { contains: needle }))).toEqual([]);
    }
    // A blank needle narrows nothing; the needle matches the rendered clip,
    // so text clipped out of the row stays unfindable.
    expect(ids(projectBusWorkFeedView(result, { contains: '   ' }))).toEqual(['title', 'detail', 'scope', 'accept', 'none']);
    const clipped = okResult([viewJob({ id: 'long', title: `${'x'.repeat(200)}needle-tail` })]);
    expect(ids(projectBusWorkFeedView(clipped, { contains: 'needle-tail' }))).toEqual([]);
    // Matching runs over the scrubbed display text: a secret-shaped value is
    // unfindable even though the stored job keeps it.
    const secret = okResult([viewJob({ id: 'secret', title: `rotate sk-${'a'.repeat(24)} now` })]);
    expect(ids(projectBusWorkFeedView(secret, { contains: 'sk-aaaaaaaa' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(secret, { contains: 'rotate' }))).toEqual(['secret']);
    // The filter composes with the others and holds still regroup under shown jobs.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'title', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'none', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { contains: 'drain', status: 'queued' });
    expect(ids(view)).toEqual(['title', 'scope', 'accept']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['title']);
  });

  it('keeps jobs whose newest work.result reason code carries the --contains needle', () => {
    const result = (reason: string) =>
      ({ id: 'm-r', from: 'agent:worker', outcome: 'failed' as const, reason, receivedAt: 150 });
    const jobs = [
      viewJob({ id: 'tests-red', result: result('tests-red') }),
      viewJob({ id: 'quota', result: result('quota-exceeded') }),
      viewJob({ id: 'no-reason', result: { id: 'm-r2', from: 'agent:worker', outcome: 'complete', receivedAt: 150 } }),
      viewJob({ id: 'no-result' }),
    ];
    const feed = okResult(jobs);
    // The reason code is the same scrubbed, display-clipped text the job
    // line renders as reason=<code> — a contains match is always visible
    // in the row it selects, case-insensitive like every other needle.
    expect(ids(projectBusWorkFeedView(feed, { contains: 'tests-red' }))).toEqual(['tests-red']);
    expect(ids(projectBusWorkFeedView(feed, { contains: 'QUOTA' }))).toEqual(['quota']);
    expect(ids(projectBusWorkFeedView(feed, { contains: 'reason' }))).toEqual([]);
    // A job whose result carries no reason, and a job with no result at
    // all, never match — unknown stays out of a positive filter.
    for (const needle of ['complete', 'failed', 'reserved', 'admitted']) {
      expect(ids(projectBusWorkFeedView(feed, { contains: needle }))).toEqual([]);
    }
    // The needle still composes with --result: outcome stays structured,
    // reason stays text — "failed jobs whose reason mentions quota".
    expect(ids(projectBusWorkFeedView(feed, { contains: 'quota', result: 'failed' }))).toEqual(['quota']);
    expect(ids(projectBusWorkFeedView(feed, { contains: 'quota', result: 'complete' }))).toEqual([]);
  });

  it('keeps jobs announced to group:<channel>:* under every topic', () => {
    const result = okResult([
      viewJob({ id: 'room-a', to: 'group:release:general', updatedAt: 400 }),
      viewJob({ id: 'room-a-topic', to: 'group:release:deploy', updatedAt: 300 }),
      viewJob({ id: 'room-b', to: 'group:ops:deploy', updatedAt: 200 }),
      viewJob({ id: 'direct', to: 'agent:nova', updatedAt: 100 }),
      viewJob({ id: 'leaders', to: 'leaders', updatedAt: 50 }),
    ]);
    // The room's whole traffic under every topic — the same group:<name>:
    // prefix agents bus inbox --channel, channel read and phm messages
    // --channel match on the raw routing label.
    expect(ids(projectBusWorkFeedView(result, { channel: 'release' }))).toEqual(['room-a', 'room-a-topic']);
    expect(ids(projectBusWorkFeedView(result, { channel: 'ops' }))).toEqual(['room-b']);
    expect(ids(projectBusWorkFeedView(result, { channel: 'ghost' }))).toEqual([]);
    // The prefix needs the topic separator: a lookalike label that merely
    // starts with the room name never matches, and case stays exact.
    expect(ids(projectBusWorkFeedView(result, { channel: 'release2' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(okResult([viewJob({ id: 'x', to: 'group:Release:general' })]), { channel: 'release' }))).toEqual([]);
    // The filter composes with the others and holds still regroup under shown jobs.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'room-a', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'leaders', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(result.status === 'ok' ? result.jobs : [], claims), { channel: 'release' });
    expect(ids(view)).toEqual(['room-a', 'room-a-topic']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['room-a']);
  });

  it('keeps jobs announced to group:<room>:<topic> under the exact topic component', () => {
    const result = okResult([
      viewJob({ id: 'release-general', to: 'group:release:general', updatedAt: 500 }),
      viewJob({ id: 'release-deploy', to: 'group:release:deploy', updatedAt: 400 }),
      viewJob({ id: 'ops-deploy', to: 'group:ops:deploy', updatedAt: 300 }),
      viewJob({ id: 'bare-room', to: 'group:release', updatedAt: 200 }),
      viewJob({ id: 'deep-label', to: 'group:release:deploy:extra', updatedAt: 150 }),
      viewJob({ id: 'empty-room', to: 'group::deploy', updatedAt: 100 }),
      viewJob({ id: 'bad-room', to: 'group:Release:deploy', updatedAt: 90 }),
      viewJob({ id: 'direct', to: 'agent:nova', updatedAt: 80 }),
      viewJob({ id: 'leaders', to: 'leaders', updatedAt: 70 }),
    ]);
    // The topic component matches across every room — the same
    // groupAddressTopicOf parse work next --topic and comms bus next --topic
    // apply on the raw routing label.
    expect(ids(projectBusWorkFeedView(result, { topic: 'deploy' }))).toEqual(['release-deploy', 'ops-deploy']);
    expect(ids(projectBusWorkFeedView(result, { topic: 'general' }))).toEqual(['release-general']);
    expect(ids(projectBusWorkFeedView(result, { topic: 'ghost' }))).toEqual([]);
    // Only a well-formed two-component group address carries a topic: a bare
    // group:<room>, a deeper label, an empty or malformed component and every
    // non-group label resolve to no topic and never match.
    for (const id of ['bare-room', 'deep-label', 'empty-room', 'bad-room', 'direct', 'leaders']) {
      for (const topic of ['deploy', 'general', 'release', 'extra']) {
        expect(ids(projectBusWorkFeedView(result, { topic }))).not.toContain(id);
      }
    }
    // The match is exact and case-sensitive like every other feed filter.
    expect(ids(projectBusWorkFeedView(result, { topic: 'Deploy' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { topic: 'deploy2' }))).toEqual([]);
    // It composes with --channel into one room AND one topic, and holds
    // still regroup under the shown jobs only.
    expect(ids(projectBusWorkFeedView(result, { channel: 'release', topic: 'deploy' }))).toEqual(['release-deploy']);
    expect(ids(projectBusWorkFeedView(result, { channel: 'ops', topic: 'deploy' }))).toEqual(['ops-deploy']);
    expect(ids(projectBusWorkFeedView(result, { channel: 'release', topic: 'general' }))).toEqual(['release-general']);
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'release-deploy', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'ops-deploy', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(result.status === 'ok' ? result.jobs : [], claims), { topic: 'deploy' });
    expect(ids(view)).toEqual(['release-deploy', 'ops-deploy']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['release-deploy', 'ops-deploy']);
  });

  it('keeps jobs whose newest work.result citation carries the --result outcome', () => {
    const report = (outcome: 'reserved' | 'admitted' | 'complete' | 'failed') =>
      ({ id: 'm-r', from: 'agent:worker', outcome, receivedAt: 150 });
    const jobs = [
      viewJob({ id: 'done-report', status: 'running', result: report('complete') }),
      viewJob({ id: 'failed-report', result: { ...report('failed'), reason: 'tests-red' } }),
      viewJob({ id: 'reserved-report', result: report('reserved') }),
      viewJob({ id: 'no-report' }),
    ];
    const result = okResult(jobs);
    // The citation's outcome is the match — reported evidence that never
    // moved the job's status, so a complete report on a running job surfaces.
    expect(ids(projectBusWorkFeedView(result, { result: 'complete' }))).toEqual(['done-report']);
    expect(ids(projectBusWorkFeedView(result, { result: 'failed' }))).toEqual(['failed-report']);
    expect(ids(projectBusWorkFeedView(result, { result: 'reserved' }))).toEqual(['reserved-report']);
    expect(ids(projectBusWorkFeedView(result, { result: 'admitted' }))).toEqual([]);
    // A job with no retained result never matches — unknown stays out.
    for (const outcome of ['reserved', 'admitted', 'complete', 'failed'] as const) {
      expect(ids(projectBusWorkFeedView(result, { result: outcome }))).not.toContain('no-report');
    }
    // The filter composes with the others and holds still regroup under shown jobs.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'done-report', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'no-report', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { result: 'complete', status: 'running' });
    expect(ids(view)).toEqual(['done-report']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['done-report']);
  });

  it('keeps only jobs whose newest work.result diverges from the last status move under --diverged', () => {
    const report = (outcome: 'reserved' | 'admitted' | 'complete' | 'failed', receivedAt: number) =>
      ({ id: `m-${outcome}-${receivedAt}`, from: 'agent:worker', outcome, receivedAt });
    const jobs = [
      // A terminal report newer than the last status move on an open job —
      // the reported-done-but-unreconciled verdict the unified inbox shares.
      viewJob({ id: 'diverged', status: 'running', updatedAt: 100, result: report('complete', 200) }),
      viewJob({ id: 'diverged-failed', result: report('failed', 150) }),
      // The last status already reflects the report — or shares its instant.
      viewJob({ id: 'reflected', status: 'running', updatedAt: 300, result: report('complete', 200) }),
      viewJob({ id: 'same-instant', updatedAt: 200, result: report('complete', 200) }),
      // In-flight outcomes never diverge.
      viewJob({ id: 'in-flight', result: report('admitted', 200) }),
      viewJob({ id: 'reserved-report', result: report('reserved', 200) }),
      // A job already terminal has reconciled; no result has nothing to diverge.
      viewJob({ id: 'done', status: 'done', updatedAt: 50, result: report('complete', 200) }),
      viewJob({ id: 'no-report' }),
    ];
    const result = okResult(jobs);
    expect(ids(projectBusWorkFeedView(result, { diverged: true }))).toEqual(['diverged', 'diverged-failed']);
    // The verdict needs no claims join and composes with the other filters.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'diverged', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'no-report', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { diverged: true, result: 'complete' });
    expect(ids(view)).toEqual(['diverged']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['diverged']);
    expect(ids(projectBusWorkFeedView(result, { diverged: true, status: 'running' }))).toEqual(['diverged']);
    expect(ids(projectBusWorkFeedView(result, { diverged: true, result: 'failed' }))).toEqual(['diverged-failed']);
  });

  it('keeps jobs whose retained envelope citations include the --id wire id', () => {
    const jobs = [
      viewJob({ id: 'one', postId: 'm-post-1', statusId: 'm-status-1',
        result: { id: 'm-res-1', from: 'agent:worker', outcome: 'complete', receivedAt: 150 } }),
      viewJob({ id: 'two', postId: 'm-post-2', statusId: 'm-status-2' }),
      viewJob({ id: 'three', postId: 'm-post-3', statusId: null }),
    ];
    const result = okResult(jobs);
    // Every citation slot matches: the work.post announcement, the newest
    // work.status receipt and the newest work.result receipt.
    for (const id of ['m-post-1', 'm-status-1', 'm-res-1']) {
      expect(ids(projectBusWorkFeedView(result, { id }))).toEqual(['one']);
    }
    expect(ids(projectBusWorkFeedView(result, { id: 'm-post-2' }))).toEqual(['two']);
    expect(ids(projectBusWorkFeedView(result, { id: 'm-status-2' }))).toEqual(['two']);
    // A job with no status or result still matches on its postId; an id
    // nothing on the feed cites is an honest empty match, never a job.
    expect(ids(projectBusWorkFeedView(result, { id: 'm-post-3' }))).toEqual(['three']);
    expect(ids(projectBusWorkFeedView(result, { id: 'm-gone' }))).toEqual([]);
    // The match is exact wire-id equality — never a substring, a job id or
    // a body citation.
    for (const id of ['m-post', 'one', 'm-1']) {
      expect(ids(projectBusWorkFeedView(result, { id }))).toEqual([]);
    }
    // The filter composes with the others and holds still regroup under shown jobs.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'one', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'two', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { id: 'm-status-2', status: 'queued' });
    expect(ids(view)).toEqual(['two']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['two']);
  });

  it('keeps jobs whose announced claimKeys overlap the --key claim key', () => {
    const jobs = [
      viewJob({ id: 'repo-job', claimKeys: ['repo:ashlrai/phantom'] }),
      viewJob({ id: 'path-job', claimKeys: ['path:ashlrai/phantom:src/**'] }),
      viewJob({ id: 'queue-job', claimKeys: ['queue:job-9'] }),
      viewJob({ id: 'pr-job', claimKeys: ['pr:ashlrai/phantom#42'] }),
      viewJob({ id: 'other-repo', claimKeys: ['repo:ashlrai/other', 'path:ashlrai/other:src/**'] }),
      viewJob({ id: 'keyless', claimKeys: [] }),
    ];
    const result = okResult(jobs);
    // A repo: query matches repo: and path: declarations in that repo only.
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'repo:ashlrai/phantom' }))).toEqual(['repo-job', 'path-job']);
    // Repo names compare case-insensitively — parseClaimKey lowercases them.
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'repo:AshlrAI/Phantom' }))).toEqual(['repo-job', 'path-job']);
    // A path: query matches overlapping path globs in that repo plus the
    // covering whole-repo repo: claim — a disjoint glob drops the path job
    // but the repo claim still covers it.
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'path:ashlrai/phantom:src/core/**' }))).toEqual(['repo-job', 'path-job']);
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'path:ashlrai/phantom:docs/**' }))).toEqual(['repo-job']);
    // queue:/pr: queries match same-kind keys only — other kinds never cross.
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'queue:job-9' }))).toEqual(['queue-job']);
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'pr:ashlrai/phantom#42' }))).toEqual(['pr-job']);
    // A well-formed key nothing overlaps is an honest empty match, and a
    // job declaring no keys never matches — never a widened one.
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'repo:ghost/repo' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'queue:job-1' }))).toEqual([]);
    expect(ids(projectBusWorkFeedView(result, { claimKey: 'path:ashlrai/other:src/**' }))).toEqual(['other-repo']);
    // The filter composes with the others and holds still regroup under shown jobs.
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'repo-job', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'queue-job', claimKey: 'queue:job-9', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    const view = projectBusWorkFeedView(okResult(jobs, claims), { claimKey: 'repo:ashlrai/phantom', status: 'queued' });
    expect(ids(view)).toEqual(['repo-job', 'path-job']);
    expect(view.status === 'ok' && view.claims?.holds.map(hold => hold.jobId)).toEqual(['repo-job']);
  });

  it('matches --to under the pending-work addressed rule: identity labels plus member channels', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-feed-to-'));
    try {
      for (const handle of ['atlas', 'nova', 'orion']) {
        expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
      }
      expect(createAgentChannel({ name: 'release', createdBy: 'atlas', members: ['nova'] }, { root }).status).toBe('created');
      expect(createAgentChannel({ name: 'ops', createdBy: 'orion' }, { root }).status).toBe('created');
      const result = okResult([
        viewJob({ id: 'chan', to: 'group:release:general', owner: 'agent:atlas', updatedAt: 400 }),
        viewJob({ id: 'direct', to: 'agent:nova', owner: 'agent:atlas', updatedAt: 300 }),
        viewJob({ id: 'ops', to: 'group:ops:deploy', owner: 'agent:atlas', updatedAt: 200 }),
        viewJob({ id: 'bare', to: 'nova', owner: 'agent:atlas', updatedAt: 100 }),
        viewJob({ id: 'caseenv', to: 'Nova', owner: 'agent:atlas', updatedAt: 50 }),
      ]);
      const shown = (agent: string, at: string = root): string[] => {
        const view = projectBusWorkFeedView(result, { toMatch: busWorkFeedPendingToMatcher(agent, { root: at }) });
        if (view.status !== 'ok') throw new Error('expected an ok view');
        return view.jobs.map(job => job.id).sort();
      };
      // nova is a release member: the channel announcement, the agent:-label
      // post, the bare-label post and the case-folded 'Nova' address all reach
      // her — the envelope label resolves through the registry's label rule —
      // while the ops-channel post does not.
      expect(shown('nova')).toEqual(['bare', 'caseenv', 'chan', 'direct']);
      // 'Nova' is no registered handle, alias, id or agent: address, so as an
      // agent ref it resolves to no identity and keeps exact-label matching:
      // only the job literally addressed 'Nova' shows, never nova's channel or
      // label work — the same unresolvable-ref rule 'ghost' already follows.
      expect(shown('Nova')).toEqual(['caseenv']);
      // atlas posted every job herself: her own channel posts are not pending
      // work addressed to her, and she belongs to no ops channel — nothing shows.
      expect(shown('atlas')).toEqual([]);
      // orion belongs to ops only: atlas's ops-channel post reaches him.
      expect(shown('orion')).toEqual(['ops']);
      // A literal group address still filters exactly, and an unresolvable
      // ref keeps exact-label matching — 'ghost' addresses nothing here.
      expect(shown('group:release:general')).toEqual(['chan']);
      expect(shown('ghost')).toEqual([]);
      // An unreadable registry never widens: 'nova' falls back to the literal
      // label, so only the bare 'nova' address matches, not 'agent:nova'.
      const bad = mkdtempSync(join(tmpdir(), 'bus-feed-to-bad-'));
      try {
        mkdirSync(join(bad, 'agent-identities'), { mode: 0o700 });
        writeFileSync(join(bad, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
        expect(shown('nova', bad)).toEqual(['bare']);
      } finally { rmSync(bad, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps only the --to agent and --with peer exchange on the announcement endpoints, either direction', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-feed-with-'));
    try {
      for (const handle of ['atlas', 'nova', 'ghost']) {
        expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
      }
      const result = okResult([
        // The exchange's two legs: peer -> agent and agent -> peer.
        viewJob({ id: 'in', owner: 'agent:nova', to: 'agent:atlas', updatedAt: 500 }),
        viewJob({ id: 'out', owner: 'agent:atlas', to: 'agent:nova', updatedAt: 400 }),
        // Same recipient, third-party announcer: not the exchange.
        viewJob({ id: 'third', owner: 'agent:ghost', to: 'agent:atlas', updatedAt: 300 }),
        // A room-addressed announcement: a group: address is never an identity label.
        viewJob({ id: 'room', owner: 'agent:nova', to: 'group:eng:alerts', updatedAt: 200 }),
        // The agent's own announcement to herself pairs no peer.
        viewJob({ id: 'self', owner: 'agent:atlas', to: 'agent:atlas', updatedAt: 100 }),
      ]);
      const shown = (agent: string, peer: string, at: string = root,
        extra: Parameters<typeof projectBusWorkFeedView>[1] = {}): string[] => {
        const view = projectBusWorkFeedView(result, {
          toMatch: busWorkFeedPendingToMatcher(agent, { root: at }),
          withMatch: busWorkFeedExchangeMatcher(agent, peer, { root: at }), ...extra });
        if (view.status !== 'ok') throw new Error('expected an ok view');
        return view.jobs.map(job => job.id);
      };
      // Both legs of the atlas<->nova exchange list, newest first.
      expect(shown('atlas', 'nova')).toEqual(['in', 'out']);
      // Refs resolve through the registry like every bus address filter —
      // handle, agent: address and alias spellings name the same exchange.
      expect(shown('agent:atlas', 'agent:nova')).toEqual(['in', 'out']);
      // The pairwise replaces the --to pending-address predicate, so the
      // agent's own outbound leg lists even though its announcement was
      // addressed to the peer — `--to atlas` alone would never show it.
      expect(shown('atlas', 'nova', root, { withMatch: undefined })).toEqual(['in', 'third', 'self']);
      const addressedOnly = projectBusWorkFeedView(result, {
        toMatch: busWorkFeedPendingToMatcher('atlas', { root }) });
      expect(ids(addressedOnly)).toEqual(['in', 'third', 'self']);
      // The pairwise names whichever peer the exchange is with: atlas<->ghost
      // keeps the third-party leg that atlas<->nova excluded.
      expect(shown('atlas', 'ghost')).toEqual(['third']);
      // A peer nothing pairs with is an honest empty match — an unresolvable
      // ref keeps exact-label matching and never widens.
      expect(shown('atlas', 'phantom')).toEqual([]);
      // --owner still composes inside the exchange: nova's announcements only.
      expect(shown('atlas', 'nova', root, { ownerMatch: busWorkFeedOwnerMatcher('nova', { root }) }))
        .toEqual(['in']);
      // An unreadable registry never widens: 'nova' falls back to the literal
      // label, so only announcements literally naming 'nova'/'atlas' pair.
      const bad = mkdtempSync(join(tmpdir(), 'bus-feed-with-bad-'));
      try {
        mkdirSync(join(bad, 'agent-identities'), { mode: 0o700 });
        writeFileSync(join(bad, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
        expect(shown('agent:atlas', 'agent:nova', bad)).toEqual(['in', 'out']);
        expect(shown('atlas', 'nova', bad)).toEqual([]);
      } finally { rmSync(bad, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('matches --owner under the same exact-ref rule: the ref resolves exactly, owner labels still fold', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-feed-owner-'));
    try {
      expect(registerAgentIdentity({ handle: 'atlas', aliases: ['a-cloud'] }, { root }).status).toBe('created');
      expect(registerAgentIdentity({ handle: 'nova' }, { root }).status).toBe('created');
      const result = okResult([
        viewJob({ id: 'handle', owner: 'agent:atlas', updatedAt: 400 }),
        viewJob({ id: 'alias', owner: 'a-cloud', updatedAt: 300 }),
        viewJob({ id: 'caseenv', owner: 'Atlas', updatedAt: 200 }),
        viewJob({ id: 'other', owner: 'agent:nova', updatedAt: 100 }),
      ]);
      const shown = (owner: string, at: string = root): string[] => {
        const view = projectBusWorkFeedView(result, { ownerMatch: busWorkFeedOwnerMatcher(owner, { root: at }) });
        if (view.status !== 'ok') throw new Error('expected an ok view');
        return view.jobs.map(job => job.id).sort();
      };
      // atlas and every spelling of her identity announce her jobs; the
      // case-folded 'Atlas' owner label resolves through the registry too.
      for (const ref of ['atlas', 'a-cloud', 'agent:atlas']) {
        expect(shown(ref)).toEqual(['alias', 'caseenv', 'handle']);
      }
      // 'Atlas' names no registered label exactly, so as an owner ref it keeps
      // exact-label matching: only the job literally owned 'Atlas' shows —
      // never the identity's handle or alias announcements.
      expect(shown('Atlas')).toEqual(['caseenv']);
      expect(shown('ghost')).toEqual([]);
      // An unreadable registry never widens: 'atlas' falls back to the literal
      // owner label, so only a job literally owned 'atlas' could match — here
      // none does, while the literal 'agent:atlas' ref still finds its row.
      const bad = mkdtempSync(join(tmpdir(), 'bus-feed-owner-bad-'));
      try {
        mkdirSync(join(bad, 'agent-identities'), { mode: 0o700 });
        writeFileSync(join(bad, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
        expect(shown('atlas', bad)).toEqual([]);
        expect(shown('agent:atlas', bad)).toEqual(['handle']);
      } finally { rmSync(bad, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('matches --exclude-owner under the same identity-label rule, inverted', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-feed-exclude-owner-'));
    try {
      expect(registerAgentIdentity({ handle: 'atlas', aliases: ['a-cloud'] }, { root }).status).toBe('created');
      expect(registerAgentIdentity({ handle: 'nova' }, { root }).status).toBe('created');
      const result = okResult([
        viewJob({ id: 'handle', owner: 'agent:atlas', updatedAt: 400 }),
        viewJob({ id: 'alias', owner: 'a-cloud', updatedAt: 300 }),
        viewJob({ id: 'caseenv', owner: 'Atlas', updatedAt: 200 }),
        viewJob({ id: 'other', owner: 'agent:nova', updatedAt: 100 }),
      ]);
      const shown = (owner: string, at: string = root): string[] => {
        const view = projectBusWorkFeedView(result, { excludeOwnerMatch: busWorkFeedOwnerMatcher(owner, { root: at }) });
        if (view.status !== 'ok') throw new Error('expected an ok view');
        return view.jobs.map(job => job.id).sort();
      };
      // atlas and every spelling of her identity are excluded — the
      // case-folded 'Atlas' owner label still resolves to her identity, so
      // only nova's job survives.
      for (const ref of ['atlas', 'a-cloud', 'agent:atlas']) {
        expect(shown(ref)).toEqual(['other']);
      }
      // 'Atlas' names no registered label exactly, so as an exclude ref it
      // keeps exact-label matching: only the job literally owned 'Atlas'
      // drops — the identity's handle and alias announcements survive.
      expect(shown('Atlas')).toEqual(['alias', 'handle', 'other']);
      expect(shown('ghost')).toEqual(['alias', 'caseenv', 'handle', 'other']);
      // The pair composes include-then-exclude like every sender filter.
      const both = projectBusWorkFeedView(result, {
        ownerMatch: busWorkFeedOwnerMatcher('atlas', { root }),
        excludeOwnerMatch: busWorkFeedOwnerMatcher('atlas', { root }),
      });
      expect(ids(both)).toEqual([]);
      const narrowed = projectBusWorkFeedView(result, {
        ownerMatch: busWorkFeedOwnerMatcher('atlas', { root }),
        excludeOwnerMatch: busWorkFeedOwnerMatcher('nova', { root }),
      });
      expect(ids(narrowed)).toEqual(['handle', 'alias', 'caseenv']);
      // An unreadable registry never widens: 'atlas' falls back to the
      // literal owner label, so only a job literally owned 'atlas' would
      // drop — here none does, while the literal 'agent:atlas' ref still
      // excludes its own row.
      const bad = mkdtempSync(join(tmpdir(), 'bus-feed-exclude-owner-bad-'));
      try {
        mkdirSync(join(bad, 'agent-identities'), { mode: 0o700 });
        writeFileSync(join(bad, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
        expect(shown('atlas', bad)).toEqual(['alias', 'caseenv', 'handle', 'other']);
        expect(shown('agent:atlas', bad)).toEqual(['alias', 'caseenv', 'other']);
      } finally { rmSync(bad, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('matches --holder over the claims join hold owners under the same identity-label rule', () => {
    const root = mkdtempSync(join(tmpdir(), 'bus-feed-holder-'));
    try {
      expect(registerAgentIdentity({ handle: 'atlas', aliases: ['a-cloud'] }, { root }).status).toBe('created');
      expect(registerAgentIdentity({ handle: 'nova' }, { root }).status).toBe('created');
      const jobs = [
        viewJob({ id: 'held-handle', owner: 'agent:nova', updatedAt: 400 }),
        viewJob({ id: 'held-alias', owner: 'agent:nova', updatedAt: 300 }),
        viewJob({ id: 'held-mixed', owner: 'agent:nova', updatedAt: 200 }),
        viewJob({ id: 'free', owner: 'agent:nova', updatedAt: 100 }),
      ];
      const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
        { jobId: 'held-handle', claimKey: 'repo:ashlrai/phantom', owner: 'agent:atlas', leaseUntil: 500,
          origin: 'resource', sourceId: 'work:x' },
        { jobId: 'held-alias', claimKey: 'repo:ashlrai/phantom', owner: 'a-cloud', leaseUntil: 500,
          origin: 'resource', sourceId: 'work:y' },
        // One matching hold is enough: 'held-mixed' also carries a nova hold.
        { jobId: 'held-mixed', claimKey: 'repo:ashlrai/phantom', owner: 'atlas', leaseUntil: 500,
          origin: 'resource', sourceId: 'work:z' },
        { jobId: 'held-mixed', claimKey: 'queue:q', owner: 'agent:nova', leaseUntil: 500,
          origin: 'queue', sourceId: 'work:w' },
        // A hold on a job the feed does not list never fabricates a match.
        { jobId: 'ghost', claimKey: 'repo:ashlrai/phantom', owner: 'agent:atlas', leaseUntil: 500,
          origin: 'resource', sourceId: 'work:g' },
      ] };
      const result = okResult(jobs, claims);
      const shown = (holder: string, at: string = root): string[] => {
        const view = projectBusWorkFeedView(result, { holderMatch: busWorkFeedHolderMatcher(holder, { root: at }) });
        if (view.status !== 'ok') throw new Error('expected an ok view');
        return view.jobs.map(job => job.id).sort();
      };
      // atlas and every spelling of her identity hold all three jobs — the
      // hold rows' recorded owner labels resolve through the registry.
      for (const ref of ['atlas', 'a-cloud', 'agent:atlas']) {
        expect(shown(ref)).toEqual(['held-alias', 'held-handle', 'held-mixed']);
      }
      // nova holds only 'held-mixed' — her other holds sit on jobs she does
      // not hold, and 'free' carries no hold at all.
      expect(shown('nova')).toEqual(['held-mixed']);
      expect(shown('ghost')).toEqual([]);
      // Holds regroup under the shown jobs only.
      const atlasView = projectBusWorkFeedView(result, { holderMatch: busWorkFeedHolderMatcher('atlas', { root }) });
      expect(atlasView.status === 'ok' && atlasView.claims?.holds.map(hold => hold.jobId).sort())
        .toEqual(['held-alias', 'held-handle', 'held-mixed', 'held-mixed']);
      // The filter composes with the other dimensions like every feed filter.
      const composed = projectBusWorkFeedView(result, {
        holderMatch: busWorkFeedHolderMatcher('atlas', { root }), status: 'done' });
      expect(ids(composed)).toEqual([]);
      const composedHit = projectBusWorkFeedView(result, {
        holderMatch: busWorkFeedHolderMatcher('nova', { root }), status: 'queued' });
      expect(ids(composedHit)).toEqual(['held-mixed']);
      // A read without the claims join decides over an empty hold set —
      // honest empty, never a guessed holder.
      expect(ids(projectBusWorkFeedView(okResult(jobs), { holderMatch: busWorkFeedHolderMatcher('atlas', { root }) }))).toEqual([]);
      // An unavailable hold table is equally honest: claims.source says so
      // and no job lists.
      const unavailable = okResult(jobs, { source: 'unavailable', truncated: false, holds: [] });
      expect(ids(projectBusWorkFeedView(unavailable, { holderMatch: busWorkFeedHolderMatcher('atlas', { root }) }))).toEqual([]);
      // An unresolvable ref or unreadable registry keeps exact-label
      // matching — 'Atlas' names no registered label, so only a hold row
      // literally owned 'Atlas' would match; none does.
      expect(shown('Atlas')).toEqual([]);
      const bad = mkdtempSync(join(tmpdir(), 'bus-feed-holder-bad-'));
      try {
        mkdirSync(join(bad, 'agent-identities'), { mode: 0o700 });
        writeFileSync(join(bad, 'agent-identities', 'registry.json'), '{invalid', { mode: 0o600 });
        // Exact-label fallback: 'atlas' finds only the hold literally owned
        // 'atlas' (held-mixed); 'agent:atlas' finds only the hold literally
        // owned 'agent:atlas' (held-handle) — never the alias rows.
        expect(shown('atlas', bad)).toEqual(['held-mixed']);
        expect(shown('agent:atlas', bad)).toEqual(['held-handle']);
      } finally { rmSync(bad, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('passes non-ok reads through untouched', () => {
    const refused: BusWorkFeedReadResult = { status: 'refused', reason: 'duplicate-job', receipts: 2, skipped: 0, asOf: 'now' };
    expect(projectBusWorkFeedView(refused, { repo: 'a/b', provider: 'devin', claimable: true, since: 1, before: 2, contains: 'x' })).toBe(refused);
  });

  it('pages the filtered view with honest matched/omitted counts and regrouped holds', () => {
    const jobs = [
      viewJob({ id: 'new', status: 'done', updatedAt: 300 }),
      viewJob({ id: 'mid', updatedAt: 200 }),
      viewJob({ id: 'old', updatedAt: 100 }),
    ];
    const claims: BusWorkFeedClaims = { source: 'available', truncated: false, holds: [
      { jobId: 'new', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:x' },
      { jobId: 'old', claimKey: 'repo:ashlrai/phantom', owner: 'holder', leaseUntil: 200,
        origin: 'resource', sourceId: 'work:y' },
    ] };
    // The view sorts newest-first; the page keeps that order and counts honestly.
    const view = projectBusWorkFeedView(okResult(jobs, claims));
    const paged = sliceBusWorkFeedView(view, 2);
    expect(paged.status).toBe('ok');
    if (paged.status !== 'ok' || !('matched' in paged)) throw new Error('expected a paged ok view');
    expect(paged.jobs.map(job => job.id)).toEqual(['new', 'mid']);
    expect(paged.matched).toBe(3);
    expect(paged.omitted).toBe(1);
    // Holds regroup under the shown jobs only — the hidden job's hold never lists.
    expect(paged.claims?.holds.map(hold => hold.jobId)).toEqual(['new']);
    // A page wider than the match reports zero omitted; non-ok reads pass through.
    const wide = sliceBusWorkFeedView(view, 200);
    expect(wide.status === 'ok' && 'matched' in wide && wide.omitted).toBe(0);
    const refused: BusWorkFeedReadResult = { status: 'refused', reason: 'duplicate-job', receipts: 2, skipped: 0, asOf: 'now' };
    expect(sliceBusWorkFeedView(refused, 1)).toBe(refused);
    // The human footer names the page when one was taken.
    expect(formatBusWorkFeed(paged).at(-1)).toContain('matched=3 omitted=1');
    expect(formatBusWorkFeed(view).at(-1)).not.toContain('matched=');
  });
});

describe('work-feed job line rendering', () => {
  const feedJob = (over: Partial<BusWorkFeedJob> = {}): BusWorkFeedJob => ({
    id: 'job', owner: 'agent', to: 'leaders', provider: 'devin', repo: 'a/b',
    title: 'Review', claimKeys: ['repo:a/b'], status: 'queued', updatedAt: 100,
    postId: 'm-1', statusId: null, ...over,
  });

  it('renders the declared dispatch spec on the job line and feed', () => {
    const job = feedJob({ dispatch: { tier: 'work', scope: 'the scope', acceptance: 'the check' } });
    expect(formatBusWorkFeedJob(job))
      .toContain('repo=a/b tier=work scope="the scope" acceptance="the check" keys=repo:a/b');
    expect(formatBusWorkFeed({ status: 'ok', jobs: [job], receipts: 1, skipped: 0, asOf: 'now' }).join('\n'))
      .toContain('tier=work scope="the scope" acceptance="the check"');
  });

  it('renders the announcement priority band on the job line and omits it when absent', () => {
    expect(formatBusWorkFeedJob(feedJob({ priority: 'P0' }))).toContain('repo=a/b priority=P0 keys=repo:a/b');
    expect(formatBusWorkFeed({ status: 'ok', jobs: [feedJob({ priority: 'P1' })], receipts: 1, skipped: 0, asOf: 'now' }).join('\n'))
      .toContain('priority=P1');
    // A job record carrying no band prints no placeholder — unknown stays absent.
    expect(formatBusWorkFeedJob(feedJob())).not.toContain('priority=');
  });

  it('omits every dispatch field when the post carried no spec', () => {
    const line = formatBusWorkFeedJob(feedJob());
    expect(line).not.toContain('tier=');
    expect(line).not.toContain('scope=');
    expect(line).not.toContain('acceptance=');
    expect(busWorkJobDispatch(undefined)).toBe('');
  });

  it('renders the newest work.result report on the job line and feed', () => {
    const job = feedJob({ status: 'running',
      result: { id: 'm-9', from: 'agent:worker', outcome: 'complete',
        reason: 'paths-not-allowed', receivedAt: 100 } });
    expect(formatBusWorkFeedJob(job)).toContain(
      'result=complete reason=paths-not-allowed by=agent:worker at=1970-01-01T00:00:00.100Z receipt=m-9');
    expect(formatBusWorkFeed({ status: 'ok', jobs: [job], receipts: 1, skipped: 0, asOf: 'now' }).join('\n'))
      .toContain('receipt=m-9');
    // No retained result: the suffix stays absent entirely, never a placeholder.
    expect(formatBusWorkFeedJob(feedJob())).not.toContain('result=');
  });

  it('marks a diverged job with a trailing diverged on the job line and feed', () => {
    // The same busWorkJobDivergedResult verdict --diverged filters on: a
    // terminal result newer than the last status move while the job still
    // reads open ends the line with ` diverged`, the marker work mine's job
    // lines already keep — so a feed row names the owed reconciliation
    // without a second filtered read.
    const diverged = feedJob({ status: 'running', updatedAt: 100,
      result: { id: 'm-9', from: 'agent:worker', outcome: 'complete', receivedAt: 200 } });
    expect(formatBusWorkFeedJob(diverged)).toMatch(/receipt=m-9 diverged$/);
    expect(formatBusWorkFeed({ status: 'ok', jobs: [diverged], receipts: 1, skipped: 0, asOf: 'now' }).join('\n'))
      .toContain('receipt=m-9 diverged');
    // A result the last status already reflects, an in-flight outcome, a
    // terminal job and a job with no result never mark — absent, never a
    // `diverged=no` passed off as a verdict.
    expect(formatBusWorkFeedJob(feedJob({ status: 'running', updatedAt: 300,
      result: { id: 'm-9', from: 'agent:worker', outcome: 'complete', receivedAt: 200 } }))).not.toContain('diverged');
    expect(formatBusWorkFeedJob(feedJob({ status: 'running', updatedAt: 100,
      result: { id: 'm-9', from: 'agent:worker', outcome: 'admitted', receivedAt: 200 } }))).not.toContain('diverged');
    expect(formatBusWorkFeedJob(feedJob({ status: 'done', updatedAt: 50,
      result: { id: 'm-9', from: 'agent:worker', outcome: 'complete', receivedAt: 200 } }))).not.toContain('diverged');
    expect(formatBusWorkFeedJob(feedJob())).not.toContain('diverged');
  });

  it('clips and single-lines dispatch text like every other feed field', () => {
    const tag = busWorkJobDispatch({ tier: 'fast', scope: `start ${'x'.repeat(300)}`, acceptance: 'one\ntwo' });
    expect(tag).toContain('tier=fast');
    const scope = tag.match(/scope="([^"]*)"/)?.[1] ?? '';
    expect(scope).toHaveLength(200);
    expect(scope.endsWith('…')).toBe(true);
    expect(tag).toContain('acceptance="one two"');
  });
});

describe('busWorkJobDivergedResult', () => {
  const job = (over: Partial<BusWorkFeedJob> = {}): BusWorkFeedJob => ({
    id: 'job', owner: 'agent', to: 'leaders', provider: 'devin', repo: 'a/b',
    title: 'Review', claimKeys: ['repo:a/b'], status: 'queued', updatedAt: 100,
    postId: 'm-1', statusId: null, ...over,
  });
  const result = (outcome: 'reserved' | 'admitted' | 'complete' | 'failed', receivedAt: number) =>
    ({ id: 'm-9', from: 'agent:worker', outcome, receivedAt });

  it('returns the citation only for a terminal outcome newer than the last status move', () => {
    expect(busWorkJobDivergedResult(job({ result: result('complete', 200) }))?.id).toBe('m-9');
    expect(busWorkJobDivergedResult(job({ status: 'running', result: result('failed', 200) }))?.outcome).toBe('failed');
    // A result the last status already reflects — or an older one — never flags.
    expect(busWorkJobDivergedResult(job({ updatedAt: 300, result: result('complete', 200) }))).toBeUndefined();
    expect(busWorkJobDivergedResult(job({ updatedAt: 200, result: result('complete', 200) }))).toBeUndefined();
    // In-flight outcomes and a job already terminal never diverge.
    expect(busWorkJobDivergedResult(job({ result: result('admitted', 200) }))).toBeUndefined();
    expect(busWorkJobDivergedResult(job({ result: result('reserved', 200) }))).toBeUndefined();
    expect(busWorkJobDivergedResult(job({ status: 'done', updatedAt: 50, result: result('complete', 200) }))).toBeUndefined();
    expect(busWorkJobDivergedResult(job({ status: 'failed', updatedAt: 50, result: result('failed', 200) }))).toBeUndefined();
    expect(busWorkJobDivergedResult(job({ status: 'terminated', updatedAt: 50, result: result('complete', 200) }))).toBeUndefined();
    // No retained result: nothing to diverge from.
    expect(busWorkJobDivergedResult(job())).toBeUndefined();
  });
});
