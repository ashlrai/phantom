import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { appendBusInbox, inspectBusInbox, listBusInboxAfter, scanBusInboxPage, type BusInboxPage, type BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import {
  busPageAddressMatchers, busPageRowMatch, countBusPageMatches, filterBusInboxPage, parseBusPageQuery,
  type BusPageFilters, type BusPageMatchers,
} from '../src/core/fleet/bus-page-filters.js';
import { createAgentBusApi } from '../src/core/verse/agent-bus-api.js';
import { handleVerseApi, setWorkbenchApiModulesForTest, type VerseApiContext } from '../src/core/verse/verse-api.js';
import { readFleetEdges, type FleetEdges } from '../src/core/fleet/fleet-edges.js';

const PATH = '/api/verse/agent-bus';
const roots: string[] = [];
afterEach(() => {
  setWorkbenchApiModulesForTest(null);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const envelope = (id: string, over: Record<string, unknown> = {}) => ({
  id, from: 'alice', to: 'bob', priority: 'P1', ttl: 100_000,
  body: { text: `body of ${id}` }, ...over,
});
const receipt = (cursor: number, receivedAt: number, env: ReturnType<typeof envelope>): BusInboxReceipt =>
  ({ cursor, receivedAt, envelope: env as BusInboxReceipt['envelope'] });
const okPage = (messages: BusInboxReceipt[], nextCursor = 99): BusInboxPage =>
  ({ status: 'ok', messages, nextCursor });

describe('parseBusPageQuery', () => {
  it('defaults to the unfiltered first page', () => {
    expect(parseBusPageQuery({})).toEqual({ ok: true, after: 0, limit: 50, matched: false, refs: {}, filters: {} });
  });
  it('parses every filter with the same rules the CLI and MCP reads apply', () => {
    const parsed = parseBusPageQuery({
      after: '10', limit: '5', matched: 'true', to: 'agent-b', from: 'agent-a', excludeFrom: 'agent-c',
      id: 'm-1', inReplyTo: 'm-0', priority: 'P2', kind: 'task', topic: 'fleet.*',
      thread: 't-1', job: 'RQ-1', key: 'repo:acme/widgets', repo: 'Acme/Widgets', channel: 'eng', groupTopic: 'general', bodyKind: 'work.post',
      result: 'failed', since: '60000', before: '120000', contains: 'Deploy  Parser',
    });
    expect(parsed).toEqual({
      ok: true, after: 10, limit: 5, matched: true,
      refs: { to: 'agent-b', from: 'agent-a', excludeFrom: 'agent-c' },
      filters: {
        id: 'm-1', inReplyTo: 'm-0', priority: 'P2', kind: 'task', topic: 'fleet.*',
        thread: 't-1', job: 'RQ-1', key: 'repo:acme/widgets', repo: 'acme/widgets', channel: 'eng', groupTopic: 'general', bodyKind: 'work.post',
        result: 'failed', since: 60_000, before: 120_000, contains: 'deploy parser',
      },
    });
    // A `path:` claim key is wider than the printable-label bound — its glob
    // may run past 128 chars and carry spaces — and still parses.
    const wide = parseBusPageQuery({ key: 'path:acme/widgets:src/deep dir/**' });
    expect(wide).toEqual({ ok: true, after: 0, limit: 50, matched: false, refs: {},
      filters: { key: 'path:acme/widgets:src/deep dir/**' } });
  });
  it('rejects malformed cursors, limits, matched values and filter values', () => {
    for (const input of [
      { after: '-1' }, { after: '01' }, { after: '99999999999999999999' },
      { limit: '0' }, { limit: '101' }, { limit: 'abc' },
      { matched: 'false' }, { matched: '1' }, { matched: '' }, { matched: 'TRUE' }, { matched: 'yes' },
      { to: 'bad label' }, { from: 'x'.repeat(129) }, { excludeFrom: '' },
      { id: 'has space' }, { inReplyTo: 'tab\there' },
      { priority: 'P9' }, { kind: 'bogus' }, { topic: 'not a topic' }, { topic: 'fleet' },
      { thread: 'has space' }, { job: '' }, { bodyKind: 'bad kind' },
      { key: 'not a claim key' }, { key: '' }, { key: 'repo:' }, { key: 'path:acme/widgets:../escape' },
      { repo: 'not a repo' }, { repo: 'a/b/c' }, { repo: '' }, { repo: '/leading' }, { repo: 'trailing/' }, { repo: 'has space/name' },
      { result: 'maybe' }, { channel: 'Bad_Channel' },
      { groupTopic: 'Bad_Channel' }, { groupTopic: 'has space' }, { groupTopic: '' },
      { since: 'garbage' }, { since: '-5' }, { before: 'yesterdayish' },
      { contains: '' }, { contains: 'x'.repeat(513) },
    ]) {
      expect(parseBusPageQuery(input).ok, JSON.stringify(input)).toBe(false);
    }
  });
  it('accepts relative and absolute time cutoffs', () => {
    const parsed = parseBusPageQuery({ since: '15m', before: '2026-01-02T03:04:05Z' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.filters.since).toBeGreaterThan(0);
      expect(parsed.filters.before).toBe(Date.parse('2026-01-02T03:04:05Z'));
    }
  });
  it('parses with into the address refs and requires a to anchor', () => {
    const parsed = parseBusPageQuery({ to: 'agent-b', with: 'agent-a' });
    expect(parsed).toEqual({ ok: true, after: 0, limit: 50, matched: false,
      refs: { to: 'agent-b', with: 'agent-a' }, filters: {} });
    // `with` names the peer half of the exchange; with no `to` there is no
    // exchange to bind — the same refusal fleet bus-follow --with applies.
    expect(parseBusPageQuery({ with: 'agent-a' }).ok).toBe(false);
    expect(parseBusPageQuery({ from: 'agent-a', with: 'agent-b' }).ok).toBe(false);
    expect(parseBusPageQuery({ to: 'agent-b', with: 'bad label' }).ok).toBe(false);
  });
});

describe('busPageRowMatch / filterBusInboxPage', () => {
  const rows = [
    receipt(1, 1_000, envelope('m-1', {
      priority: 'P0', to: 'group:eng:general',
      body: { kind: 'note', thread: 't-1', inReplyTo: 'm-0', text: 'deploy parser fix' },
    })),
    receipt(2, 2_000, envelope('m-2', {
      from: 'carol', to: 'dave', priority: 'P2',
      body: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-9', text: 'build failed' },
    })),
    receipt(3, 3_000, envelope('m-3', {
      from: 'dave', to: 'fleet.deploy',
      body: { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy' }, text: 'ship it' },
    })),
    receipt(4, 4_000, envelope('m-4', {
      body: { kind: 'note', thread: 'job:RQ-7', text: 'job thread note' },
    })),
  ];
  const ids = (filters: BusPageFilters = {}, matchers: BusPageMatchers = {}) => {
    const page = filterBusInboxPage(okPage(rows), filters, matchers);
    return page.status === 'ok' ? page.messages.map(r => r.envelope.id) : [];
  };
  it('keeps only rows every filter accepts', () => {
    expect(ids({ id: 'm-2' })).toEqual(['m-2']);
    expect(ids({ priority: 'P0' })).toEqual(['m-1']);
    expect(ids({ inReplyTo: 'm-0' })).toEqual(['m-1']);
    expect(ids({ thread: 't-1' })).toEqual(['m-1']);
    expect(ids({ thread: 'job:RQ-7' })).toEqual(['m-4']);
    expect(ids({ job: 'RQ-9' })).toEqual(['m-2']);
    expect(ids({ job: 'RQ-7' })).toEqual(['m-4']);
    expect(ids({ job: 'RQ-1' })).toEqual([]);
    expect(ids({ bodyKind: 'work.result' })).toEqual(['m-2']);
    expect(ids({ bodyKind: 'note' })).toEqual(['m-1', 'm-4']);
    expect(ids({ result: 'failed' })).toEqual(['m-2']);
    expect(ids({ result: 'complete' })).toEqual([]);
    expect(ids({ channel: 'eng' })).toEqual(['m-1']);
    // groupTopic matches the exact topic component of a group:<room>:<topic>
    // address across rooms — 'eng' is m-1's room, never its topic.
    expect(ids({ groupTopic: 'general' })).toEqual(['m-1']);
    expect(ids({ groupTopic: 'eng' })).toEqual([]);
    expect(ids({ channel: 'eng', groupTopic: 'general' })).toEqual(['m-1']);
    expect(ids({ kind: 'task' })).toEqual(['m-3']);
    expect(ids({ topic: 'fleet.deploy' })).toEqual(['m-3']);
    expect(ids({ topic: 'fleet.*' })).toEqual(['m-3']);
    expect(ids({ topic: 'repo.*' })).toEqual([]);
    expect(ids({ since: 2_000 })).toEqual(['m-2', 'm-3', 'm-4']);
    expect(ids({ before: 2_000 })).toEqual(['m-1']);
    expect(ids({ since: 1_000, before: 3_000 })).toEqual(['m-1', 'm-2']);
    expect(ids({ contains: 'parser' })).toEqual(['m-1']);
    expect(ids({ contains: 'fleet.deploy' })).toEqual(['m-3']);
    expect(ids({ contains: 'job thread' })).toEqual(['m-4']);
  });
  it('keeps only rows whose declared claim keys overlap the key filter', () => {
    const claimRows = [
      receipt(10, 10_000, envelope('k-1', {
        body: { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'acme/widgets',
          claimKeys: ['repo:acme/widgets', 'path:acme/other:src/**'] },
      })),
      receipt(11, 11_000, envelope('k-2', {
        body: { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 },
      })),
      receipt(12, 12_000, envelope('k-3', {
        body: { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' },
      })),
      receipt(13, 13_000, envelope('k-4', {
        body: { kind: 'work.status', jobId: 'RQ-1', status: 'open' },
      })),
      receipt(14, 14_000, envelope('k-5', {
        body: { kind: 'note', thread: 't-1', text: 'no keys here' },
      })),
      receipt(15, 15_000, envelope('k-6', {
        body: { kind: 'work.post', jobId: 'RQ-2', title: 't', repo: 'acme/widgets',
          claimKeys: ['not a claim key', 42] },
      })),
    ];
    const ids = (key: string) => {
      const page = filterBusInboxPage(okPage(claimRows), { key });
      return page.status === 'ok' ? page.messages.map(r => r.envelope.id) : [];
    };
    // repo: matches declared repo: and path: keys in that repo — the same
    // overlap verdict claim acquire and the work feed's --key joins apply.
    expect(ids('repo:acme/widgets')).toEqual(['k-1']);
    expect(ids('path:acme/widgets:src/**')).toEqual(['k-1']);
    expect(ids('queue:deploy')).toEqual(['k-2']);
    expect(ids('pr:acme/widgets#7')).toEqual(['k-3']);
    // A body declaring no key never matches; malformed declared keys stay out.
    // A repo: declaration overlaps every path: query in that repo — the repo
    // claim covers all its paths — while a path: query in another repo or
    // under a disjoint glob of the declared path stays out.
    expect(ids('repo:acme/other')).toEqual(['k-1']);
    expect(ids('path:acme/widgets:nope/**')).toEqual(['k-1']);
    expect(ids('path:acme/other:tests/**')).toEqual([]);
    expect(ids('queue:missing')).toEqual([]);
  });
  it('keeps only rows whose body provably scopes to the repo filter', () => {
    const repoRows = [
      receipt(20, 20_000, envelope('r-1', {
        body: { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'Acme/Widgets',
          claimKeys: ['repo:acme/widgets'] },
      })),
      receipt(21, 21_000, envelope('r-2', {
        body: { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' },
      })),
      receipt(22, 22_000, envelope('r-3', {
        body: { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 },
      })),
      receipt(23, 23_000, envelope('r-4', {
        body: { kind: 'work.post', jobId: 'RQ-2', title: 't', repo: 'acme/other',
          claimKeys: ['path:acme/other:src/**'] },
      })),
      receipt(24, 24_000, envelope('r-5', {
        body: { kind: 'note', thread: 't-1', text: 'repo:acme/widgets is busy' },
      })),
      receipt(25, 25_000, envelope('r-6', {
        body: { kind: 'work.post', jobId: 'RQ-3', title: 't' },
      })),
    ];
    // The page filter takes the normalized key parseBusPageQuery returns —
    // the same path the verse API and job-bus read run — so a mixed-case
    // query value resolves to the same scope.
    const ids = (repo: string) => {
      const parsed = parseBusPageQuery({ repo });
      if (!parsed.ok) return [];
      const page = filterBusInboxPage(okPage(repoRows), parsed.filters);
      return page.status === 'ok' ? page.messages.map(r => r.envelope.id) : [];
    };
    // A work.post body's own repo slug matches case-insensitively; a
    // repo-scoped claim key (repo:, path:, pr:) proves the same scope — the
    // same busBodyRepoMatch verdict every other bus read's --repo applies.
    expect(ids('acme/widgets')).toEqual(['r-1', 'r-2']);
    expect(ids('ACME/WIDGETS')).toEqual(['r-1', 'r-2']);
    // A queue: claim key names no repo and never matches; a path: key only
    // counts under its own repo; bodies naming no repo stay out.
    expect(ids('acme/other')).toEqual(['r-4']);
    expect(ids('acme/missing')).toEqual([]);
    expect(ids('deploy')).toEqual([]);
  });
  it('applies address matchers to the envelope routing labels', () => {
    expect(ids({}, { to: (v: string) => v === 'dave' })).toEqual(['m-2']);
    expect(ids({}, { from: (v: string) => v === 'carol' })).toEqual(['m-2']);
    expect(ids({}, { excludeFrom: (v: string) => v === 'alice' })).toEqual(['m-2', 'm-3']);
    expect(ids({ channel: 'eng' }, { from: (v: string) => v === 'carol' })).toEqual([]);
  });
  it('keeps only the to↔peer exchange the with matcher names', () => {
    // m-4 is alice→bob; m-1 is alice→group:eng:general; m-2 carol→dave; m-3 dave→fleet.deploy.
    const exchange = (to: string, peer: string): BusPageMatchers => ({
      to: (v: string) => v === to,
      with: envelope => envelope.to === to && envelope.from === peer,
    });
    expect(ids({}, exchange('bob', 'alice'))).toEqual(['m-4']);
    expect(ids({}, exchange('dave', 'carol'))).toEqual(['m-2']);
    // The peer on `from` and the anchor on `to` both bind: the reverse
    // direction and every other sender stay out.
    expect(ids({}, exchange('alice', 'bob'))).toEqual([]);
    expect(ids({}, exchange('bob', 'carol'))).toEqual([]);
    // `with` composes with the other filters like every bus read's does.
    expect(ids({ priority: 'P0' }, exchange('bob', 'alice'))).toEqual([]);
  });
  it('preserves nextCursor and passes non-ok pages through untouched', () => {
    const page = okPage(rows.slice(0, 1), 42);
    expect(filterBusInboxPage(page, { priority: 'P3' })).toEqual({ ...page, messages: [] });
    const empty = filterBusInboxPage(page, { id: 'nope' });
    expect(empty.status === 'ok' && empty.nextCursor).toBe(42);
    const broken: BusInboxPage = { status: 'unavailable' };
    expect(filterBusInboxPage(broken, { id: 'm-1' })).toBe(broken);
    expect(filterBusInboxPage(page, {})).toBe(page);
  });
  it('busPageRowMatch is the single row rule the page filter applies', () => {
    const row = rows[0]!;
    expect(busPageRowMatch(row, { id: 'm-1' })).toBe(true);
    expect(busPageRowMatch(row, { id: 'm-2' })).toBe(false);
    expect(busPageRowMatch(row, {}, { to: () => false })).toBe(false);
  });
});

describe('busPageAddressMatchers', () => {
  it('returns no matchers when no ref is present', () => {
    expect(busPageAddressMatchers({})).toEqual({});
  });
  it('keeps exact-label matching when the registry cannot resolve a ref', () => {
    const matchers = busPageAddressMatchers({ to: 'agent-b', from: 'agent-a', excludeFrom: 'agent-c' });
    expect(matchers.to!('agent-b')).toBe(true);
    expect(matchers.to!('agent-b2')).toBe(false);
    expect(matchers.from!('agent-a')).toBe(true);
    expect(matchers.excludeFrom!('agent-c')).toBe(true);
    expect(matchers.excludeFrom!('agent-c2')).toBe(false);
  });
  it('binds with into the to↔peer exchange only beside a to ref', () => {
    // With no `to` there is no exchange for the peer to pair with, so `with`
    // alone resolves to no matcher — callers validate the pair upstream.
    expect(busPageAddressMatchers({ with: 'agent-a' })).toEqual({});
    const matchers = busPageAddressMatchers({ to: 'agent-b', with: 'agent-a' });
    expect(matchers.with).toBeDefined();
    const mail = (to: string, from: string) =>
      envelope('w-1', { to, from }) as Parameters<NonNullable<BusPageMatchers['with']>>[0];
    expect(matchers.with!(mail('agent-b', 'agent-a'))).toBe(true);
    expect(matchers.with!(mail('agent-b', 'agent-c'))).toBe(false);
    expect(matchers.with!(mail('agent-c', 'agent-a'))).toBe(false);
  });
});

describe('countBusPageMatches', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'bus-match-count-'));
    roots.push(root);
    const options = { root, now: () => 1_000 };
    const post = (env: unknown) => appendBusInbox(env, options);
    const list = (after?: number, limit?: number) => listBusInboxAfter(after, limit, options);
    return { post, list, root, options };
  }
  it('counts every filter-kept live receipt after the cursor across the whole store', () => {
    const { post, list } = setup();
    post(envelope('c-1', { priority: 'P0' }));
    post(envelope('c-2', { from: 'carol' }));
    post(envelope('c-3', { body: { kind: 'work.result', outcome: 'failed' } }));
    post(envelope('c-4', { to: 'group:eng:general' }));
    const count = (after: number, filters: BusPageFilters = {}, matchers: BusPageMatchers = {}) =>
      countBusPageMatches(after, filters, matchers, { list });
    expect(count(0)).toEqual({ status: 'ok', matched: 4 });
    // The count starts at the page's own cursor: rows at or below it stay out.
    expect(count(2)).toEqual({ status: 'ok', matched: 2 });
    expect(count(0, { priority: 'P0' })).toEqual({ status: 'ok', matched: 1 });
    expect(count(0, { result: 'failed' })).toEqual({ status: 'ok', matched: 1 });
    expect(count(0, { channel: 'eng' })).toEqual({ status: 'ok', matched: 1 });
    expect(count(0, { groupTopic: 'general' })).toEqual({ status: 'ok', matched: 1 });
    expect(count(0, { groupTopic: 'alerts' })).toEqual({ status: 'ok', matched: 0 });
    expect(count(0, {}, { from: (v: string) => v === 'carol' })).toEqual({ status: 'ok', matched: 1 });
    // The to↔peer exchange counts the same rows the page filter keeps: c-1
    // and c-3 are alice→bob, c-2 is carol→bob and c-4 is alice→group:eng.
    expect(count(0, {}, { with: env => env.to === 'bob' && env.from === 'alice' }))
      .toEqual({ status: 'ok', matched: 2 });
    expect(count(0, { job: 'RQ-404' })).toEqual({ status: 'ok', matched: 0 });
    // A cursor past the store's high-water mark is the page read's own invalid.
    expect(count(99)).toEqual({ status: 'invalid' });
  });
  it('propagates a mid-scan store failure instead of inventing a count', () => {
    let calls = 0;
    const list = (): BusInboxPage => {
      calls += 1;
      return calls === 1 ? okPage([receipt(1, 1_000, envelope('c-1'))], 7) : { status: 'unavailable' };
    };
    expect(countBusPageMatches(0, {}, {}, { list })).toEqual({ status: 'unavailable' });
    expect(calls).toBe(2);
  });
  it('answers invalid when the cursor is already beyond the store', () => {
    const { list } = setup();
    expect(countBusPageMatches(500, {}, {}, { list })).toEqual({ status: 'invalid' });
  });
  it('defaults to the tolerant page walk — a damaged row is skipped, not fatal', () => {
    const { post, list, root, options } = setup();
    post(envelope('d-1')); post(envelope('d-2')); post(envelope('d-3'));
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    // An injected strict lister still fails closed on the same store.
    expect(countBusPageMatches(0, {}, {}, { list })).toEqual({ status: 'unavailable' });
    // The default walk is the tolerant scanBusInboxPage: verified rows count,
    // and the count reports the same damaged-row coverage the page's skipped
    // does — the count's own scan proved it, never an assumed clean store.
    expect(countBusPageMatches(0, {}, {}, { root, now: options.now }))
      .toEqual({ status: 'ok', matched: 2, skipped: 1 });
    expect(countBusPageMatches(0, { priority: 'P1' }, {}, { root, now: options.now }))
      .toEqual({ status: 'ok', matched: 2, skipped: 1 });
  });
  it('keeps the freshest page scan\'s skipped — the store-wide figure, never a per-page sum', () => {
    // Every scanBusInboxPage ok page carries the whole store's damaged count;
    // a multi-page count reports the last scan's figure once, not summed.
    const rows = [receipt(1, 1_000, envelope('c-1')), receipt(2, 2_000, envelope('c-2'))];
    const list = (after = 0): BusInboxPage => after === 0
      ? { status: 'ok', messages: rows, nextCursor: 2, skipped: 3 }
      : { status: 'ok', messages: [], nextCursor: 2, skipped: 4 };
    expect(countBusPageMatches(0, {}, {}, { list })).toEqual({ status: 'ok', matched: 2, skipped: 4 });
    // A lister that never proves coverage leaves skipped absent — unknown,
    // never an invented clean-scan 0.
    const bare = (after = 0): BusInboxPage => after === 0
      ? { status: 'ok', messages: rows, nextCursor: 2 }
      : { status: 'ok', messages: [], nextCursor: 2 };
    expect(countBusPageMatches(0, {}, {}, { list: bare })).toEqual({ status: 'ok', matched: 2 });
  });
});

describe('GET /api/verse/agent-bus filters', () => {
  const token = 'fake-mutation-token';
  function setup(tolerant = false) {
    const root = mkdtempSync(join(tmpdir(), 'fake-bus-page-'));
    roots.push(root);
    let now = 1_000;
    const options = { root, now: () => now };
    const seed = (env: unknown, at?: number) => {
      if (at !== undefined) now = at;
      return appendBusInbox(env, options);
    };
    const handler = createAgentBusApi({
      append: (input: unknown) => appendBusInbox(input, options),
      list: (after?: number, limit?: number) => (tolerant
        ? scanBusInboxPage(after, limit, options)
        : listBusInboxAfter(after, limit, options)),
      inspect: () => inspectBusInbox(options),
    });
    setWorkbenchApiModulesForTest([{ id: 'agent-bus', load: async () => handler }]);
    return { seed, root };
  }
  async function get(url: string) {
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.url = url; req.method = 'GET'; req.headers = {};
    let status = 0; let wire: Record<string, unknown> = {};
    const res = {
      headersSent: false,
      writeHead(this: { headersSent: boolean }, code: number) { status = code; this.headersSent = true; },
      end(body: string) { wire = JSON.parse(body) as Record<string, unknown>; },
    } as unknown as ServerResponse;
    const ctx = { cfg: {}, token, allowDispatch: true,
      readSession: { id: 'fake-session', expiresAt: Date.now() + 60_000 } } as VerseApiContext;
    const handled = await handleVerseApi(ctx, req, res, PATH, 'GET');
    return { handled, status, wire };
  }
  const ids = (wire: Record<string, unknown>) =>
    (wire['messages'] as { envelope: { id: string } }[]).map(m => m.envelope.id);

  it('serves the same filtered page the CLI and MCP reads apply', async () => {
    const { seed } = setup();
    seed(envelope('m-1', { priority: 'P0', to: 'group:eng:general', body: { kind: 'note', thread: 't-1', text: 'deploy parser fix' } }), 1_000);
    seed(envelope('m-2', { from: 'carol', to: 'dave', priority: 'P2', body: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-9', text: 'build failed' } }), 2_000);
    seed(envelope('m-3', { from: 'dave', to: 'fleet.deploy', body: { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy' }, text: 'ship it' } }), 3_000);

    const all = await get(`${PATH}?after=0`);
    expect(all.wire).toMatchObject({ status: 'ok' });
    expect(ids(all.wire)).toEqual(['m-1', 'm-2', 'm-3']);
    expect(ids((await get(`${PATH}?to=dave`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?from=carol`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?excludeFrom=alice`)).wire)).toEqual(['m-2', 'm-3']);
    expect(ids((await get(`${PATH}?priority=P0`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?id=m-3`)).wire)).toEqual(['m-3']);
    expect(ids((await get(`${PATH}?thread=t-1`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?job=RQ-9`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?channel=eng`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?groupTopic=general`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?channel=eng&groupTopic=general`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?groupTopic=alerts`)).wire)).toEqual([]);
    expect(ids((await get(`${PATH}?kind=task`)).wire)).toEqual(['m-3']);
    expect(ids((await get(`${PATH}?topic=fleet.*`)).wire)).toEqual(['m-3']);
    expect(ids((await get(`${PATH}?bodyKind=work.result`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?result=failed`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?key=repo:acme/widgets`)).wire)).toEqual([]);
    expect((await get(`${PATH}?key=not%20a%20key`)).status).toBe(400);
    // repo takes the same owner/name slug grammar — no seeded body provably
    // scopes to it, so the page is an honest empty match, and a malformed
    // slug is a 400 like every other bad filter value.
    expect(ids((await get(`${PATH}?repo=acme/widgets`)).wire)).toEqual([]);
    expect((await get(`${PATH}?repo=not%20a%20repo`)).status).toBe(400);
    expect(ids((await get(`${PATH}?contains=parser`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?since=2000`)).wire)).toEqual(['m-2', 'm-3']);
    expect(ids((await get(`${PATH}?before=2000`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?from=alice&priority=P0`)).wire)).toEqual(['m-1']);
  });
  it('serves the with to↔peer exchange filter the CLI and MCP reads share', async () => {
    const { seed } = setup();
    // Two dave-bound rows from different senders plus the reverse direction
    // and an elsewhere-bound row, so `with` can isolate one exchange.
    seed(envelope('m-1', { from: 'carol', to: 'dave' }), 1_000);
    seed(envelope('m-2', { to: 'dave' }), 2_000);              // alice→dave
    seed(envelope('m-3', { from: 'dave', to: 'carol' }), 3_000); // dave→carol, reverse
    seed(envelope('m-4', { from: 'carol', to: 'elsewhere' }), 4_000);

    // `with` keeps only envelopes whose to matches the `to` ref and whose
    // from matches the peer — the same pairwise rule fleet bus-follow --with
    // and the addressed reads apply.
    expect(ids((await get(`${PATH}?to=dave`)).wire)).toEqual(['m-1', 'm-2']);
    expect(ids((await get(`${PATH}?to=dave&with=carol`)).wire)).toEqual(['m-1']);
    expect(ids((await get(`${PATH}?to=dave&with=alice`)).wire)).toEqual(['m-2']);
    expect(ids((await get(`${PATH}?to=dave&with=bob`)).wire)).toEqual([]);
    // The reverse direction is a different exchange: dave→carol is not
    // carol→dave, and carol→elsewhere is not dave-bound.
    expect(ids((await get(`${PATH}?to=carol&with=dave`)).wire)).toEqual(['m-3']);
    expect(ids((await get(`${PATH}?to=elsewhere&with=carol`)).wire)).toEqual(['m-4']);
    // `with` composes with the other shared filters like every bus read's.
    expect(ids((await get(`${PATH}?to=dave&with=carol&priority=P0`)).wire)).toEqual([]);
  });
  it('advances nextCursor through filtered-out rows without replay', async () => {
    const { seed } = setup();
    seed(envelope('m-1'), 1_000);
    seed(envelope('m-2'), 2_000);
    const page = await get(`${PATH}?limit=1&contains=absent`);
    expect(page.status).toBe(200);
    expect(page.wire).toMatchObject({ status: 'ok', messages: [], nextCursor: 1 });
    const next = await get(`${PATH}?after=1&limit=1&contains=absent`);
    expect(next.wire).toMatchObject({ status: 'ok', messages: [], nextCursor: 2 });
  });
  it('reports the filtered total under matched=true without touching the page', async () => {
    const { seed } = setup();
    seed(envelope('m-1', { priority: 'P0' }), 1_000);
    seed(envelope('m-2'), 2_000);
    seed(envelope('m-3', { from: 'carol' }), 3_000);
    // limit still counts scanned records: one row shows while matched counts all three.
    // This setup's strict injected lister proves no skipped coverage, so
    // matchedSkipped stays null — unknown, never an invented clean-scan 0.
    const page = await get(`${PATH}?limit=1&matched=true`);
    expect(page.status).toBe(200);
    expect(page.wire).toMatchObject({ status: 'ok', matched: 3, nextCursor: 1, matchedSkipped: null });
    expect(ids(page.wire)).toEqual(['m-1']);
    const filtered = await get(`${PATH}?matched=true&priority=P0`);
    expect(filtered.wire).toMatchObject({ status: 'ok', matched: 1 });
    expect(ids(filtered.wire)).toEqual(['m-1']);
    const none = await get(`${PATH}?matched=true&job=RQ-404`);
    expect(none.wire).toMatchObject({ status: 'ok', matched: 0, messages: [] });
    // The count starts at the request's own cursor: rows at or below it stay out.
    const rest = await get(`${PATH}?after=1&matched=true`);
    expect(rest.wire).toMatchObject({ status: 'ok', matched: 2 });
    // Without the flag the field stays absent — the page shape is unchanged.
    const plain = await get(`${PATH}?limit=1`);
    expect(plain.wire).not.toHaveProperty('matched');
  });
  it('serves the tolerant page — a damaged row is skipped and counted, never fatal', async () => {
    const { seed, root } = setup(true);
    seed(envelope('m-1'), 1_000);
    seed(envelope('m-2'), 2_000);
    seed(envelope('m-3'), 3_000);
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    const res = await get(`${PATH}?after=0`);
    expect(res.status).toBe(200);
    expect(res.wire).toMatchObject({ status: 'ok', skipped: 1 });
    expect(ids(res.wire)).toEqual(['m-1', 'm-3']);
    // matched=true counts verified rows through the same tolerant walk, and
    // matchedSkipped reports the count scan's own damaged-row coverage.
    const counted = await get(`${PATH}?after=0&matched=true`);
    expect(counted.wire).toMatchObject({ status: 'ok', skipped: 1, matched: 2, matchedSkipped: 1 });
  });
  it('rejects malformed filter values and unknown keys before reading', async () => {
    const { seed } = setup();
    seed(envelope('m-1'), 1_000);
    for (const query of [
      '?after=-1', '?limit=0', '?limit=101', '?priority=P9', '?kind=bogus',
      '?topic=bad topic', '?result=maybe', '?channel=Bad', '?groupTopic=Bad', '?groupTopic=', '?groupTopic=has%20space', '?since=garbage',
      '?contains=', '?to=bad label', '?root=fake', '?limit=1&limit=2',
      '?matched=false', '?matched=1', '?matched=', '?matched=yes',
      '?with=alice', '?from=alice&with=bob', '?to=bob&with=bad%20label',
    ]) {
      const res = await get(PATH + query);
      expect(res.status, query).toBe(400);
    }
  });
});

describe('GET /api/verse/agent-bus/edges filters', () => {
  const EDGES = '/api/verse/agent-bus/edges';
  const token = 'fake-mutation-token';
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'fake-bus-edges-'));
    roots.push(root);
    let now = 1_000;
    const options = { root, now: () => now };
    const seed = (env: unknown, at?: number) => {
      if (at !== undefined) now = at;
      return appendBusInbox(env, options);
    };
    const handler = createAgentBusApi({
      edges: edgeOptions => readFleetEdges({ ...edgeOptions, root, now: () => now }),
    });
    return { seed, handler };
  }
  async function get(handler: ReturnType<typeof createAgentBusApi>, url: string) {
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.url = url; req.method = 'GET'; req.headers = {};
    let status = 0; let wire: Record<string, unknown> = {};
    const res = {
      headersSent: false,
      writeHead(this: { headersSent: boolean }, code: number) { status = code; this.headersSent = true; },
      end(body: string) { wire = JSON.parse(body) as Record<string, unknown>; },
    } as unknown as ServerResponse;
    const ctx = { cfg: {}, token, allowDispatch: true,
      readSession: { id: 'fake-session', expiresAt: Date.now() + 60_000 } } as VerseApiContext;
    const handled = await handler(ctx, req, res, EDGES, 'GET');
    return { handled, status, wire };
  }
  const links = (wire: Record<string, unknown>) =>
    ((wire['edges'] as FleetEdges['edges']) ?? [])
      .map(edge => `${edge.from.address}->${edge.to.address}`).sort();

  it('serves the same filtered link read the CLI and MCP edges reads apply', async () => {
    const { seed, handler } = setup();
    // One edge per pair keeps the assertions exact; the long-lived 'ab'
    // receipt stays retained at the read clock so only the window can drop it.
    expect(seed(envelope('ab', { from: 'a', to: 'b', ttl: 9_000_000 }), 1_000).status).toBe('posted');
    expect(seed(envelope('ba', { from: 'b', to: 'a' }), 200_000).status).toBe('posted');
    expect(seed(envelope('og', { from: 'c', to: 'group:ops:general' }), 200_000).status).toBe('posted');
    expect(seed(envelope('oa', { from: 'd', to: 'group:ops:alerts' }), 200_000).status).toBe('posted');
    expect(seed(envelope('eg', { from: 'e', to: 'group:eng:general' }), 200_000).status).toBe('posted');
    expect(seed(envelope('lead', { from: 'f', to: 'leaders' }), 200_000).status).toBe('posted');

    const all = await get(handler, EDGES);
    expect(all.status).toBe(200);
    expect(all.wire).toMatchObject({ schema: 'fleet.edges.v1', source: 'available' });
    // 'leaders' broadcasts are never agent-to-agent links.
    expect(links(all.wire)).toEqual(['a->b', 'b->a', 'c->group:ops:general',
      'd->group:ops:alerts', 'e->group:eng:general']);

    expect(links((await get(handler, `${EDGES}?from=a`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?to=a`)).wire)).toEqual(['b->a']);
    expect(links((await get(handler, `${EDGES}?from=a&to=b`)).wire)).toEqual(['a->b']);
    // `with` binds the peer→to direction of the `to` exchange: to=a&with=b
    // keeps only b->a — the same pairwise rule fleet bus-follow --with applies.
    expect(links((await get(handler, `${EDGES}?to=a&with=b`)).wire)).toEqual(['b->a']);
    expect(links((await get(handler, `${EDGES}?to=b&with=a`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?to=a&with=a`)).wire)).toEqual([]);
    // `with` composes with the other address filters conjunctively.
    expect(links((await get(handler, `${EDGES}?to=a&with=b&from=b`)).wire)).toEqual(['b->a']);
    expect(links((await get(handler, `${EDGES}?to=a&with=b&from=a`)).wire)).toEqual([]);
    expect(links((await get(handler, `${EDGES}?channel=ops`)).wire))
      .toEqual(['c->group:ops:general', 'd->group:ops:alerts']);
    expect(links((await get(handler, `${EDGES}?topic=general`)).wire))
      .toEqual(['c->group:ops:general', 'e->group:eng:general']);
    expect(links((await get(handler, `${EDGES}?channel=ops&topic=alerts`)).wire))
      .toEqual(['d->group:ops:alerts']);
    expect(links((await get(handler, `${EDGES}?channel=missing`)).wire)).toEqual([]);

    // windowMinutes keeps only links inside the trailing window: the 'ab'
    // receipt at t=1_000 is outside a one-minute window ending at 200_000.
    const windowed = await get(handler, `${EDGES}?windowMinutes=1`);
    expect(windowed.status).toBe(200);
    expect(links(windowed.wire)).toEqual(['b->a', 'c->group:ops:general',
      'd->group:ops:alerts', 'e->group:eng:general']);
    const day = await get(handler, `${EDGES}?windowMinutes=1440`);
    expect(links(day.wire)).toHaveLength(5);
  });

  it('serves the shared row-slice filters before the link projection', async () => {
    const { seed, handler } = setup();
    const post = (id: string, over: Record<string, unknown> = {}, at = 200_000) => {
      expect(seed(envelope(id, over), at).status, id).toBe('posted');
    };
    post('m1', { from: 'a', to: 'b', priority: 'P1',
      body: { kind: 'note', thread: 'job:RQ-9', text: 'please deploy the fix?' } });
    post('m2', { from: 'a', to: 'b', priority: 'P2', body: { kind: 'note', text: 'ship has sailed' } });
    post('m3', { from: 'c', to: 'd', priority: 'P0',
      body: { kind: 'handoff', text: 'taking over the lane' } }, 100_000);
    // kind/priority/job/contains narrow the receipt set before it aggregates —
    // the same bounds the CLI flags and MCP arguments apply.
    expect(links((await get(handler, `${EDGES}?kind=ask`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?kind=Ask`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?kind=handoff`)).wire)).toEqual(['c->d']);
    expect(links((await get(handler, `${EDGES}?priority=P0`)).wire)).toEqual(['c->d']);
    expect(links((await get(handler, `${EDGES}?job=RQ-9`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?contains=deploy`)).wire)).toEqual(['a->b']);
    // since/before compose into the [since, before) receipt-time window.
    expect(links((await get(handler, `${EDGES}?since=150000`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?before=150000`)).wire)).toEqual(['c->d']);
    expect(links((await get(handler, `${EDGES}?since=150000&before=250000`)).wire)).toEqual(['a->b']);
    // The filters compose conjunctively.
    expect(links((await get(handler, `${EDGES}?kind=ask&priority=P2`)).wire)).toEqual([]);
    expect(links((await get(handler, `${EDGES}?kind=status&since=150000`)).wire)).toEqual(['a->b']);
  });

  it('serves the exclude-from, thread, body-kind and result filters before the link projection', async () => {
    const { seed, handler } = setup();
    const post = (id: string, over: Record<string, unknown> = {}, at = 200_000) => {
      expect(seed(envelope(id, over), at).status, id).toBe('posted');
    };
    post('m1', { from: 'a', to: 'b', body: { kind: 'note', thread: 'rollout-7', text: 'deploying' } });
    post('m2', { from: 'a', to: 'b', body: { kind: 'work.result', outcome: 'complete' } });
    post('m3', { from: 'c', to: 'd', body: { kind: 'work.result', outcome: 'failed' } });
    post('m4', { from: 'e', to: 'f', body: { text: 'kindless note' } });
    // excludeFrom drops the named sender's links under the same identity-label
    // rule `from` applies, inverted; a sender both included and excluded
    // matches nothing.
    expect(links((await get(handler, `${EDGES}?excludeFrom=a`)).wire)).toEqual(['c->d', 'e->f']);
    expect(links((await get(handler, `${EDGES}?from=a&excludeFrom=a`)).wire)).toEqual([]);
    // thread keeps only note/context bodies carrying that exact v2 label.
    expect(links((await get(handler, `${EDGES}?thread=rollout-7`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?thread=missing`)).wire)).toEqual([]);
    // bodyKind keeps only bodies whose own discriminator strictly equals it —
    // the kindless body never matches.
    expect(links((await get(handler, `${EDGES}?bodyKind=note`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?bodyKind=work.result`)).wire)).toEqual(['a->b', 'c->d']);
    // result keeps only work.result bodies reporting that one outcome.
    expect(links((await get(handler, `${EDGES}?result=failed`)).wire)).toEqual(['c->d']);
    expect(links((await get(handler, `${EDGES}?result=complete`)).wire)).toEqual(['a->b']);
    expect(links((await get(handler, `${EDGES}?result=reserved`)).wire)).toEqual([]);
    // The filters compose conjunctively with each other and the rest of the read.
    expect(links((await get(handler, `${EDGES}?bodyKind=work.result&result=failed`)).wire)).toEqual(['c->d']);
    expect(links((await get(handler, `${EDGES}?excludeFrom=c&result=failed`)).wire)).toEqual([]);
  });

  it('serves the claim-key filter before the link projection', async () => {
    const { seed, handler } = setup();
    const post = (id: string, from: string, to: string, body: unknown) => {
      expect(seed(envelope(id, { from, to, body }), 200_000).status, id).toBe('posted');
    };
    post('k1', 'a', 'b', { kind: 'work.post', jobId: 'RQ-9', title: 'post',
      claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**'] });
    post('k2', 'c', 'd', { kind: 'work.result', jobId: 'RQ-9', outcome: 'complete',
      claimKey: 'repo:ashlrai/phantom' });
    post('k3', 'e', 'f', { kind: 'note', text: 'repo:ashlrai/phantom is busy' });
    post('k4', 'g', 'h', { kind: 'work.post', jobId: 'RQ-10', title: 'keyless' });
    // key keeps only receipts whose body declares an overlapping claim key —
    // the same busBodyClaimKeyMatch/claimKeysOverlap verdict every bus read's
    // key filter applies: a repo: query matches declared repo: and path: keys.
    expect(links((await get(handler, `${EDGES}?key=repo:ashlrai/phantom`)).wire))
      .toEqual(['a->b', 'c->d']);
    // A path: glob wider than the printable-label bound still parses.
    expect(links((await get(handler, `${EDGES}?key=path:ashlrai/phantom:src/my%20dir/**`)).wire))
      .toEqual(['a->b', 'c->d']);
    // A key nothing declares is an honest empty list; the note naming a
    // key-shaped string and the keyless post never match.
    expect(links((await get(handler, `${EDGES}?key=queue:build`)).wire)).toEqual([]);
    expect(links((await get(handler, `${EDGES}?key=repo:ashlrai/phantom&from=a`)).wire))
      .toEqual(['a->b']);
  });

  it('keeps a missing store honest — null edges, never an invented empty list', async () => {
    const { handler } = setup();
    const res = await get(handler, EDGES);
    expect(res.status).toBe(200);
    expect(res.wire).toMatchObject({ schema: 'fleet.edges.v1', source: 'missing', edges: null });
  });

  it('rejects malformed filter values, unknown keys and duplicate params before reading', async () => {
    const { handler } = setup();
    for (const query of [
      '?windowMinutes=0', '?windowMinutes=1441', '?windowMinutes=1.5', '?windowMinutes=abc',
      '?windowMinutes=', '?from=has%20space', '?from=', '?to=bad%20label',
      '?channel=Bad%20Room', '?channel=', '?topic=has%20space', '?topic=UPPER',
      '?since=bogus', '?since=', '?before=soon', '?priority=P4', '?priority=p1',
      '?kind=unknown', '?job=has%20space', '?job=', '?contains=',
      '?excludeFrom=has%20space', '?excludeFrom=', '?thread=has%20space', '?thread=',
      '?bodyKind=has%20space', '?bodyKind=', '?result=done', '?result=COMPLETE', '?result=',
      '?key=', '?key=has%20space', '?key=repo:', '?key=repo:single', '?key=queue:',
      '?key=path:ashlrai/phantom:/abs', '?key=path:ashlrai/phantom:../escape',
      '?key=pr:ashlrai/phantom%230',
      '?with=a', '?to=a&with=', '?to=a&with=has%20space', '?to=a&with=x&with=y',
      '?after=0', '?limit=5', '?bogus=1', '?windowMinutes=1&windowMinutes=2',
      '?from=a&from=b',
    ]) {
      const res = await get(handler, EDGES + query);
      expect(res.status, query).toBe(400);
    }
  });

  it('requires a read session and refuses non-GET methods', async () => {
    const { handler } = setup();
    const req = Readable.from([]) as unknown as IncomingMessage;
    req.url = EDGES; req.method = 'GET'; req.headers = {};
    let status = 0;
    const res = { headersSent: false, writeHead(this: { headersSent: boolean }, code: number) { status = code; this.headersSent = true; },
      end() { return this; } } as unknown as ServerResponse;
    const ctx = { cfg: {}, token, allowDispatch: true } as VerseApiContext;
    expect(await handler(ctx, req, res, EDGES, 'GET')).toBe(true);
    expect(status).toBe(401);
    const postReq = Readable.from([]) as unknown as IncomingMessage;
    postReq.url = EDGES; postReq.method = 'POST'; postReq.headers = {};
    status = 0;
    expect(await handler(ctx, postReq, res, EDGES, 'POST')).toBe(true);
    expect(status).toBe(404);
  });
});
