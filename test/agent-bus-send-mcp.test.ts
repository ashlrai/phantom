/**
 * ashlr_agent_bus_send: the unified agent-bus conversational send verbs
 * over the native MCP surface — the same `sendDirectMessage` /
 * `postLabelMessage` / `postChannelMessage` / `postChannelHeartbeat` /
 * `sendHandoff` / `sendWakeRequest` cores the `agents bus dm`, `post`,
 * `channel <name> post`, `channel <name> heartbeat`, `handoff` and `wake`
 * CLIs dispatch to, with the bus store, identity registry, channel
 * roster, send gate, scrub check and wake queue all resolving
 * server-side under the stubbed ASHLR_HOME exactly as `phm` resolves
 * them.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the per-op key allowlist, KILL refusal and the
 * shared secret scrub every native result passes — while
 * `handleAgentBusSendTool` is exercised directly for the send
 * lifecycle, because refused and failed sends carry an `error` field
 * that surfaces as an MCP call error by design; the adapter result
 * itself keeps the honest `agent-bus.send.v1` receipt either way.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities register through registerAgentIdentity and
 * channels through createAgentChannel, and posted mail is read back
 * through readAgentInbox/readBusEnvelopeById — the same projections the
 * CLI verbs write into. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusSendTool } from '../src/core/agents/bus-send-mcp.js';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readAgentChannelPresence, readAgentInbox, readBusEnvelopeById } from '../src/core/agents/bus-unified.js';

const NAME = 'ashlr_agent_bus_send';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-send-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;
const adapter = (args: Record<string, unknown>) =>
  handleAgentBusSendTool(args) as Promise<Record<string, unknown>>;
// fleetRoot is assigned in beforeEach — resolve it per call, never at module load.
const options = () => ({ root: fleetRoot });

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

function inbox(agent: string) {
  const read = readAgentInbox(agent, {}, options());
  if (read.status !== 'ok') throw new Error(`inbox ${read.status}`);
  return read.messages;
}

function envelope(id: string) {
  const read = readBusEnvelopeById(id, options());
  if (read.status !== 'ok') throw new Error(`envelope ${read.status}`);
  return read.message.envelope;
}

const DM = { op: 'dm', from: 'atlas', to: 'nova', text: 'ping' };

describe('ashlr_agent_bus_send registration', () => {
  it('is an append-class native tool with the six-op enum', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: { op: { enum: ['dm', 'post', 'channel-post', 'channel-heartbeat', 'handoff', 'wake'] } },
    });
  });
});

describe('ashlr_agent_bus_send argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 7 }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets and clocks on every op', async () => {
    for (const op of ['dm', 'post', 'channel-post', 'channel-heartbeat', 'handoff', 'wake']) {
      for (const key of ['root', 'runsDir', 'waitMs', 'now', 'cwd']) {
        const result = await callNativeTool(NAME, { op, [key]: '/tmp/evil' });
        expect(result.isError, `${op} ${key}`).toBe(true);
      }
    }
  });

  it('refuses argument keys the op does not take', async () => {
    register('atlas');
    register('nova');
    // channel/topic belong to channel-post only.
    expect((await callNativeTool(NAME, { ...DM, channel: 'release' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, topic: 'general' })).isError).toBe(true);
    // task/prompt belong to handoff only.
    expect((await callNativeTool(NAME, { ...DM, task: 'RQ-1', prompt: 'p' })).isError).toBe(true);
    // reason/job belong to wake only.
    expect((await callNativeTool(NAME, { ...DM, reason: 'look' })).isError).toBe(true);
    // text/kind/thread/refs/replyTo belong to the three message ops only.
    for (const key of ['text', 'kind', 'thread', 'refs', 'replyTo']) {
      const result = await callNativeTool(NAME, { op: 'handoff', from: 'atlas', to: 'nova', task: 'RQ-1', prompt: 'p', [key]: 'x' });
      expect(result.isError, `handoff ${key}`).toBe(true);
    }
    // wake refuses the wake flag outright — a wake request always records its hint.
    expect((await callNativeTool(NAME, { op: 'wake', from: 'atlas', to: 'nova', reason: 'r', wake: false })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'wake', from: 'atlas', to: 'nova', reason: 'r', wake: true })).isError).toBe(true);
    // channel-heartbeat takes only its own keys — to/priority/ttlMs/wake and
    // the message-body fields are all refused since presence rows are fixed
    // P3 observations that wake nobody.
    const beat = { op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 'online' };
    for (const key of ['to', 'priority', 'ttlMs', 'wake', 'text', 'kind', 'thread', 'refs', 'replyTo', 'task', 'prompt', 'reason', 'job']) {
      expect((await callNativeTool(NAME, { ...beat, [key]: 'x' })).isError, `heartbeat ${key}`).toBe(true);
    }
    // state belongs to channel-heartbeat only.
    expect((await callNativeTool(NAME, { ...DM, state: 'online' })).isError).toBe(true);
  });

  it('requires the fields each op cannot default', async () => {
    expect((await callNativeTool(NAME, { op: 'dm', from: 'atlas', text: 'hi' })).isError).toBe(true); // no to
    expect((await callNativeTool(NAME, { op: 'dm', from: 'atlas', to: 'nova' })).isError).toBe(true); // no text
    expect((await callNativeTool(NAME, { op: 'channel-post', from: 'atlas', text: 'hi' })).isError).toBe(true); // no channel
    expect((await callNativeTool(NAME, { op: 'handoff', from: 'atlas', to: 'nova', prompt: 'p' })).isError).toBe(true); // no task
    expect((await callNativeTool(NAME, { op: 'handoff', from: 'atlas', to: 'nova', task: 'RQ-1' })).isError).toBe(true); // no prompt
    expect((await callNativeTool(NAME, { op: 'wake', from: 'atlas', to: 'nova' })).isError).toBe(true); // no reason
    expect((await callNativeTool(NAME, { op: 'dm', to: 'nova', text: 'hi' })).isError).toBe(true); // no from, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'channel-heartbeat', from: 'atlas', state: 'online' })).isError).toBe(true); // no channel
    expect((await callNativeTool(NAME, { op: 'channel-heartbeat', from: 'atlas', channel: 'release' })).isError).toBe(true); // no state
  });

  it('enforces the enum and shape rules the CLI flag lists enforce', async () => {
    expect((await callNativeTool(NAME, { ...DM, priority: 'P9' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, kind: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, wake: 'yes' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, ttlMs: 1.5 })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, refs: 'x' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, refs: ['ok', 7] })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, refs: Array.from({ length: 33 }, (_, i) => `r${i}`) })).isError).toBe(true);
    expect((await callNativeTool(NAME, { ...DM, refs: ['x'.repeat(257)] })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 'bogus' })).isError).toBe(true);
    expect((await callNativeTool(NAME, { op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 7 })).isError).toBe(true);
  });

  it('is refused on every op while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      DM,
      { op: 'post', from: 'atlas', to: 'fleet.mesh', text: 'hi' },
      { op: 'channel-post', from: 'atlas', channel: 'release', text: 'hi' },
      { op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 'online' },
      { op: 'handoff', from: 'atlas', to: 'nova', task: 'RQ-1', prompt: 'p' },
      { op: 'wake', from: 'atlas', to: 'nova', reason: 'r' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_send op dm', () => {
  it('delivers a note the recipient inbox reads, with from defaulting to PHM_AGENT_ID', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    register('atlas');
    register('nova');
    const rest: Record<string, unknown> = { ...DM };
    delete rest['from'];
    const result = payload(await callNativeTool(NAME, rest));
    expect(result).toMatchObject({ schema: 'agent-bus.send.v1', op: 'dm', status: 'posted', to: 'agent:nova', wake: 'not-requested' });
    expect(result['id']).toMatch(/^ab-/);
    expect(result['error']).toBeUndefined();

    const mail = inbox('nova');
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ kind: 'dm', fromAgent: 'atlas' });
    expect(mail[0]!.envelope.body).toMatchObject({ kind: 'note', text: 'ping' });
  });

  it('carries kind, thread, refs, replyTo, priority, ttlMs, wake and id through to the envelope', async () => {
    register('atlas');
    register('nova');
    const args = {
      ...DM, text: 'context note', kind: 'context', thread: 'rq-7',
      refs: ['PR-1', 'commit:abc'], replyTo: 'ab-parent',
      id: 'send-dm-1', priority: 'P1', ttlMs: 60_000,
    };
    const result = payload(await callNativeTool(NAME, args));
    expect(result).toMatchObject({ status: 'posted', id: 'send-dm-1', wake: 'queued' });
    const posted = envelope('send-dm-1');
    expect(posted).toMatchObject({ priority: 'P1', to: 'agent:nova' });
    expect(posted.body).toMatchObject({
      kind: 'context', text: 'context note', thread: 'rq-7',
      refs: ['PR-1', 'commit:abc'], inReplyTo: 'ab-parent',
    });
    // A stable-id retry with identical contents deduplicates; a different
    // body under the same id is the honest conflict the CLI reports.
    const retry = await adapter(args);
    expect(retry).toMatchObject({ status: 'duplicate' });
    expect(retry['error']).toBeUndefined();
    expect(inbox('nova')).toHaveLength(1);
    expect(await adapter({ ...args, text: 'changed' })).toMatchObject({ status: 'conflict', error: 'conflict' });
  });

  it('reports unknown-sender and unknown-recipient honestly', async () => {
    register('atlas');
    register('nova');
    expect(await adapter({ ...DM, from: 'ghost' })).toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
    expect(await adapter({ ...DM, to: 'ghost' })).toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
    expect(inbox('nova')).toHaveLength(0);
  });
});

describe('ashlr_agent_bus_send op post', () => {
  it('posts a note to a plain routing label the envelope read resolves', async () => {
    register('atlas');
    const result = payload(await callNativeTool(NAME, {
      op: 'post', from: 'atlas', to: 'fleet.mesh', text: 'broadcast', id: 'send-post-1',
    }));
    expect(result).toMatchObject({ schema: 'agent-bus.send.v1', op: 'post', status: 'posted', to: 'fleet.mesh' });
    const posted = envelope('send-post-1');
    expect(posted.to).toBe('fleet.mesh');
    expect(posted.body).toMatchObject({ kind: 'note', text: 'broadcast' });
  });

  it('refuses reserved prefixes and the dead-letter sink like the CLI', async () => {
    register('atlas');
    for (const to of ['agent:nova', 'group:release:general', 'dm:x', 'handoff:x', 'bus.dead-letter', 'BUS.DEAD-LETTER']) {
      expect(await adapter({ op: 'post', from: 'atlas', to, text: 'hi' }), to)
        .toMatchObject({ status: 'invalid', error: 'invalid' });
    }
  });
});

describe('ashlr_agent_bus_send op channel-post', () => {
  it('posts into the channel room a member can read back', async () => {
    register('atlas');
    register('nova');
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas', members: ['nova'] }, options()).status).toBe('created');
    const result = payload(await callNativeTool(NAME, {
      op: 'channel-post', from: 'atlas', channel: 'release', text: 'ship it',
      topic: 'cut', id: 'send-ch-1',
    }));
    expect(result).toMatchObject({ status: 'posted', to: 'group:release:cut' });
    const posted = envelope('send-ch-1');
    expect(posted.to).toBe('group:release:cut');
    const room = readAgentInbox('nova', { channel: 'release' }, options());
    if (room.status !== 'ok') throw new Error(`inbox ${room.status}`);
    expect(room.messages.map(m => m.envelope.id)).toEqual(['send-ch-1']);
  });

  it('defaults the topic to general and enforces membership and existence honestly', async () => {
    register('atlas');
    register('nova');
    register('mallory');
    expect(createAgentChannel({ name: 'release', createdBy: 'atlas', members: ['nova'] }, options()).status).toBe('created');
    expect(await adapter({ op: 'channel-post', from: 'atlas', channel: 'release', text: 'hi', id: 'send-ch-2' }))
      .toMatchObject({ status: 'posted', to: 'group:release:general' });
    // A registered non-member is refused; an unknown channel is too.
    expect(await adapter({ op: 'channel-post', from: 'mallory', channel: 'release', text: 'hi' }))
      .toMatchObject({ status: 'not-member', error: 'not-member' });
    expect(await adapter({ op: 'channel-post', from: 'atlas', channel: 'ghost-room', text: 'hi' }))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
  });
});

describe('ashlr_agent_bus_send op channel-heartbeat', () => {
  function channelWith() {
    register('atlas');
    register('nova');
    register('mallory');
    expect(createAgentChannel({ name: 'release', createdBy: 'nova', members: ['atlas'] }, options()).status).toBe('created');
  }

  function presence(topic?: string) {
    const read = readAgentChannelPresence('release', topic === undefined ? {} : { topic }, options());
    if (read.status !== 'ok') throw new Error(`presence ${read.status}`);
    return read.topics;
  }

  it('publishes a P3 group.presence heartbeat the presence read folds as online', async () => {
    channelWith();
    const result = payload(await callNativeTool(NAME, {
      op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 'online', id: 'send-beat-1',
    }));
    expect(result).toMatchObject({
      schema: 'agent-bus.send.v1', op: 'channel-heartbeat', status: 'posted',
      to: 'group:release:general', wake: 'not-requested',
    });
    const posted = envelope('send-beat-1');
    expect(posted).toMatchObject({ priority: 'P3', to: 'group:release:general' });
    expect(posted.body).toMatchObject({ kind: 'group.presence', state: 'online' });
    const topics = presence();
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({ topic: 'general' });
    expect(topics[0]!.members.map(m => m.member)).toEqual(['agent:atlas']);
    expect(topics[0]!.members[0]).toMatchObject({ memberAgent: 'atlas' });
  });

  it('honors an explicit topic and an offline heartbeat removes the member', async () => {
    channelWith();
    expect(await adapter({ op: 'channel-heartbeat', from: 'atlas', channel: 'release', topic: 'cut', state: 'online', id: 'send-beat-2' }))
      .toMatchObject({ status: 'posted', to: 'group:release:cut' });
    expect(presence('cut')[0]!.members.map(m => m.member)).toEqual(['agent:atlas']);
    expect(presence('general')).toHaveLength(0); // the heartbeat landed on cut only
    expect(await adapter({ op: 'channel-heartbeat', from: 'atlas', channel: 'release', topic: 'cut', state: 'offline', id: 'send-beat-3' }))
      .toMatchObject({ status: 'posted' });
    expect(presence('cut')).toHaveLength(0);
  });

  it('deduplicates a stable-id retry and reports honest verdicts for bad parties', async () => {
    channelWith();
    const args = { op: 'channel-heartbeat', from: 'atlas', channel: 'release', state: 'online', id: 'send-beat-4' };
    expect(await adapter(args)).toMatchObject({ status: 'posted' });
    expect(await adapter(args)).toMatchObject({ status: 'duplicate' });
    // Same id, different body is the honest conflict the send path reports.
    expect(await adapter({ ...args, state: 'offline' })).toMatchObject({ status: 'conflict' });
    // A registered non-member, an unknown channel and an unknown sender are
    // the same honest verdicts channel-post reports.
    expect(await adapter({ op: 'channel-heartbeat', from: 'mallory', channel: 'release', state: 'online' }))
      .toMatchObject({ status: 'not-member', error: 'not-member' });
    expect(await adapter({ op: 'channel-heartbeat', from: 'atlas', channel: 'ghost-room', state: 'online' }))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
    expect(await adapter({ op: 'channel-heartbeat', from: 'ghost', channel: 'release', state: 'online' }))
      .toMatchObject({ status: 'unknown-sender', error: 'unknown-sender' });
  });
});

describe('ashlr_agent_bus_send op handoff', () => {
  it('delivers a worker-handoff the recipient inbox classifies as handoff', async () => {
    register('atlas');
    register('nova');
    const result = payload(await callNativeTool(NAME, {
      op: 'handoff', from: 'atlas', to: 'nova', task: 'RQ-SEND-1', prompt: 'take over the lane',
      id: 'send-ho-1',
    }));
    expect(result).toMatchObject({ status: 'posted', to: 'agent:nova', wake: 'queued' });
    const posted = envelope('send-ho-1');
    expect(posted.body).toMatchObject({ kind: 'worker-handoff', taskId: 'RQ-SEND-1', prompt: 'take over the lane' });
    const mail = inbox('nova');
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ kind: 'handoff' });
  });

  it('reports an invalid task id and unknown parties honestly', async () => {
    register('atlas');
    register('nova');
    expect(await adapter({ op: 'handoff', from: 'atlas', to: 'nova', task: 'bad task!', prompt: 'p' }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
    expect(await adapter({ op: 'handoff', from: 'atlas', to: 'ghost', task: 'RQ-1', prompt: 'p' }))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
  });
});

describe('ashlr_agent_bus_send op wake', () => {
  it('posts a wake body that always records its hint, with an optional job', async () => {
    register('atlas');
    register('nova');
    const result = payload(await callNativeTool(NAME, {
      op: 'wake', from: 'atlas', to: 'nova', reason: 'your review is needed', job: 'RQ-SEND-2',
      id: 'send-wake-1',
    }));
    expect(result).toMatchObject({ status: 'posted', to: 'agent:nova', wake: 'queued' });
    const posted = envelope('send-wake-1');
    expect(posted.body).toMatchObject({ kind: 'wake', target: 'agent:nova', reason: 'your review is needed', jobId: 'RQ-SEND-2' });
    expect(posted.channel_ref).toBe('work:RQ-SEND-2');
  });

  it('wakes by hint even at P3 and refuses an empty reason as a call error', async () => {
    register('atlas');
    register('nova');
    expect(await adapter({ op: 'wake', from: 'atlas', to: 'nova', reason: 'still here', priority: 'P3', id: 'send-wake-2' }))
      .toMatchObject({ status: 'posted', wake: 'queued' });
    // An empty reason is a malformed argument — a call error like every
    // other missing required field, never a posted send.
    await expect(adapter({ op: 'wake', from: 'atlas', to: 'nova', reason: '' })).rejects.toThrow('reason is required');
    expect(await adapter({ op: 'wake', from: 'atlas', to: 'ghost', reason: 'r' }))
      .toMatchObject({ status: 'unknown-recipient', error: 'unknown-recipient' });
  });
});
