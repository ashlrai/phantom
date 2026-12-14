import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  followAgentBus, validAgentBusFollowRequest,
  type AgentBusFollowRecord, type AgentBusFollowRequest,
} from '../src/core/agents/bus-follow.js';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  postChannelMessage, readAgentInbox, sendDirectMessage,
  type InboxPage, type UnifiedBusOptions,
} from '../src/core/agents/bus-unified.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { appendBusInbox, type BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'agents-bus-follow-')); });
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }); });

function setup(at = 1_000): UnifiedBusOptions & { clock: { now: number } } {
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock };
}

function register(options: UnifiedBusOptions, ...handles: string[]): void {
  for (const handle of handles) expect(registerAgentIdentity({ handle }, options).status).toBe('created');
}

const messages = (records: AgentBusFollowRecord[]) =>
  records.filter((row): row is Extract<AgentBusFollowRecord, { type: 'message' }> => row.type === 'message');

/** Streams with a manual deadline clock and real interval sleeps: expire() ends it at the next wake. */
function follow(request: Partial<AgentBusFollowRequest> = {}, deps: Partial<Parameters<typeof followAgentBus>[2]> = {},
  options?: UnifiedBusOptions) {
  const records: AgentBusFollowRecord[] = [];
  let now = 0;
  const pending = followAgentBus(
    { agent: 'nova', durationMs: 5000, intervalMs: 100, ...request },
    options ?? { root: join(base, 'fleet') },
    { emit: (record: AgentBusFollowRecord) => { records.push(record); }, clock: () => now, ...deps });
  return { records, pending, expire: () => { now = 1_000_000_000; } };
}

it('streams addressed mail as projected inbox rows and ends with a resume checkpoint', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'hello there', id: 'dm-1' }, options);
  await postChannelMessage({ from: 'atlas', channel: 'eng', text: 'room note', id: 'ch-1' }, options);
  const { records, pending, expire } = follow({ agent: 'nova' }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  const rows = messages(records);
  expect(rows.map(row => row.envelope.id).sort()).toEqual(['ch-1', 'dm-1']);
  const dm = rows.find(row => row.envelope.id === 'dm-1')!;
  expect(dm).toMatchObject({ kind: 'dm', priority: 'P2', fromAgent: 'atlas', channel: null });
  expect(dm.summary).toContain('hello there');
  const ch = rows.find(row => row.envelope.id === 'ch-1')!;
  expect(ch).toMatchObject({ kind: 'channel', channel: 'eng' });
  // The final checkpoint carries the page scan's verified skipped count —
  // 0 on a clean store, the same coverage every sibling inbox read reports.
  expect(records.at(-1)).toEqual({ type: 'checkpoint', cursor: result.cursor, skipped: 0 });
  expect(result.delivered).toBe(2);
  expect(result.skipped).toBe(0);
});

it('applies the inbox filters to the stream', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'direct', id: 'dm-1' }, options);
  await postChannelMessage({ from: 'atlas', channel: 'eng', text: 'room', id: 'ch-1' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'urgent', id: 'dm-p0', priority: 'P0' }, options);
  const { records, pending, expire } = follow({ agent: 'nova', kind: 'dm', priority: 'P0' }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-p0']);
});

it('applies the group-topic filter to the stream', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  createAgentChannel({ name: 'eng', createdBy: 'atlas', members: ['nova'] }, options);
  createAgentChannel({ name: 'ops', createdBy: 'atlas', members: ['nova'] }, options);
  await postChannelMessage({ from: 'atlas', channel: 'eng', topic: 'deploy', text: 'eng deploy', id: 'tp-eng' }, options);
  await postChannelMessage({ from: 'atlas', channel: 'ops', topic: 'deploy', text: 'ops deploy', id: 'tp-ops' }, options);
  await postChannelMessage({ from: 'atlas', channel: 'eng', text: 'eng general', id: 'tp-gen' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'tp-dm' }, options);
  // The topic match is room-agnostic across the two rooms' deploy traffic.
  const { records, pending, expire } = follow({ agent: 'nova', topic: 'deploy' }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(messages(records).map(row => row.envelope.id).sort()).toEqual(['tp-eng', 'tp-ops']);
  // --channel composes into one room AND one topic through the same read.
  const scoped = follow({ agent: 'nova', channel: 'eng', topic: 'deploy' }, {}, options);
  scoped.expire();
  const scopedResult = await scoped.pending;
  expect(scopedResult.status).toBe('expired');
  expect(messages(scoped.records).map(row => row.envelope.id)).toEqual(['tp-eng']);
  // A malformed topic ends the stream invalid like every other bad filter.
  const bad = follow({ agent: 'nova', topic: 'Bad Topic' }, {}, options);
  bad.expire();
  expect((await bad.pending).status).toBe('invalid');
});

it('ends --until-reply \'replied\' on the first page that emits the awaited reply', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'unrelated ack', id: 'dm-noise', replyTo: 'other' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the answer', id: 'dm-reply', replyTo: 'dm-req' }, options);
  const { records, pending } = follow({ agent: 'nova', inReplyTo: 'dm-req', untilReply: true }, {}, options);
  const result = await pending;
  expect(result.status).toBe('replied');
  // Only the citation match delivers — the request and the noise stay out.
  expect(result.delivered).toBe(1);
  expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-reply']);
  expect(records.at(-1)).toEqual({ type: 'checkpoint', cursor: result.cursor, skipped: 0 });
});

it('expires --until-reply when the awaited reply never arrives inside the window', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'unrelated ack', id: 'dm-noise', replyTo: 'other' }, options);
  const { records, pending, expire } = follow({ agent: 'nova', inReplyTo: 'dm-req', untilReply: true }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(result.delivered).toBe(0);
  expect(messages(records)).toHaveLength(0);
  expect(records.at(-1)).toEqual({ type: 'checkpoint', cursor: result.cursor, skipped: 0 });
});

it('rejects --until-reply without --in-reply-to as an invalid request', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the answer', id: 'dm-reply', replyTo: 'dm-req' }, options);
  const { records, pending } = follow({ agent: 'nova', untilReply: true }, {}, options);
  const result = await pending;
  expect(result.status).toBe('invalid');
  expect(records).toHaveLength(0);
  expect(validAgentBusFollowRequest({ agent: 'nova', durationMs: 1000, untilReply: true })).toBe(false);
  expect(validAgentBusFollowRequest({ agent: 'nova', durationMs: 1000, untilReply: true, inReplyTo: 'dm-req' })).toBe(true);
  expect(validAgentBusFollowRequest({ agent: 'nova', durationMs: 1000, untilReply: false })).toBe(true);
});

it('resumes after a persisted cursor without replaying shown rows', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'one', id: 'dm-1' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'two', id: 'dm-2' }, options);
  const first = readAgentInbox('nova', { limit: 1 }, options);
  if (first.status !== 'ok') throw new Error('inbox read failed');
  const resume = first.nextCursor;
  const { records, pending, expire } = follow({ agent: 'nova', after: resume }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-2']);
});

it('streams mail appended after the stream starts', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  const { records, pending, expire } = follow({ agent: 'nova', intervalMs: 100 }, {}, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'late mail', id: 'dm-late' }, options);
  await vi.waitFor(() => expect(messages(records)).toHaveLength(1), { timeout: 20_000, interval: 200 });
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(messages(records)[0]).toMatchObject({ envelope: { id: 'dm-late' }, kind: 'dm' });
});

it('reports unknown-agent for an unregistered ref and invalid for a bad request', async () => {
  const options = setup();
  const ghost = follow({ agent: 'ghost' }, {}, options);
  ghost.expire();
  const ghostResult = await ghost.pending;
  expect(ghostResult.status).toBe('unknown-agent');
  // No ok page ever ran, so no coverage count was ever verified — the field
  // stays absent rather than claiming the clean 0 a verified scan reports.
  expect(ghostResult.skipped).toBeUndefined();
  const bad = follow({ durationMs: 0 }, {}, options);
  bad.expire();
  expect((await bad.pending).status).toBe('invalid');
  const badInterval = follow({ intervalMs: 5 }, {}, options);
  badInterval.expire();
  expect((await badInterval.pending).status).toBe('invalid');
  expect(validAgentBusFollowRequest({ agent: 'nova', durationMs: 1000 })).toBe(true);
  expect(validAgentBusFollowRequest({ agent: '', durationMs: 1000 })).toBe(false);
});

it('fails the stream when the output rejects a record', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'one', id: 'dm-1' }, options);
  const records: AgentBusFollowRecord[] = [];
  const now = 0;
  const pending = followAgentBus({ agent: 'nova', durationMs: 5000, intervalMs: 100 }, options, {
    emit: (record: AgentBusFollowRecord) => {
      if (record.type === 'message') throw new Error('sink closed');
      records.push(record);
    },
    clock: () => now,
  });
  const result = await pending;
  expect(result.status).toBe('output-unavailable');
  expect(result.delivered).toBe(0);
});

it('cancels on abort', async () => {
  const options = setup();
  register(options, 'nova');
  const controller = new AbortController();
  const records: AgentBusFollowRecord[] = [];
  const now = 0;
  const pending = followAgentBus({ agent: 'nova', durationMs: 60_000, intervalMs: 100 }, options, {
    emit: (record: AgentBusFollowRecord) => { records.push(record); },
    signal: controller.signal,
    clock: () => now,
  });
  controller.abort();
  const result = await pending;
  expect(result.status).toBe('cancelled');
});

it('maps injected page statuses honestly: retryable pauses, unavailable and invalid fail', async () => {
  const options = setup();
  const okPage: InboxPage = { status: 'ok', agent: 'nova', messages: [], nextCursor: 0 };
  const unavailable = follow({ agent: 'nova' }, {
    read: () => ({ status: 'unavailable', reason: 'store down' }),
  }, options);
  unavailable.expire();
  expect((await unavailable.pending).status).toBe('source-unavailable');
  const invalid = follow({ agent: 'nova' }, {
    read: () => ({ status: 'invalid', reason: 'bad filter' }),
  }, options);
  invalid.expire();
  expect((await invalid.pending).status).toBe('invalid');
  // A retryable page pauses and re-reads; the next ok page lets the stream expire normally.
  let calls = 0;
  const retryable = follow({ agent: 'nova', intervalMs: 100 }, {
    read: () => (++calls === 1 ? { status: 'retryable', reason: 'contended' } : okPage),
  }, options);
  await new Promise(resolve => setTimeout(resolve, 250));
  retryable.expire();
  const result = await retryable.pending;
  expect(result.status).toBe('expired');
  expect(calls).toBeGreaterThanOrEqual(2);
});

/** Bulk-seeds a valid private store; per-row appends are too slow for >100 rows. */
function seedInbox(root: string, rows: BusInboxReceipt[]): void {
  mkdirSync(join(root, 'bus-inbox'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'bus-inbox', 'messages.json'), JSON.stringify(rows), { mode: 0o600 });
}

it('drains a backlog across full pages inside one deadline', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  // 105 addressed receipts: two full 100-row reads plus a tail, all inside the
  // stream's own polls — the full-page fast path must not sleep between them.
  seedInbox(options.root!, Array.from({ length: 105 }, (_, index) => {
    const envelope: BusEnvelope = { id: `dm-${index}`, from: 'agent:atlas', to: 'agent:nova',
      priority: 'P2', ttl: 3_600_000, body: { fake: 'data' } };
    return { cursor: index + 1, receivedAt: 1_000, envelope };
  }));
  const { records, pending, expire } = follow({ agent: 'nova', durationMs: 30_000 }, {}, options);
  await vi.waitFor(() => expect(messages(records)).toHaveLength(105), { timeout: 20_000, interval: 200 });
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(result.delivered).toBe(105);
});

/** Corrupts the first retained row's envelope so the tolerant scan skips it. */
function damageFirstRow(options: UnifiedBusOptions): void {
  const file = join(options.root!, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  snapshot.rows[0].envelope = {};
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
}

it('reports damaged retained rows as skipped coverage on checkpoints and the result', async () => {
  const options = setup();
  register(options, 'atlas', 'nova');
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'first dm', id: 'dm-1' }, options);
  await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'second dm', id: 'dm-2' }, options);
  // The strict paged read failed the whole stream on this row; the tolerant
  // page scan skips and counts it — and the stream must carry that coverage
  // count the way every sibling inbox read already does.
  damageFirstRow(options);
  const { records, pending, expire } = follow({ agent: 'nova' }, {}, options);
  expire();
  const result = await pending;
  expect(result.status).toBe('expired');
  expect(result.skipped).toBe(1);
  expect(messages(records).map(row => row.envelope.id)).toEqual(['dm-2']);
  const checkpoints = records.filter((row): row is Extract<AgentBusFollowRecord, { type: 'checkpoint' }> =>
    row.type === 'checkpoint');
  expect(checkpoints.length).toBeGreaterThan(0);
  expect(checkpoints.every(row => row.skipped === 1)).toBe(true);
});

describe('agents bus follow CLI', () => {
  function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [];
    const err: string[] = [];
    return runAgentsBusUnified(args, text => out.push(text), text => err.push(text), env)
      .then(code => ({ code, out, err }));
  }

  // The CLI reads with the real clock, so CLI-bound mail must be stamped with
  // real time too — a fixed fake `now` would expire every receipt on read.
  function cliSetup(): UnifiedBusOptions {
    return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => Date.now() };
  }

  it('requires --json and --duration-ms', async () => {
    const options = cliSetup();
    register(options, 'nova');
    const root = options.root!;
    expect((await cli(['follow', 'nova', '--duration-ms', '50', '--root', root])).code).toBe(2);
    expect((await cli(['follow', 'nova', '--json', '--root', root])).code).toBe(2);
    expect((await cli(['follow', 'nova', '--json', '--duration-ms', '0', '--root', root])).code).toBe(2);
  });

  it('emits JSONL message and checkpoint records and exits 0 on expiry', async () => {
    const options = cliSetup();
    register(options, 'atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'cli mail', id: 'dm-cli' }, options);
    const { code, out } = await cli(['follow', 'nova', '--json', '--duration-ms', '300', '--interval-ms', '100',
      '--root', options.root!]);
    expect(code).toBe(0);
    const lines = out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const row = lines.find(record => record.type === 'message');
    expect(row).toMatchObject({ kind: 'dm', fromAgent: 'atlas', summary: expect.stringContaining('cli mail') });
    expect(row.envelope.id).toBe('dm-cli');
    expect(lines.at(-1)).toMatchObject({ type: 'checkpoint' });
  });

  it('reports unknown-agent with exit 1', async () => {
    const options = cliSetup();
    const { code } = await cli(['follow', 'ghost', '--json', '--duration-ms', '100', '--root', options.root!]);
    expect(code).toBe(1);
  });

  it('requires --in-reply-to with --until-reply', async () => {
    const options = cliSetup();
    register(options, 'nova');
    const { code, err } = await cli(['follow', 'nova', '--json', '--duration-ms', '100',
      '--until-reply', '--root', options.root!]);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('--until-reply requires --in-reply-to');
  });

  it('ends --until-reply \'replied\' with exit 0 on the awaited reply', async () => {
    const options = cliSetup();
    register(options, 'atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, options);
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'unrelated', id: 'dm-noise', replyTo: 'other' }, options);
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the answer', id: 'dm-reply', replyTo: 'dm-req' }, options);
    const { code, out } = await cli(['follow', 'nova', '--json', '--duration-ms', '5000', '--interval-ms', '100',
      '--in-reply-to', 'dm-req', '--until-reply', '--root', options.root!]);
    expect(code).toBe(0);
    const lines = out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const row = lines.find(record => record.type === 'message');
    expect(row).toMatchObject({ envelope: { id: 'dm-reply' }, summary: expect.stringContaining('the answer') });
    expect(lines.at(-1)).toMatchObject({ type: 'checkpoint' });
    expect(lines.filter(record => record.type === 'message')).toHaveLength(1);
  });

  it('exits 1 when --until-reply closes its window without the awaited reply', async () => {
    const options = cliSetup();
    register(options, 'atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'the request', id: 'dm-req' }, options);
    const { code, out } = await cli(['follow', 'nova', '--json', '--duration-ms', '250', '--interval-ms', '100',
      '--in-reply-to', 'dm-req', '--until-reply', '--root', options.root!]);
    expect(code).toBe(1);
    const lines = out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(lines.filter(record => record.type === 'message')).toHaveLength(0);
    expect(lines.at(-1)).toMatchObject({ type: 'checkpoint' });
  });

  it('applies --key claim-key overlap inside the watch', async () => {
    const options = cliSetup();
    register(options, 'atlas', 'nova');
    const post = (id: string, body: unknown) =>
      expect(appendBusInbox({ id, from: 'atlas', to: 'agent:nova', priority: 'P3', ttl: 10 ** 15, body },
        { root: options.root! }).status).toBe('posted');
    post('k-post', { kind: 'work.post', jobId: 'RQ-K-1', title: 't', repo: 'o/n', claimKeys: ['repo:o/n'] });
    post('k-res', { kind: 'work.result', jobId: 'RQ-K-1', claimKey: 'repo:o/n', queueId: 'q', receiptId: 'r', outcome: 'complete' });
    post('k-queue', { kind: 'work.post', jobId: 'RQ-K-2', title: 't', repo: 'o/n', claimKeys: ['queue:RQ-K-2'] });
    post('k-note', { kind: 'note', text: 'plain' });
    const watch = async (key: string) => {
      const { code, out } = await cli(['follow', 'nova', '--json', '--duration-ms', '250', '--interval-ms', '100',
        '--key', key, '--root', options.root!]);
      expect(code).toBe(0);
      return out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter((record: { type: string }) => record.type === 'message')
        .map((record: { envelope: { id: string } }) => record.envelope.id).sort();
    };
    expect(await watch('repo:o/n')).toEqual(['k-post', 'k-res']);
    expect(await watch('queue:RQ-K-2')).toEqual(['k-queue']);
    expect(await watch('repo:other/repo')).toEqual([]);
    // The key grammar is the shared v2 claim-key grammar; anything
    // parseClaimKey rejects is a usage error before the watch runs.
    for (const bad of ['bogus', 'repo:', 'has space']) {
      expect((await cli(['follow', 'nova', '--json', '--duration-ms', '100', '--key', bad,
        '--root', options.root!])).code).toBe(2);
    }
  });

  it('applies --repo body scope inside the watch', async () => {
    const options = cliSetup();
    register(options, 'atlas', 'nova');
    const post = (id: string, body: unknown) =>
      expect(appendBusInbox({ id, from: 'atlas', to: 'agent:nova', priority: 'P3', ttl: 10 ** 15, body },
        { root: options.root! }).status).toBe('posted');
    post('r-post', { kind: 'work.post', jobId: 'RQ-R-1', title: 't', repo: 'o/n', claimKeys: ['repo:o/n'] });
    post('r-res', { kind: 'work.result', jobId: 'RQ-R-1', claimKey: 'repo:o/n', queueId: 'q', receiptId: 'r', outcome: 'complete' });
    post('r-queue', { kind: 'work.result', jobId: 'RQ-R-2', claimKey: 'queue:RQ-R-2', queueId: 'q', receiptId: 'r', outcome: 'complete' });
    post('r-other', { kind: 'work.post', jobId: 'RQ-R-3', title: 't', repo: 'other/repo', claimKeys: ['repo:other/repo'] });
    post('r-note', { kind: 'note', text: 'plain' });
    const watch = async (repo: string) => {
      const { code, out } = await cli(['follow', 'nova', '--json', '--duration-ms', '250', '--interval-ms', '100',
        '--repo', repo, '--root', options.root!]);
      expect(code).toBe(0);
      return out.join('\n').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter((record: { type: string }) => record.type === 'message')
        .map((record: { envelope: { id: string } }) => record.envelope.id).sort();
    };
    expect(await watch('o/n')).toEqual(['r-post', 'r-res']);
    expect(await watch('O/N')).toEqual(['r-post', 'r-res']);
    expect(await watch('absent/repo')).toEqual([]);
    // --repo takes the owner/name slug grammar; anything else is a usage error.
    for (const bad of ['bogus', 'has space', 'a/b/c', 'o/']) {
      expect((await cli(['follow', 'nova', '--json', '--duration-ms', '100', '--repo', bad,
        '--root', options.root!])).code).toBe(2);
    }
  });
});
