/** `ashlr fleet reply-state` — the fleet spelling of the contracted
 * pre-reply read: the same readReplyState projection, replyStateLines human
 * lines, framed block and phantom.channels.reply-state.v1 JSON the `phm
 * channels reply-state` / `phm work state` spellings print, over the same
 * server-owned join(ashlrHome(), 'fleet') root. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { postBusReply } from '../src/core/fleet/bus-reply-post.js';
import { REPLY_STATE_SCHEMA } from '../src/core/comms/reply-state.js';
import { cmdFleetReplyState } from '../src/cli/fleet-reply-state.js';
import { cmdChannelsReplyState } from '../src/cli/channels-reply-state.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { CHANNEL_REPLY_STATE_FRAME_BEGIN, CHANNEL_REPLY_STATE_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

let directory: string, root: string, now: number;
const REF = 'T0FAKEWS/C0FAKECH/1700000000.000001';
const request = (id: string, ref?: string): BusEnvelope => ({
  id, from: 'fake-peer', to: 'fake-lane', priority: 'P2', ttl: 10_000_000,
  ...(ref ? { channel: 'slack' as const, channel_ref: ref,
    sender: { agent_id: 'fake-peer', vendor: 'fake-vendor', human: false, team: true }, external: false } : {}),
  body: { kind: 'work' },
});
const post = (id: string, ref?: string) => {
  expect(appendBusInbox(request(id, ref), { root, now: () => now }).status).toBe('posted');
  now += 1_000;
};
const claim = (id: string, leaseMs: number) =>
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-owner', leaseMs, root }).status).toBe('acquired');
const reply = (to: string, rid: string, body: Record<string, unknown>) =>
  expect(postBusReply(to, rid, body, { root, now: () => now }).outcome).toBe('posted');
function snapshot(path: string): unknown {
  return readdirSync(path).sort().map(name => {
    const file = join(path, name), stat = statSync(file);
    return [name, stat.mtimeMs, stat.isDirectory() ? snapshot(file) : readFileSync(file, 'utf8')];
  });
}
async function run(cmd: (args: string[]) => Promise<number>, args: string[]) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmd(args);
  const out = log.mock.calls.map(call => String(call[0])).join('\n');
  const errs = err.mock.calls.map(call => String(call[0])).join('\n');
  log.mockRestore(); err.mockRestore();
  return { code, out, errs };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'fleet-reply-state-'));
  root = join(directory, 'ashlr', 'fleet');
  vi.stubEnv('ASHLR_HOME', join(directory, 'ashlr'));
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }); });

describe('ashlr fleet reply-state', { timeout: 60_000 }, () => {
  it('registers the verb through the convention resolver and generated registry', async () => {
    expect(resolveFleetSubcommand('reply-state')).toMatchObject({ exportName: 'cmdFleetReplyState' });
    expect((await FLEET_SUBCOMMAND_LOADERS['reply-state']!()).cmdFleetReplyState).toBe(cmdFleetReplyState);
  });

  it('prints fleet usage on --help and refuses bad argv with exit 2', async () => {
    const help = await run(cmdFleetReplyState, ['--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: ashlr fleet reply-state <request-id>');
    for (const args of [[], ['--json'], ['fake-id', 'extra'], ['--frame'], ['fake-id', '--frame'], ['fake-id', '--frame', 'nope'], ['fake-id', '--frame=claude'], ['--bogus', 'fake-id']]) {
      const bad = await run(cmdFleetReplyState, args);
      expect(bad.code, JSON.stringify(args)).toBe(2);
      expect(bad.errs).toContain('Usage: ashlr fleet reply-state');
    }
  });

  it('answers --json usage refusals with the typed envelope naming the fleet spelling', async () => {
    // --json is read off raw argv, so it counts after the failing token; the
    // fix names the spelling the caller typed while command names the read.
    const bad = await run(cmdFleetReplyState, ['--bogus', '--json']);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out)).toMatchObject({ schemaVersion: 1, command: 'reply-state', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet reply-state --help' } });
    expect(bad.errs).toContain('Usage: ashlr fleet reply-state');
    // Without --json the refusal stays stderr-only.
    const plain = await run(cmdFleetReplyState, ['--bogus']);
    expect(plain.code).toBe(2);
    expect(plain.out).toBe('');
    expect(plain.errs).toContain('Usage: ashlr fleet reply-state');
  });

  it('answers RECEIVED with no owner yet for an unrecorded id and writes nothing', async () => {
    const before = snapshot(directory);
    const res = await run(cmdFleetReplyState, ['fake-unknown', '--json']);
    expect(res.code).toBe(0);
    const state = JSON.parse(res.out);
    expect(state.schema).toBe(REPLY_STATE_SCHEMA);
    expect(state).toMatchObject({ requestId: 'fake-unknown', id: 'fake-unknown', duplicateOf: null,
      state: 'RECEIVED', owner: null, claim: null });
    expect(state.records.inbox).toBe('missing');
    expect(res.out).toContain('no owner yet');
    expect(snapshot(directory)).toEqual(before);
  });

  it('reports RUNNING, VERIFIED and thread dedup exactly like the comms spelling', async () => {
    post('fake-first', REF);
    post('fake-second', REF);
    claim('fake-first', 600_000);
    const repeat = await run(cmdFleetReplyState, ['fake-second', '--json']);
    expect(repeat.code).toBe(0);
    expect(JSON.parse(repeat.out)).toMatchObject({ requestId: 'fake-second', id: 'fake-first',
      duplicateOf: 'fake-first', state: 'RUNNING', owner: 'fake-owner' });
    reply('fake-first', 'fake-reply', { verified: { pr: 7, head: 'fakehead' } });
    const verified = await run(cmdFleetReplyState, ['fake-first']);
    expect(verified.code).toBe(0);
    expect(verified.out).toContain('VERIFIED');
    expect(verified.out).toContain('PR 7 at fakehead');
    expect(verified.out).toContain('Verification details:');
    expect(verified.out).toContain('Evidence as of:');
  });

  it('prints byte-identical human lines, JSON and framed blocks to the comms spelling', async () => {
    post('fake-parity');
    claim('fake-parity', 600_000);
    for (const args of [['fake-parity'], ['fake-parity', '--json'], ['fake-parity', '--frame', 'claude'], ['fake-parity', '--frame', 'codex', '--json'], ['fake-missing']]) {
      const fleet = await run(cmdFleetReplyState, args);
      const comms = await run(cmdChannelsReplyState, args);
      expect(fleet.code).toBe(comms.code);
      expect(fleet.out).toBe(comms.out);
      expect(fleet.errs).toBe(comms.errs);
    }
    const framed = await run(cmdFleetReplyState, ['fake-parity', '--frame', 'devin']);
    expect(framed.out).toContain(CHANNEL_REPLY_STATE_FRAME_BEGIN);
    expect(framed.out).toContain(CHANNEL_REPLY_STATE_FRAME_END);
    const framedJson = await run(cmdFleetReplyState, ['fake-parity', '--frame', 'devin', '--json']);
    expect(JSON.parse(framedJson.out)).toMatchObject({ schema: REPLY_STATE_SCHEMA, framed: expect.any(String) });
  });
});
