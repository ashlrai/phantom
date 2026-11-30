import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as coordination from '../src/core/fleet/coordination.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

let dir: string;
let path: string;
let client: Client;
let server: ReturnType<typeof createFleetServer>;
const name = 'fleet_coordination_board';
const T0 = 1_760_000_000_000;
const board: coordination.FleetBoard = {
  schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0,
  claims: [
    { id: 'c-alpha', repo: 'example/project', task: 'deploy the board fix', agent: 'alice',
      claimedAt: T0, expiresAt: T0 + 86_400_000 },
    { id: 'c-beta', repo: 'example/other', task: 'unrelated chore', agent: 'carol',
      claimedAt: T0 + 2_000, expiresAt: T0 + 86_400_000 },
  ],
  messages: [
    { id: 'm-deploy', from: 'alice', to: 'bob', at: T0 + 1_000, expiresAt: T0 + 86_400_000,
      body: 'deploy finished green' },
    { id: 'm-lunch', from: 'carol', to: 'bob', at: T0 + 3_000, expiresAt: T0 + 86_400_000,
      body: 'lunch?' },
    { id: 'm-all', from: 'alice', to: 'all', at: T0 + 6_000, expiresAt: T0 + 86_400_000,
      body: 'all hands: deploy freeze at noon' },
    { id: 'm-dave', from: 'dave', to: 'carol', at: T0 + 5_000, expiresAt: T0 + 86_400_000,
      body: 'not for bob' },
  ],
  proposals: [
    { id: 'p-1', repo: 'example/project', task: 'review the board filters', to: 'bob',
      at: T0 + 4_000, expiresAt: T0 + 86_400_000, executionAuthorized: false },
    { id: 'p-2', repo: 'example/other', task: 'unrelated proposal', to: 'carol',
      at: T0 + 5_500, expiresAt: T0 + 86_400_000, executionAuthorized: false },
  ],
};

async function read(args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  return { result, text, value: JSON.parse(text) };
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'board-mcp-'));
  path = join(dir, 'coordination.jsonl');
  vi.stubEnv('PHANTOM_FLEET_LEDGER_PATH', path);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  server = createFleetServer();
  await server.connect(st);
  client = new Client({ name: 'board-example', version: '1.0.0' });
  await client.connect(ct);
});
afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('fleet coordination board real MCP handler', () => {
  it('advertises a read-only tool and serves the whole board without leases or writes', async () => {
    const tool = (await client.listTools()).tools.find(t => t.name === name);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(tool?.inputSchema).not.toHaveProperty('required');
    expect(Object.keys((tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).sort())
      .toEqual(['agent', 'before', 'contains', 'excludeFrom', 'from', 'id', 'repo', 'since', 'to']);
    expect((await read()).value).toMatchObject({ v: 1, source: 'coordination-ledger',
      schema: 'fleet.coordination.v1', state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null });
    const claim = coordination.claimFleetWork({ repo: 'ashlrai/phantom', task: 'board work', agent: 'dot-board' });
    expect(claim.ok).toBe(true);
    if (!claim.ok) throw new Error('fixture claim failed');
    expect(coordination.postFleetMessage({ from: 'dot-board', to: 'all', body: 'board hello' }).ok).toBe(true);
    expect(coordination.proposeFleetAssignment({ repo: 'ashlrai/phantom', task: 'board assign', to: 'dot-board' }).ok).toBe(true);
    const before = readFileSync(path, 'utf8');
    const output = await read();
    expect(output.value).toMatchObject({ v: 1, source: 'coordination-ledger', state: 'known', expiredClaims: 0 });
    expect(Number.isFinite(Date.parse(output.value.asOf))).toBe(true);
    expect(output.value.claims).toHaveLength(1);
    expect(output.value.claims[0]).toMatchObject({ repo: 'ashlrai/phantom', task: 'board work', agent: 'dot-board' });
    expect(output.value.messages).toHaveLength(1);
    expect(output.value.messages[0]).toMatchObject({ from: 'dot-board', to: 'all', body: 'board hello' });
    expect(output.value.proposals).toHaveLength(1);
    expect(output.value.proposals[0]).toMatchObject({ repo: 'ashlrai/phantom', task: 'board assign',
      to: 'dot-board', executionAuthorized: false });
    for (const forbidden of [claim.value.lease, 'leaseHash', 'lease']) expect(output.text).not.toContain(forbidden);
    expect(readFileSync(path, 'utf8')).toBe(before);
    chmodSync(path, 0o644);
    expect((await read()).value).toMatchObject({ state: 'unknown', claims: [], messages: [], proposals: [], expiredClaims: null });
    chmodSync(path, 0o600);
    expect((await read()).value).toMatchObject({ state: 'known' });
    expect((await read()).value.claims).toHaveLength(1);
  });

  it.each(['path', 'root', 'cwd', 'workingDirectory', 'limit', 'exclude-from', 'agent2'])(
    'refuses caller %s', async key => {
      await expect(client.callTool({ name, arguments: { [key]: '/synthetic/private' } }))
        .rejects.toMatchObject({ code: -32602 });
    });

  it('narrows the whole board by the shared CLI filter set', async () => {
    vi.spyOn(coordination, 'readFleetBoard').mockReturnValue(structuredClone(board));

    const all = await read();
    expect(all.value.claims).toHaveLength(2);
    expect(all.value.messages).toHaveLength(4);
    expect(all.value.proposals).toHaveLength(2);
    expect(coordination.readFleetBoard).toHaveBeenCalledWith(expect.objectContaining({ reap: false }));

    // agent keeps only claims that label owns; messages and proposals
    // record no claim owner and drop out.
    const agentClaims = await read({ agent: 'alice' });
    expect(agentClaims.value.claims.map((c: { id: string }) => c.id)).toEqual(['c-alpha']);
    expect(agentClaims.value.messages).toEqual([]);
    expect(agentClaims.value.proposals).toEqual([]);

    // repo keeps claims and proposals on that repo case-insensitively;
    // messages record no repo and drop out.
    const repo = await read({ repo: 'EXAMPLE/Project' });
    expect(repo.value.claims.map((c: { id: string }) => c.id)).toEqual(['c-alpha']);
    expect(repo.value.proposals.map((p: { id: string }) => p.id)).toEqual(['p-1']);
    expect(repo.value.messages).toEqual([]);

    // from keeps only messages the sender wrote; claims and proposals
    // record no sender and drop out.
    const fromAlice = await read({ from: 'alice' });
    expect(fromAlice.value.messages.map((m: { id: string }) => m.id).sort()).toEqual(['m-all', 'm-deploy']);
    expect(fromAlice.value.claims).toEqual([]);
    expect(fromAlice.value.proposals).toEqual([]);

    // excludeFrom drops only that sender's messages; claims and proposals
    // have no sender to exclude and stay listed.
    const notAlice = await read({ excludeFrom: 'alice' });
    expect(notAlice.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-lunch', 'm-dave']);
    expect(notAlice.value.claims).toHaveLength(2);
    expect(notAlice.value.proposals).toHaveLength(2);

    // to keeps messages and proposals addressed to the label; claims
    // record no recipient and drop out. m-all is addressed to `all`, not bob.
    const toBob = await read({ to: 'bob' });
    expect(toBob.value.messages.map((m: { id: string }) => m.id).sort()).toEqual(['m-deploy', 'm-lunch']);
    expect(toBob.value.proposals.map((p: { id: string }) => p.id)).toEqual(['p-1']);
    expect(toBob.value.claims).toEqual([]);

    // id keeps the one row whose own id strictly equals it, in whichever
    // collection carries it.
    const byClaim = await read({ id: 'c-beta' });
    expect(byClaim.value.claims.map((c: { id: string }) => c.id)).toEqual(['c-beta']);
    expect(byClaim.value.messages).toEqual([]);
    expect(byClaim.value.proposals).toEqual([]);

    const byMessage = await read({ id: 'm-lunch' });
    expect(byMessage.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-lunch']);
    expect(byMessage.value.claims).toEqual([]);
    expect(byMessage.value.proposals).toEqual([]);
  });

  it('reads one [since, before) window on each row\'s recorded stamp', async () => {
    vi.spyOn(coordination, 'readFleetBoard').mockReturnValue(structuredClone(board));

    // c-alpha claimedAt T0, c-beta T0+2s; m-deploy T0+1s, m-lunch T0+3s,
    // m-all T0+6s, m-dave T0+5s; p-1 T0+4s, p-2 T0+5.5s.
    const since = await read({ since: String(T0 + 2_000) });
    expect(since.value.claims.map((c: { agent: string }) => c.agent)).toEqual(['carol']);
    expect(since.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-lunch', 'm-all', 'm-dave']);
    expect(since.value.proposals).toHaveLength(2);

    const before = await read({ before: String(T0 + 2_000) });
    expect(before.value.claims.map((c: { agent: string }) => c.agent)).toEqual(['alice']);
    expect(before.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-deploy']);
    expect(before.value.proposals).toEqual([]);

    const window = await read({ since: String(T0 + 500), before: String(T0 + 3_500) });
    expect(window.value.claims.map((c: { agent: string }) => c.agent)).toEqual(['carol']);
    expect(window.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-deploy', 'm-lunch']);
    expect(window.value.proposals).toEqual([]);

    const composed = await read({ agent: 'alice', since: String(T0) });
    expect(composed.value.claims).toHaveLength(1);
    expect(composed.value.messages).toEqual([]);
    expect(composed.value.proposals).toEqual([]);
  });

  it('keeps rows whose displayed fields carry the needle, case-insensitively', async () => {
    vi.spyOn(coordination, 'readFleetBoard').mockReturnValue(structuredClone(board));

    const deploy = await read({ contains: 'DEPLOY' });
    expect(deploy.value.claims.map((c: { id: string }) => c.id)).toEqual(['c-alpha']);
    expect(deploy.value.messages.map((m: { id: string }) => m.id).sort()).toEqual(['m-all', 'm-deploy']);
    expect(deploy.value.proposals).toEqual([]);

    const unrelated = await read({ contains: 'UNRELATED' });
    expect(unrelated.value.claims.map((c: { task: string }) => c.task)).toEqual(['unrelated chore']);
    expect(unrelated.value.messages).toEqual([]);
    expect(unrelated.value.proposals.map((p: { task: string }) => p.task)).toEqual(['unrelated proposal']);

    const sender = await read({ contains: 'carol' });
    expect(sender.value.claims).toHaveLength(1);
    expect(sender.value.messages.map((m: { id: string }) => m.id)).toEqual(['m-lunch', 'm-dave']);
    expect(sender.value.proposals).toHaveLength(1);
  });

  it('keeps an unreadable ledger unknown under filters without exposing thrown text', async () => {
    vi.spyOn(coordination, 'readFleetBoard').mockImplementation(() => { throw new Error('private-reader-detail'); });
    const { result, text, value } = await read({ agent: 'alice' });
    expect(result.isError).not.toBe(true);
    expect(value).toMatchObject({ schema: 'fleet.coordination.v1', state: 'unknown', claims: [], messages: [],
      proposals: [], expiredClaims: null });
    expect(text).not.toContain('private-reader-detail');
  });

  it.each([
    { id: 'bad id!' },
    { from: '' },
    { excludeFrom: 'bad label' },
    { to: 42 },
    { agent: 'bad agent!' },
    { repo: 'not-a-repo' },
    { since: 'not-a-time' },
    { before: 'whenever' },
    { contains: '   ' },
    { contains: 'x'.repeat(513) },
    { contains: 7 },
    { limit: 10 },
    { unknown: 'filter' },
  ])('rejects malformed arguments %j before reading the ledger', async args => {
    const spy = vi.spyOn(coordination, 'readFleetBoard');
    await expect(client.callTool({ name, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(spy).not.toHaveBeenCalled();
  });
});
