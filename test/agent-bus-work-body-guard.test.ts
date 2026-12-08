import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUS_OPERATION_BODY_KINDS, busOperationBodyKind, busOperationBodyRefusal,
} from '../src/core/agents/bus-v2-schema.js';
import { createAgentBusApi } from '../src/core/verse/agent-bus-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxOptions, type BusInboxPost } from '../src/core/fleet/bus-inbox.js';
import { postBusBatch } from '../src/core/fleet/bus-batch-post.js';
import { readBusWorkFeed } from '../src/core/agents/bus-work-feed-read.js';
import { cmdCommsBus, type CommsBusDependencies } from '../src/cli/comms-bus.js';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const OPERATION_BODIES: Record<(typeof BUS_OPERATION_BODY_KINDS)[number], unknown> = {
  'work.post': { kind: 'work.post', jobId: 'fake-job', title: 'Fake job', repo: 'fake/repo', claimKeys: ['repo:fake/repo'] },
  'work.status': { kind: 'work.status', jobId: 'fake-job', status: 'running' },
  'work.result': { kind: 'work.result', jobId: 'fake-job', claimKey: 'repo:fake/repo',
    queueId: `peer-work-${'0'.repeat(32)}`, receiptId: `pw-${'0'.repeat(32)}`, outcome: 'complete' },
  'work.claim': { kind: 'work.claim', op: 'acquire', claimKey: 'repo:fake/repo', owner: 'fake-agent', leaseMs: 600_000 },
  'work.release': { kind: 'work.release', claimKey: 'repo:fake/repo', token: '0'.repeat(64), outcome: 'released' },
};
const envelope = (id: string, body: unknown) => ({
  id: `fake-${id}`, from: 'fake-agent', to: 'fake-peer', priority: 'P2', ttl: 60_000, body,
});

describe('busOperationBodyKind', () => {
  it('recognizes exactly the five v2 work-operation kinds on the body kind field', () => {
    for (const kind of BUS_OPERATION_BODY_KINDS) {
      expect(busOperationBodyKind(OPERATION_BODIES[kind])).toBe(kind);
      expect(busOperationBodyKind({ kind })).toBe(kind);
    }
    expect(busOperationBodyRefusal('work.post')).toEqual({
      status: 'refused', kind: 'work.post', use: 'agents bus work post',
    });
  });

  it('leaves mail, unknown kinds and non-object bodies appendable', () => {
    for (const body of [
      { kind: 'note', text: 'hi' }, { kind: 'context', text: 'ctx' }, { kind: 'wake', target: 'x', reason: 'r' },
      { kind: 'group.message' }, { kind: 'Work.Post' }, { kind: 'work.post ' }, { kind: 'work.posts' },
      { kind: 42 }, { kind: null }, {}, 'work.post', 42, null, undefined, [],
      // The discriminator is the body's own top-level kind field only: a
      // nested operation body inside mail-shaped payloads stays mail, exactly
      // like the feed projection which never reads below the top level.
      { kind: 'note', payload: { kind: 'work.post' } },
      { kind: 'group.message', value: OPERATION_BODIES['work.post'] },
    ]) {
      expect(busOperationBodyKind(body), JSON.stringify(body)).toBeNull();
    }
  });
});

describe('POST /api/verse/agent-bus work-operation refusal', () => {
  const PATH = '/api/verse/agent-bus';
  const TOKEN = 'fake-mutation-token';
  let home: string;
  let root: string;
  let append: (input: unknown, options?: BusInboxOptions) => BusInboxPost;
  let postSeq: number;
  const now = 1_800_000_000_000;

  beforeEach(() => {
    home = tempDir('v2guard-http-');
    vi.stubEnv('ASHLR_HOME', join(home, 'ashlr'));
    root = join(home, 'fleet');
    postSeq = 0;
    append = vi.fn((input: unknown) => appendBusInbox(input, { root, now: () => now }));
  });

  async function post(body: unknown, api = createAgentBusApi({ append })) {
    const req = Readable.from([JSON.stringify(envelope(`http-${++postSeq}`, body))]) as unknown as IncomingMessage;
    req.url = PATH; req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'x-ashlr-token': TOKEN };
    let status = 0, wire: Record<string, unknown> = {};
    const res = { headersSent: false,
      writeHead(this: { headersSent: boolean }, code: number) { status = code; this.headersSent = true; },
      end(payload: string) { wire = JSON.parse(payload) as Record<string, unknown>; } } as unknown as ServerResponse;
    const ctx = { cfg: {}, token: TOKEN, allowDispatch: true,
      readSession: { id: 'fake-session', expiresAt: now + 60_000 } } as VerseApiContext;
    expect(await api(ctx, req, res, PATH, 'POST')).toBe(true);
    return { status, wire };
  }

  it('refuses work.post, work.status and work.result as v2 mail-append refusals', async () => {
    for (const kind of ['work.post', 'work.status', 'work.result'] as const) {
      const result = await post(OPERATION_BODIES[kind]);
      expect(result.status, kind).toBe(400);
      expect(result.wire, kind).toEqual({ v: 2, ...busOperationBodyRefusal(kind) });
    }
    expect(append).not.toHaveBeenCalled();
    expect(listBusInboxAfter(0, 50, { root, now: () => now })).toMatchObject({ status: 'ok', messages: [] });
  });

  it('keeps work.claim and work.release on the claim-operation path, never the append path', async () => {
    // A valid acquire executes against the coordination table and answers the
    // v2 claim contract — proof the claim interception still runs first.
    const acquired = await post(OPERATION_BODIES['work.claim']);
    expect(acquired.status).toBe(201);
    expect(acquired.wire).toMatchObject({ v: 2, status: 'acquired',
      claim: { claimKey: 'repo:fake/repo', owner: 'fake-agent' } });
    // A malformed claim body is the claim executor's own invalid answer, not
    // the mail-append refusal — the two v2 refusal vocabularies stay distinct.
    const invalid = await post({ kind: 'work.claim', op: 'acquire', claimKey: 'bogus', owner: 'a', leaseMs: 1 });
    expect(invalid).toMatchObject({ status: 400, wire: { v: 2, status: 'invalid' } });
    expect(append).not.toHaveBeenCalled();
  });

  it('still appends ordinary mail bodies', async () => {
    for (const body of [{ kind: 'note', text: 'hi' }, { kind: 'context', text: 'ctx' },
      { kind: 'wake', target: 'fake-peer', reason: 'r' }, { text: 'opaque v1 body' }]) {
      const result = await post(body);
      expect(result.status, JSON.stringify(body)).toBe(201);
      expect(result.wire).toMatchObject({ v: 1, status: 'posted' });
    }
    expect(append).toHaveBeenCalledTimes(4);
  });
});

describe('comms bus post --file and post-batch work-operation refusal', () => {
  let root: string;
  let fileCount: number;
  const options = () => ({ root, now: () => 100 });

  beforeEach(() => {
    root = tempDir('v2guard-cli-');
    fileCount = 0;
  });

  async function run(args: string[], input?: string) {
    const lines: string[] = [];
    const deps: CommsBusDependencies = {
      emit: json => { lines.push(json); },
      ...(input === undefined ? {} : { stdin: Readable.from([input]) }),
    };
    const code = await cmdCommsBus(args, options(), deps);
    return { code, out: lines.map(line => JSON.parse(line) as Record<string, unknown>) };
  }
  const envelopeFile = (body: unknown) => {
    const file = join(root, `fake-envelope-${fileCount++}.json`);
    writeFileSync(file, JSON.stringify(envelope(`cli-${fileCount}`, body)), { mode: 0o600 });
    return file;
  };

  it('refuses every work-operation body on post --file and appends nothing', async () => {
    for (const kind of BUS_OPERATION_BODY_KINDS) {
      const result = await run(['post', '--file', envelopeFile(OPERATION_BODIES[kind])]);
      expect(result.code, kind).toBe(1);
      expect(result.out[0], kind).toEqual(busOperationBodyRefusal(kind));
    }
    // A bare operation kind — schema-invalid as a work body — is refused on
    // the same discriminator: appended raw it would poison the whole feed.
    const bare = await run(['post', '--file', envelopeFile({ kind: 'work.post' })]);
    expect(bare.code).toBe(1);
    expect(bare.out[0]).toEqual(busOperationBodyRefusal('work.post'));
    expect(listBusInboxAfter(0, 50, options())).toMatchObject({ status: 'ok', messages: [] });
  });

  it('still posts mail bodies through post --file', async () => {
    for (const body of [{ kind: 'note', text: 'hi' }, { kind: 'wake', target: 'fake-peer', reason: 'r' }, { text: 'opaque' }]) {
      const result = await run(['post', '--file', envelopeFile(body)]);
      expect(result.code, JSON.stringify(body)).toBe(0);
      expect(result.out[0]).toMatchObject({ status: 'posted' });
    }
  });

  it('fails post-batch at the first work-operation row before any append', async () => {
    const rows = [
      envelope('batch-a', { kind: 'note', text: 'first' }),
      envelope('batch-b', OPERATION_BODIES['work.status']),
      envelope('batch-c', { kind: 'note', text: 'last' }),
    ];
    const file = join(root, 'fake-batch.json');
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
    const result = await run(['post-batch', '--file', file]);
    expect(result.code).toBe(2);
    expect(result.out[0]).toMatchObject({ version: 1, status: 'invalid', complete: false,
      accepted: [], failure: { index: 1, status: 'invalid' } });
    // Whole-batch validation means the mail rows ahead of the operation body
    // never appended either.
    expect(listBusInboxAfter(0, 50, options())).toMatchObject({ status: 'ok', messages: [] });
    // A batch of pure mail still completes.
    const clean = await run(['post-batch', '--file', '-'], JSON.stringify(rows.filter((_, i) => i !== 1)));
    expect(clean.code).toBe(0);
    expect(clean.out[0]).toMatchObject({ status: 'complete', complete: true });
  });
});

describe('postBusBatch core guard', () => {
  it('marks a work-operation row invalid at its index for every operation kind', () => {
    const root = tempDir('v2guard-batch-');
    const options = { root, now: () => 100 };
    for (const kind of BUS_OPERATION_BODY_KINDS) {
      const receipt = postBusBatch(JSON.stringify([
        envelope('ok-1', { kind: 'note', text: 'mail' }),
        envelope(`op-${kind}`, OPERATION_BODIES[kind]),
      ]), options);
      expect(receipt, kind).toMatchObject({ status: 'invalid', complete: false,
        accepted: [], failure: { index: 1, status: 'invalid' } });
    }
    expect(listBusInboxAfter(0, 50, options)).toMatchObject({ status: 'ok', messages: [] });
  });
});

describe('why the guard exists', () => {
  it('a raw-appended operation body poisons the work feed until its TTL ends', () => {
    const root = tempDir('v2guard-feed-');
    const options = { root, now: () => 100 };
    // The store primitive stays unguarded by design — internal producers keep
    // writing bookkeeping — which is exactly why the caller-facing surfaces
    // must refuse operation bodies: this is what an appended {kind:'work.post'}
    // does to the projection.
    expect(appendBusInbox(envelope('poison', { kind: 'work.post' }), options).status).toBe('posted');
    expect(readBusWorkFeed({ root, now: () => 100 })).toMatchObject({ status: 'refused' });
  });
});
