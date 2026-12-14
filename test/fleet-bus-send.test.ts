/**
 * `ashlr fleet bus-send` — the fleet-CLI spelling of the unified agent
 * bus's six conversational send verbs. Every op delegates to the same
 * core send the `agents bus` spelling and `ashlr_agent_bus_send` dispatch
 * to, so the suite proves the fleet surface lands the same envelopes in
 * the same store the fleet reads serve: a posted dm reads back through
 * `readAgentInbox`, a channel post through the channel transcript, a
 * heartbeat through `readAgentChannelPresence`, and a stable `--id`
 * retry deduplicates to `duplicate`.
 *
 * The honest verdicts are the contract: `unknown-sender`/
 * `unknown-recipient` for unregistered identities, `not-member` for a
 * channel post or heartbeat from a non-member, `invalid` for a malformed
 * body/label/priority/ttl/id (exit 2, the fleet write-verb convention),
 * `refused` under the send gate — and every usage error exits 2 before
 * any store write. Hermetic: HOME/ASHLR_HOME/ASHLR_RUNS_DIR are the
 * suite's relocated temp home, `--root` retargets store+registry into a
 * per-test mkdtemp, and PHM_AGENT_ID is stubbed so `--from` resolution is
 * explicit. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  readAgentChannelPresence, readAgentInbox, type UnifiedBusOptions,
} from '../src/core/agents/bus-unified.js';
import { cmdFleetBusSend } from '../src/cli/fleet-bus-send.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

let root: string;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-bus-send-'));
  vi.stubEnv('PHM_AGENT_ID', '');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const options = (): UnifiedBusOptions => ({ root });
const register = (handle: string) => {
  expect(registerAgentIdentity({ handle }, options()).status).toBe('created');
};
const channel = (name: string, members: string[], createdBy = members[0]!) => {
  expect(createAgentChannel({ name, createdBy, members }, options()).status).toBe('created');
};
const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
const send = (args: string[]) => cmdFleetBusSend([...args, '--root', root]);
const inbox = (agent: string) => {
  const read = readAgentInbox(agent, {}, options());
  if (read.status !== 'ok') throw new Error(`inbox ${read.status}`);
  return read.messages;
};

describe('fleet bus-send registration and help', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-send')).toEqual({
      module: './fleet-bus-send.js', exportName: 'cmdFleetBusSend',
    });
  });

  it('answers --help with usage and writes nothing', async () => {
    expect(await cmdFleetBusSend(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-send');
    expect(await cmdFleetBusSend(['dm', '--help'])).toBe(0);
  });
});

describe('fleet bus-send dm and post', () => {
  it('posts a dm between two registered identities and reads it back', async () => {
    register('atlas'); register('nova');
    expect(await send(['dm', '--to', 'nova', '--text', 'ping', '--from', 'atlas',
      '--kind', 'context', '--thread', 't-1', '--ref', 'r-1', '--reply-to', 'orig-1',
      '--id', 'dm-1', '--priority', 'P1', '--json'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', id: 'dm-1', to: 'agent:nova' });
    expect(result['cursor']).toBeTypeOf('number');
    const mail = inbox('nova');
    expect(mail).toHaveLength(1);
    expect(mail[0]!.envelope.body).toMatchObject({
      kind: 'context', text: 'ping', thread: 't-1', refs: ['r-1'], inReplyTo: 'orig-1',
    });
  });

  it('deduplicates a stable --id retry to duplicate', async () => {
    register('atlas'); register('nova');
    const args = ['dm', '--to', 'nova', '--text', 'ping', '--from', 'atlas', '--id', 'dm-1'];
    expect(await send(args)).toBe(0);
    log.mockClear();
    expect(await send(args)).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'duplicate', id: 'dm-1' });
    expect(inbox('nova')).toHaveLength(1);
  });

  it('posts a note to a plain routing label and refuses the reserved sinks', async () => {
    register('atlas');
    expect(await send(['post', '--to', 'leaders', '--text', 'status note',
      '--from', 'atlas', '--id', 'p-1'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted', to: 'leaders' });
    log.mockClear();
    expect(await send(['post', '--to', 'agent:nova', '--text', 'x', '--from', 'atlas'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
    log.mockClear();
    expect(await send(['post', '--to', 'bus.dead-letter', '--text', 'x', '--from', 'atlas'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
  });

  it('reports unknown-sender and unknown-recipient honestly', async () => {
    register('atlas'); register('nova');
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--from', 'ghost'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-sender' });
    log.mockClear();
    expect(await send(['dm', '--to', 'ghost', '--text', 'hi', '--from', 'atlas'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-recipient' });
  });

  it('defaults --from to PHM_AGENT_ID and refuses when neither is set', async () => {
    register('atlas'); register('nova');
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    expect(await send(['dm', '--to', 'nova', '--text', 'hi'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted', to: 'agent:nova' });
    log.mockClear();
    vi.stubEnv('PHM_AGENT_ID', '');
    expect(await send(['dm', '--to', 'nova', '--text', 'hi'])).toBe(2);
  });
});

describe('fleet bus-send channel ops', () => {
  it('posts into a registered channel the sender belongs to', async () => {
    register('atlas'); register('nova');
    channel('ops', ['atlas', 'nova']);
    expect(await send(['channel-post', 'ops', '--text', 'hello room', '--from', 'atlas',
      '--topic', 'alerts', '--id', 'cp-1'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', to: 'group:ops:alerts' });
    const mail = inbox('nova');
    expect(mail.some(m => m.envelope.id === 'cp-1' &&
      (m.envelope.body as { kind?: string }).kind === 'note')).toBe(true);
  });

  it('refuses a channel post from a non-member and an unknown channel', async () => {
    register('atlas'); register('nova'); register('zed');
    channel('ops', ['atlas', 'nova']);
    channel('secret', ['atlas']);
    expect(await send(['channel-post', 'secret', '--text', 'hi', '--from', 'zed'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'not-member' });
    log.mockClear();
    expect(await send(['channel-post', 'nosuch', '--text', 'hi', '--from', 'atlas'])).toBe(1);
    expect(lastJson()).toMatchObject({ status: 'unknown-recipient' });
  });

  it('publishes a group.presence heartbeat a member observation read folds', async () => {
    register('atlas'); register('nova');
    channel('ops', ['atlas', 'nova']);
    expect(await send(['channel-heartbeat', 'ops', '--state', 'online', '--from', 'atlas',
      '--id', 'hb-1'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted', to: 'group:ops:general' });
    const presence = readAgentChannelPresence('ops', {}, options());
    if (presence.status !== 'ok') throw new Error(`presence ${presence.status}`);
    const general = presence.topics.find(t => t.topic === 'general');
    expect(general?.members.map(m => m.member)).toContain('agent:atlas');
  });
});

describe('fleet bus-send handoff and wake', () => {
  it('posts a worker-handoff body the fleet handoff-receive shape reads', async () => {
    register('atlas'); register('nova');
    expect(await send(['handoff', '--to', 'nova', '--task', 'RQ-TEST-1', '--prompt', 'do the thing',
      '--from', 'atlas', '--id', 'ho-1'])).toBe(0);
    expect(lastJson()).toMatchObject({ status: 'posted', to: 'agent:nova' });
    const mail = inbox('nova');
    expect(mail[0]!.envelope.body).toMatchObject({ kind: 'worker-handoff', taskId: 'RQ-TEST-1' });
  });

  it('posts a wake request that records its routing hint', async () => {
    register('atlas'); register('nova');
    expect(await send(['wake', '--to', 'nova', '--reason', 'check the board', '--job', 'RQ-1',
      '--from', 'atlas', '--id', 'wk-1'])).toBe(0);
    const result = lastJson();
    expect(result).toMatchObject({ status: 'posted', to: 'agent:nova' });
    expect(result['wake']).not.toBe('not-requested');
    const mail = inbox('nova');
    expect(mail[0]!.envelope.body).toMatchObject({ kind: 'wake', jobId: 'RQ-1' });
  });
});

describe('fleet bus-send usage errors', () => {
  it('refuses an unknown op, an op-less call and write-looking tokens', async () => {
    expect(await cmdFleetBusSend(['bogus', '--to', 'x'])).toBe(2);
    expect(await cmdFleetBusSend([])).toBe(2);
    expect(await cmdFleetBusSend(['dm', '--to', 'nova', '--text', 'hi', '--root', root, '--claim'])).toBe(2);
  });

  it('keeps the per-op flag scoping — a flag the op does not take is a usage error', async () => {
    register('atlas'); register('nova'); channel('ops', ['atlas', 'nova']);
    // heartbeat takes no send-envelope flags
    expect(await send(['channel-heartbeat', 'ops', '--state', 'online', '--priority', 'P0', '--from', 'atlas'])).toBe(2);
    expect(await send(['channel-heartbeat', 'ops', '--state', 'online', '--text', 'hi', '--from', 'atlas'])).toBe(2);
    // wake refuses --wake/--no-wake outright
    expect(await send(['wake', '--to', 'nova', '--reason', 'r', '--wake', '--from', 'atlas'])).toBe(2);
    expect(await send(['wake', '--to', 'nova', '--reason', 'r', '--no-wake', '--from', 'atlas'])).toBe(2);
    // handoff takes no --text/--kind/--ref
    expect(await send(['handoff', '--to', 'nova', '--task', 'RQ-1', '--prompt', 'p', '--text', 'x', '--from', 'atlas'])).toBe(2);
    // dm takes no positional and no --job/--state
    expect(await send(['dm', 'nova', '--to', 'nova', '--text', 'hi', '--from', 'atlas'])).toBe(2);
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--job', 'RQ-1', '--from', 'atlas'])).toBe(2);
    // channel ops need exactly one positional
    expect(await send(['channel-post', '--text', 'hi', '--from', 'atlas'])).toBe(2);
    expect(await send(['channel-post', 'ops', 'extra', '--text', 'hi', '--from', 'atlas'])).toBe(2);
  });

  it('validates required flags, enums and the --root grammar before dispatch', async () => {
    register('atlas'); register('nova'); channel('ops', ['atlas', 'nova']);
    expect(await send(['dm', '--to', 'nova', '--from', 'atlas'])).toBe(2);              // --text missing
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--kind', 'memo', '--from', 'atlas'])).toBe(2);
    expect(await send(['channel-heartbeat', 'ops', '--state', 'busy', '--from', 'atlas'])).toBe(2);
    expect(await send(['channel-heartbeat', 'ops', '--from', 'atlas'])).toBe(2);        // --state missing
    expect(await send(['handoff', '--to', 'nova', '--prompt', 'p', '--from', 'atlas'])).toBe(2); // --task missing
    expect(await send(['wake', '--to', 'nova', '--from', 'atlas'])).toBe(2);            // --reason missing
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--ttl', 'soon', '--from', 'atlas'])).toBe(2);
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--to', 'zed', '--from', 'atlas'])).toBe(2); // duplicate --to
    expect(await cmdFleetBusSend(['dm', '--to', 'nova', '--text', 'hi', '--from', 'atlas',
      '--root', 'relative/path'])).toBe(2);
    // a bad priority is the core's invalid verdict, not a usage error — same split agents bus keeps
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--priority', 'P9', '--from', 'atlas'])).toBe(2);
    expect(lastJson()).toMatchObject({ status: 'invalid' });
  });

  it('writes nothing on a usage error', async () => {
    register('atlas'); register('nova');
    expect(await send(['dm', '--to', 'nova', '--text', 'hi', '--from', 'atlas', '--bogus'])).toBe(2);
    expect(inbox('nova')).toHaveLength(0);
    expect(inbox('atlas')).toHaveLength(0);
  });
});
