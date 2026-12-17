import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetJobRead } from '../src/cli/fleet-job-read.js';
import { scanBusInbox } from '../src/core/fleet/bus-inbox.js';
import { getFleetJobDetail } from '../src/core/fleet/runs-job-detail.js';
import { getFleetJobChanges } from '../src/core/fleet/runs-job-changes.js';

let root: string;
let runs: string;
let output: string[];
let errors: string[];
let now: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'job-bus-'));
  runs = join(root, 'runs');
  await mkdir(runs);
  await writeFile(join(runs, 'JOB1.launch'), 'launched JOB1 main pid 123 base abcdef0\n');
  output = []; errors = []; now = 1000;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function setup() {
  const options = { root: join(root, 'fleet'), now: () => now };
  const scan = vi.fn(() => scanBusInbox(options));
  const deps = { detail: (id: string) => getFleetJobDetail(id, { runsDir: runs }), changes: getFleetJobChanges,
    scanBus: scan,
    output: { log: (s: string) => output.push(s), stdout: (s: string) => output.push(s), stderr: (s: string) => errors.push(s) } };
  const rows: Array<{ cursor: number; receivedAt: number; envelope: unknown }> = [];
  const post = (id: string, from: string, to: string, body: unknown, ttl = 10000, priority = 'P1') => {
    rows.push({ cursor: rows.length + 1, receivedAt: now, envelope: { id, from, to, body, ttl, priority } });
  };
  // `raw` writes an arbitrary snapshot payload (v1 row array or v2
  // {version, highWater, rows} object) for sparse-cursor and damaged-row cases.
  let raw: unknown;
  const flush = async () => {
    const payload = raw !== undefined ? raw : rows.length ? rows : undefined;
    if (payload === undefined) return;
    const directory = join(options.root, 'bus-inbox');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, 'messages.json'), JSON.stringify(payload), { mode: 0o600 });
  };
  const run = async (...args: string[]) => {
    output = []; errors = [];
    await flush();
    const code = await cmdFleetJobRead(args, deps);
    return { code, result: output.length ? JSON.parse(output[0]!) : undefined };
  };
  return { options, scan, deps, post, run, flush, raw: (value: unknown) => { raw = value; } };
}

describe('fleet job retained bus context', () => {
  it('filters exact labels, marks broadcasts, omits expired and unrelated bodies, and scrubs output', async () => {
    const { post, run } = setup();
    post('in', 'mason', 'JOB1', { text: 'incoming' });
    post('out', 'JOB1', 'mason', { text: 'outgoing' });
    post('all', 'other', 'all', { text: 'broadcast' });
    post('near1', 'mason', 'JOB10', { text: 'private unrelated one' });
    post('near2', 'xJOB1', 'mason', { text: 'private unrelated two' });
    post('expired', 'mason', 'JOB1', { text: 'expired body' }, 1);
    post('safe', 'mason', 'JOB1', { text: 'token=synthetic_fixture_value_123456' });
    now += 2;
    const { code, result } = await run('JOB1', '--bus', '--json');
    expect(code).toBe(0);
    expect(result).toMatchObject({ schema: 'fleet.job.bus.v1', job: 'JOB1', source: 'available', scannedThrough: 7, hasMore: false, truncated: false });
    expect(result.messages.map((row: { envelope: { id: string }; category: string }) => [row.envelope.id, row.category]))
      .toEqual([['in', 'direct'], ['out', 'direct'], ['all', 'broadcast'], ['safe', 'direct']]);
    expect(JSON.stringify(result)).not.toMatch(/private unrelated|expired body|synthetic_fixture_value/);
  });

  it('narrows the job-scoped page with the shared bus-read address and text filters', async () => {
    const { post, run } = setup();
    post('dm-in', 'mason', 'JOB1', { text: 'please review the patch' });
    post('dm-out', 'JOB1', 'mason', { text: 'review done' });
    post('bcast', 'other', 'all', { text: 'broadcast noise' });
    post('elsewhere', 'mason', 'JOB2', { text: 'different job' });
    const ids = (result: { messages: Array<{ envelope: { id: string } }> }) => result.messages.map(row => row.envelope.id);
    // --from keeps only mail one sender wrote inside the job scope.
    expect(ids((await run('JOB1', '--bus', '--from', 'mason', '--json')).result)).toEqual(['dm-in']);
    // --exclude-from drops that sender's rows; the broadcast survives.
    expect(ids((await run('JOB1', '--bus', '--exclude-from', 'mason', '--json')).result)).toEqual(['dm-out', 'bcast']);
    // --to narrows the to endpoint on this bidirectional scope: only the
    // outbound leg addressed to mason survives.
    expect(ids((await run('JOB1', '--bus', '--to', 'mason', '--json')).result)).toEqual(['dm-out']);
    // --with keeps the two-way job↔peer exchange in either direction;
    // broadcasts and out-of-scope rows drop.
    expect(ids((await run('JOB1', '--bus', '--with', 'mason', '--json')).result)).toEqual(['dm-in', 'dm-out']);
    // --contains matches the scrubbed one-line summary, case-insensitive.
    expect(ids((await run('JOB1', '--bus', '--contains', 'REVIEW', '--json')).result)).toEqual(['dm-in', 'dm-out']);
    // --priority keeps one band; every fixture row is P1.
    expect(ids((await run('JOB1', '--bus', '--priority', 'P0', '--json')).result)).toEqual([]);
    post('urgent', 'mason', 'JOB1', { text: 'urgent ping' }, 10000, 'P0');
    expect(ids((await run('JOB1', '--bus', '--priority', 'P0', '--json')).result)).toEqual(['urgent']);
  });

  it('applies body-citation, window, channel and id filters inside the job scope', async () => {
    const { post, run } = setup();
    post('note', 'mason', 'JOB1', { kind: 'note', thread: 'deploy', text: 'threaded note' });
    post('result', 'JOB1', 'mason', { kind: 'work.result', outcome: 'failed', jobId: 'JOB9' });
    post('reply', 'mason', 'JOB1', { inReplyTo: 'note', text: 'the answer' });
    post('room', 'JOB1', 'group:eng:alerts', { text: 'room post' });
    const ids = (result: { messages: Array<{ envelope: { id: string } }> }) => result.messages.map(row => row.envelope.id);
    expect(ids((await run('JOB1', '--bus', '--thread', 'deploy', '--json')).result)).toEqual(['note']);
    expect(ids((await run('JOB1', '--bus', '--result', 'failed', '--json')).result)).toEqual(['result']);
    // --job keeps bodies citing that job id, not the address scope's own label.
    expect(ids((await run('JOB1', '--bus', '--job', 'JOB9', '--json')).result)).toEqual(['result']);
    expect(ids((await run('JOB1', '--bus', '--job', 'JOB1', '--json')).result)).toEqual([]);
    expect(ids((await run('JOB1', '--bus', '--in-reply-to', 'note', '--json')).result)).toEqual(['reply']);
    expect(ids((await run('JOB1', '--bus', '--id', 'reply', '--json')).result)).toEqual(['reply']);
    expect(ids((await run('JOB1', '--bus', '--body-kind', 'note', '--json')).result)).toEqual(['note']);
    expect(ids((await run('JOB1', '--bus', '--channel', 'eng', '--json')).result)).toEqual(['room']);
    expect(ids((await run('JOB1', '--bus', '--group-topic', 'alerts', '--json')).result)).toEqual(['room']);
    // Every fixture row was received at now=1000: the [since, before) window
    // is inclusive below and exclusive above, like every other bus read.
    expect(ids((await run('JOB1', '--bus', '--since', '500', '--before', '1500', '--json')).result))
      .toEqual(['note', 'result', 'reply', 'room']);
    expect(ids((await run('JOB1', '--bus', '--since', '1001', '--json')).result)).toEqual([]);
    expect(ids((await run('JOB1', '--bus', '--before', '1000', '--json')).result)).toEqual([]);
    // --key keeps rows whose body declares an overlapping claim key — the
    // same claimKeysOverlap verdict every other bus read's key filter applies.
    post('claim', 'mason', 'JOB1', { kind: 'work.post', jobId: 'RQ-9', title: 't', repo: 'o/n', claimKeys: ['repo:o/n', 'path:o/n:src/**'] });
    post('claimless', 'mason', 'JOB1', { kind: 'work.status', jobId: 'RQ-9', status: 'open' });
    post('pr-scoped', 'mason', 'JOB1', { kind: 'work.release', claimKey: 'pr:o/n#7', token: 'tok', outcome: 'released' });
    post('queue-scoped', 'mason', 'JOB1', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 });
    expect(ids((await run('JOB1', '--bus', '--key', 'repo:o/n', '--json')).result)).toEqual(['claim']);
    expect(ids((await run('JOB1', '--bus', '--key', 'path:o/n:src/deep/**', '--json')).result)).toEqual(['claim']);
    expect(ids((await run('JOB1', '--bus', '--key', 'queue:missing', '--json')).result)).toEqual([]);
    expect(ids((await run('JOB1', '--bus', '--key', 'repo:o/n', '--job', 'RQ-9', '--json')).result)).toEqual(['claim']);
    // --repo keeps rows whose body provably scopes to the owner/name repo —
    // the same busBodyRepoMatch verdict every other bus read's repo filter
    // applies: the work.post's own repo slug and the pr: claim key both
    // prove o/n while a queue: key names no repo and never matches.
    expect(ids((await run('JOB1', '--bus', '--repo', 'o/n', '--json')).result)).toEqual(['claim', 'pr-scoped']);
    expect(ids((await run('JOB1', '--bus', '--repo', 'O/N', '--json')).result)).toEqual(['claim', 'pr-scoped']);
    expect(ids((await run('JOB1', '--bus', '--repo', 'o/other', '--json')).result)).toEqual([]);
    expect(ids((await run('JOB1', '--bus', '--repo', 'o/n', '--job', 'RQ-9', '--json')).result)).toEqual(['claim']);
  });

  it('counts filtered matches toward --limit and resumes the scan honestly', async () => {
    const { post, run } = setup();
    for (let i = 0; i < 101; i++) post(`other-${i}`, 'other', 'JOB10', 'unrelated');
    post('noise', 'mason', 'JOB1', { text: 'unrelated noise' });
    post('wanted', 'lead', 'JOB1', { text: 'wanted work' });
    const first = await run('JOB1', '--bus', '--from', 'lead', '--limit', '1', '--json');
    expect(first.code).toBe(0);
    // The filter drops 'noise' but the scan still reports where it stopped:
    // scannedThrough is a cursor over retained rows, not over matches.
    expect(first.result).toMatchObject({ scannedThrough: 103, hasMore: false, truncated: false, skipped: 0,
      messages: [{ envelope: { id: 'wanted' } }] });
    expect(first.result.messages).toHaveLength(1);
  });

  it('rejects invalid filter values and filter flags without --bus before any inbox access', async () => {
    const { scan, run } = setup();
    for (const args of [
      ['JOB1', '--from', 'mason'], ['JOB1', '--with', 'mason'], ['JOB1', '--priority', 'P0'],
      ['JOB1', '--bus', '--priority', 'P9'], ['JOB1', '--bus', '--kind', 'bogus'],
      ['JOB1', '--bus', '--result', 'bogus'], ['JOB1', '--bus', '--channel', 'Bad Channel'],
      ['JOB1', '--bus', '--topic', 'not a topic'], ['JOB1', '--bus', '--since', 'junk'],
      ['JOB1', '--bus', '--with', 'mason', '--with', 'other'], ['JOB1', '--bus', '--from', '--to'],
      ['JOB1', '--bus', '--contains', ''], ['JOB1', '--bus', '--id', 'has space'],
      ['JOB1', '--key', 'repo:o/n'], ['JOB1', '--bus', '--key', 'not a claim key'],
      ['JOB1', '--bus', '--key', 'repo:'], ['JOB1', '--repo', 'o/n'],
      ['JOB1', '--bus', '--repo', 'not a repo'], ['JOB1', '--bus', '--repo', 'a/b/c'],
      ['JOB1', '--bus', '--repo'], ['JOB1', '--bus', '--repo', '--json'],
    ]) expect((await run(...args)).code).not.toBe(0);
    expect(scan).not.toHaveBeenCalled();
  });

  it('scans past a full unrelated page and resumes without skipping matches', async () => {
    const { post, run, scan } = setup();
    for (let i = 0; i < 101; i++) post(`other-${i}`, 'other', 'JOB10', 'unrelated');
    post('first', 'mason', 'JOB1', 'first match');
    post('second', 'JOB1', 'mason', 'second match');
    const first = await run('JOB1', '--bus', '--limit', '1', '--json');
    expect(first.code).toBe(0);
    expect(first.result).toMatchObject({ scannedThrough: 102, hasMore: true, truncated: true, messages: [{ envelope: { id: 'first' } }] });
    // The tolerant scan is one bounded snapshot read per page request.
    expect(scan).toHaveBeenCalledTimes(1);
    const second = await run('JOB1', '--bus', '--after', String(first.result.scannedThrough), '--limit', '1', '--json');
    expect(second.result).toMatchObject({ scannedThrough: 103, hasMore: false, truncated: false, messages: [{ envelope: { id: 'second' } }] });
  });

  it('keeps sparse post-pruning cursors in scope and resumes on the high-water mark', async () => {
    const { raw, run } = setup();
    const row = (cursor: number, id: string, to = 'JOB1') => ({ cursor, receivedAt: now,
      envelope: { id, from: 'mason', to, priority: 'P1', ttl: 10000, body: { text: id } } });
    // highWater 50 with only cursors {1,2,50} retained — the shape a store
    // takes after expired rows are pruned on later appends.
    raw({ version: 2, highWater: 50, rows: [row(1, 'first'), row(2, 'second'), row(50, 'newest')] });
    const all = await run('JOB1', '--bus', '--json');
    expect(all.code).toBe(0);
    expect(all.result).toMatchObject({ source: 'available', skipped: 0, scannedThrough: 50, hasMore: false, truncated: false });
    expect(all.result.messages.map((m: { envelope: { id: string } }) => m.envelope.id)).toEqual(['first', 'second', 'newest']);
    // A resume cursor inside the sparse range — past the retained count but
    // under the high-water mark — is valid and still reaches the newest row.
    const tail = await run('JOB1', '--bus', '--after', '10', '--json');
    expect(tail.code).toBe(0);
    expect(tail.result.messages.map((m: { envelope: { id: string } }) => m.envelope.id)).toEqual(['newest']);
    expect(tail.result).toMatchObject({ scannedThrough: 50, hasMore: false, truncated: false });
    // Past the high-water mark the cursor is a usage error, like the paged read.
    expect((await run('JOB1', '--bus', '--after', '51', '--json')).code).toBe(2);
  });

  it('pages sparse cursors honestly: --limit stops on live rows and resume finds the rest', async () => {
    const { raw, run } = setup();
    const row = (cursor: number, id: string, to = 'JOB1') => ({ cursor, receivedAt: now,
      envelope: { id, from: 'mason', to, priority: 'P1', ttl: 10000, body: { text: id } } });
    raw({ version: 2, highWater: 50, rows: [row(1, 'a'), row(2, 'b'), row(30, 'noise', 'JOB2'), row(50, 'c')] });
    const seen: string[] = [];
    let after = '0';
    for (let page = 0; page < 4; page += 1) {
      const { code, result } = await run('JOB1', '--bus', '--limit', '1', '--after', after, '--json');
      expect(code).toBe(0);
      for (const m of result.messages as Array<{ envelope: { id: string } }>) seen.push(m.envelope.id);
      after = String(result.scannedThrough);
      if (!result.hasMore) break;
    }
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(after).toBe('50');
  });

  it('skips a damaged retained row and reports the verified skipped count', async () => {
    const { raw, run } = setup();
    const row = (cursor: number, id: string) => ({ cursor, receivedAt: now,
      envelope: { id, from: 'mason', to: 'JOB1', priority: 'P1', ttl: 10000, body: { text: id } } });
    raw({ version: 2, highWater: 3, rows: [
      row(1, 'good1'),
      { cursor: 2, receivedAt: 'not-a-number', envelope: { id: 'damaged', from: 'x', to: 'JOB1', priority: 'P1', ttl: 1, body: null } },
      row(3, 'good2'),
    ]});
    const { code, result } = await run('JOB1', '--bus', '--json');
    expect(code).toBe(0);
    expect(result).toMatchObject({ source: 'available', skipped: 1, scannedThrough: 3, hasMore: false, truncated: false });
    expect(result.messages.map((m: { envelope: { id: string } }) => m.envelope.id)).toEqual(['good1', 'good2']);
  });

  it('reports missing and unavailable storage and does not leak unavailable details', async () => {
    const { options, run } = setup();
    expect((await run('JOB1', '--bus', '--json')).result)
      .toMatchObject({ source: 'missing', messages: [], scannedThrough: 0, skipped: 0 });
    await mkdir(options.root);
    await chmod(options.root, 0o755);
    const unavailable = await run('JOB1', '--bus', '--json');
    expect(unavailable.code).toBe(1);
    expect(unavailable.result).toMatchObject({ source: 'unavailable', messages: [] });
    // An unreadable store leaves coverage unknown — skipped stays absent,
    // never an invented 0.
    expect(unavailable.result.skipped).toBeUndefined();
    expect(JSON.stringify(unavailable.result)).not.toContain(root);
  });

  it('rejects unknown and invalid jobs before any inbox access, and rejects invalid combinations', async () => {
    const { scan, run } = setup();
    for (const args of [
      ['ABSENT', '--bus'], ['../bad', '--bus'], ['JOB1\n', '--bus'],
      ['JOB1', '--bus', '--watch'], ['JOB1', '--bus', '--log'], ['JOB1', '--bus', '--prompt'],
      ['JOB1', '--bus', '--changes'], ['JOB1', '--bus', '--notes'], ['JOB1', '--bus', '--require-published', '--json'],
      ['JOB1', '--after', '1'], ['JOB1', '--limit', '1'], ['JOB1', '--bus', '--limit', '0'],
      ['JOB1', '--bus', '--limit', '101'], ['JOB1', '--bus', '--after', '-1'], ['JOB1', '--bus', '--after', '1', '--after', '2'],
    ]) expect((await run(...args)).code).not.toBe(0);
    expect(scan).not.toHaveBeenCalled();
    expect((await run('JOB1', '--bus', '--after', '1')).code).toBe(2);
  });

  it('prints the same sanitized categorized payload in text mode', async () => {
    const { post, deps, flush } = setup();
    post('text', 'mason', 'JOB1', { text: 'token=synthetic_fixture_value_123456' });
    await flush();
    expect(await cmdFleetJobRead(['JOB1', '--bus'], deps)).toBe(0);
    expect(output.join('')).toContain('"category": "direct"');
    expect(output.join('')).not.toContain('synthetic_fixture_value');
  });
});
