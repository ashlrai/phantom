/**
 * ashlr_agent_bus_reply: the unified agent-bus reply write over the
 * native MCP surface — the same `postBusReply` core the `phm fleet
 * bus-reply`, `phm fleet bus-reply-stdin` and `phm fleet work-result`
 * CLIs dispatch to, with the bus store, reply dedupe on `replyId`,
 * request lookup, TTL check and `inReplyTo` citation all resolving
 * server-side under the stubbed ASHLR_HOME exactly as `phm` resolves
 * them, and the `workResultBody` evidence validator `fleet work-result`
 * shares.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the argument allowlist, KILL refusal and the shared
 * secret scrub every native result passes — while
 * `handleAgentBusReplyTool` is exercised directly for the write
 * lifecycle, because refused replies carry an `error` field that surfaces
 * as an MCP call error by design; the adapter result itself keeps the
 * honest `agent-bus.reply.v1` receipt either way.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed per test into a mkdtemp root;
 * requests are seeded through `appendBusInbox` and replies are read back
 * through `listBusInboxAfter` — the same projections the CLI verbs write
 * into. `now` is injected only for the TTL-expiry case; every other test
 * runs on the real clock like the CLI. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusReplyTool } from '../src/core/agents/bus-reply-mcp.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxOptions } from '../src/core/fleet/bus-inbox.js';

const NAME = 'ashlr_agent_bus_reply';

let home: string;
let fleetRoot: string;
let now: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-reply-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  fleetRoot = join(home, '.ashlr', 'fleet');
  now = 1_000_000;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;
// fleetRoot is assigned in beforeEach — resolve it per call, never at module load.
const options = (): BusInboxOptions => ({ root: fleetRoot });
const timed = (): BusInboxOptions => ({ root: fleetRoot, now: () => now });
const adapter = (args: Record<string, unknown>, opts: BusInboxOptions = options()) =>
  handleAgentBusReplyTool(args, opts) as Promise<Record<string, unknown>>;

const request = (id = 'req-1') => ({
  id, from: 'requester', to: 'worker', priority: 'P1' as const, ttl: 60_000,
  body: { task: 'fixture' },
});
function seedRequest(id = 'req-1', opts: BusInboxOptions = options()) {
  const posted = appendBusInbox(request(id), opts);
  if (posted.status !== 'posted') throw new Error(`seed ${posted.status}`);
}
function stored(id: string) {
  const page = listBusInboxAfter(0, 100, options());
  if (page.status !== 'ok') throw new Error(`read ${page.status}`);
  return page.messages.find(row => row.envelope.id === id)?.envelope;
}

describe('ashlr_agent_bus_reply registration', () => {
  it('is an append-class native tool with the reply argument set', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['requestId', 'replyId'], additionalProperties: false,
      properties: {
        requestId: { type: 'string' }, replyId: { type: 'string' },
        body: { type: 'object' }, pr: { type: 'integer' },
        head: { type: 'string' }, tests: { type: 'string' },
        artifact: { type: 'string' }, blocked: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_reply argument gates', () => {
  it('refuses a missing requestId or replyId before any store read', async () => {
    for (const args of [{}, { requestId: 'req-1' }, { replyId: 'rep-1' }, { requestId: '', replyId: 'rep-1' }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, paths, cwds and clocks', async () => {
    for (const key of ['root', 'path', 'cwd', 'now', 'runsDir']) {
      const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'x' }, [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses a call with no reply body', async () => {
    expect((await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1' })).isError).toBe(true);
  });

  it('refuses mixing the raw body with the evidence fields', async () => {
    for (const extra of [{ tests: 't' }, { pr: 1, head: 'abc' }, { blocked: 'dep' }]) {
      const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'x' }, ...extra });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
  });

  it('refuses a non-object body', async () => {
    for (const body of ['text', 42, true, null, [1, 2]]) {
      const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body });
      expect(result.isError, JSON.stringify(body)).toBe(true);
    }
  });

  it('refuses evidence fields that do not form exactly one result', async () => {
    // Two forms at once, a form missing its required half, and the
    // 'unknown' dependency workResultBody refuses — all before posting.
    for (const fields of [
      { pr: 1, head: 'abc', tests: 't' },
      { head: 'abc' },
      { pr: 1 },
      { blocked: 'unknown' },
      { blocked: '   ' },
    ]) {
      const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', ...fields });
      expect(result.isError, JSON.stringify(fields)).toBe(true);
    }
  });

  it('is refused on every call while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    seedRequest();
    const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'x' } });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('kill switch');
    expect(stored('rep-1')).toBeUndefined();
  });
});

describe('ashlr_agent_bus_reply body form', () => {
  it('posts a kindless reply body addressed from the request recipient to its sender', async () => {
    seedRequest();
    const result = payload(await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'done' } }));
    expect(result).toMatchObject({
      schema: 'agent-bus.reply.v1', requestId: 'req-1', replyId: 'rep-1',
      outcome: 'posted', correlation: 'untrusted-routing-only',
    });
    expect(result['error']).toBeUndefined();
    expect(stored('rep-1')).toMatchObject({
      id: 'rep-1', from: 'worker', to: 'requester', priority: 'P1',
      body: { text: 'done', inReplyTo: 'req-1' },
    });
  });

  it('posts the verified {pr,head} evidence form the work board reads', async () => {
    seedRequest();
    const result = await adapter({ requestId: 'req-1', replyId: 'rep-pr', pr: 42, head: 'abc123' });
    expect(result).toMatchObject({ outcome: 'posted' });
    expect(result['error']).toBeUndefined();
    expect(stored('rep-pr')!.body).toEqual({ verified: { pr: 42, head: 'abc123' }, inReplyTo: 'req-1' });
  });

  it.each([
    [{ tests: 'npm test green' }, { verified: { tests: 'npm test green' } }],
    [{ artifact: 'dist/bundle.js' }, { verified: { artifact: 'dist/bundle.js' } }],
    [{ blocked: 'waiting on creds' }, { blocked: { dependency: 'waiting on creds' } }],
  ])('posts the %o evidence form', async (fields, expected) => {
    seedRequest();
    const replyId = `rep-${Math.random().toString(36).slice(2)}`;
    const result = await adapter({ requestId: 'req-1', replyId, ...fields });
    expect(result).toMatchObject({ outcome: 'posted' });
    expect(stored(replyId)!.body).toEqual({ ...expected, inReplyTo: 'req-1' });
  });
});

describe('ashlr_agent_bus_reply lifecycle', () => {
  it('deduplicates a retry on the same replyId and refuses a conflicting one', async () => {
    seedRequest();
    expect(await adapter({ requestId: 'req-1', replyId: 'rep-1', body: { text: 'a' } }))
      .toMatchObject({ outcome: 'posted' });
    // Same id, same body — the append dedupes instead of double-posting.
    expect(await adapter({ requestId: 'req-1', replyId: 'rep-1', body: { text: 'a' } }))
      .toMatchObject({ outcome: 'duplicate' });
    // Same id, different body — an honest transport conflict, never a silent overwrite.
    expect(await adapter({ requestId: 'req-1', replyId: 'rep-1', body: { text: 'b' } }))
      .toMatchObject({ outcome: 'transport-refused', transport: 'conflict', error: 'transport-refused' });
    expect(stored('rep-1')!.body).toMatchObject({ text: 'a' });
  });

  it('refuses a missing or expired request without writing', async () => {
    // No request seeded — a proven miss, not an invented post.
    expect(await adapter({ requestId: 'req-1', replyId: 'rep-1', body: { text: 'x' } }))
      .toMatchObject({ outcome: 'request-not-found', error: 'request-not-found' });
    expect(stored('rep-1')).toBeUndefined();
    // Seed under the injected clock, then let the request TTL lapse.
    seedRequest('req-old', timed());
    now += 61_000;
    expect(await adapter({ requestId: 'req-old', replyId: 'rep-old', body: { text: 'x' } }, timed()))
      .toMatchObject({ outcome: 'request-not-found', error: 'request-not-found' });
    expect(stored('rep-old')).toBeUndefined();
  });

  it('refuses a body carrying its own inReplyTo as invalid-input', async () => {
    seedRequest();
    const result = await adapter({ requestId: 'req-1', replyId: 'rep-1', body: { inReplyTo: 'forged', text: 'x' } });
    expect(result).toMatchObject({ outcome: 'invalid-input', error: 'invalid-input' });
    expect(stored('rep-1')).toBeUndefined();
  });
});
