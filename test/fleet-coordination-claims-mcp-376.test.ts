import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimFleetWork } from '../src/core/fleet/coordination.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';

let dir: string;
let path: string;
let client: Client;
let server: ReturnType<typeof createFleetServer>;
const name = 'fleet_coordination_claims';
async function read(args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ text: string }>)[0]!.text;
  return { text, value: JSON.parse(text) };
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'claims-mcp-376-'));
  path = join(dir, 'coordination.jsonl');
  vi.stubEnv('PHANTOM_FLEET_LEDGER_PATH', path);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  server = createFleetServer();
  await server.connect(st);
  client = new Client({ name: 'claims-example', version: '1.0.0' });
  await client.connect(ct);
});
afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('fleet coordination claims real MCP handler (376)', () => {
  it('advertises a read-only tool and freshly reads real claims without leases or writes', async () => {
    const tool = (await client.listTools()).tools.find(t => t.name === name);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys((tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).sort())
      .toEqual(['agent', 'before', 'claim', 'contains', 'id', 'repo', 'since']);
    expect((await read()).value).toMatchObject({ state: 'unknown', expiredClaims: null });
    const result = claimFleetWork({ repo: 'ashlrai/phantom', task: 'example work', agent: 'dot-example' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture claim failed');
    const before = readFileSync(path, 'utf8');
    const output = await read();
    expect(output.value).toMatchObject({ v: 1, source: 'coordination-ledger', state: 'known', expiredClaims: 0,
      claims: [{ id: result.value.claim.id, repo: 'ashlrai/phantom', task: 'example work', agent: 'dot-example' }],
      coverage: { parsedTotal: 1, matched: 1, omitted: 0 } });
    expect(output.value.claims).toHaveLength(1);
    expect(Number.isFinite(Date.parse(output.value.asOf))).toBe(true);
    for (const forbidden of [result.value.lease, 'leaseHash', 'lease', 'messages', 'proposals']) expect(output.text).not.toContain(forbidden);
    expect(readFileSync(path, 'utf8')).toBe(before);
    chmodSync(path, 0o644);
    expect((await read()).value).toMatchObject({ state: 'unknown', claims: [], expiredClaims: null });
    chmodSync(path, 0o600);
    expect((await read()).value.claims).toHaveLength(1);
  });

  it('applies the shared claims filters against the live ledger', async () => {
    const first = claimFleetWork({ repo: 'ashlrai/phantom', task: 'wire the claims read', agent: 'agent-a' });
    const second = claimFleetWork({ repo: 'ashlrai/other', task: 'tend the garden', agent: 'agent-b' });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('fixture claims failed');

    const all = await read();
    expect(all.value.claims).toHaveLength(2);
    expect(all.value.coverage).toMatchObject({ matched: 2, omitted: 0 });

    const byId = await read({ id: first.value.claim.id });
    expect(byId.value.claims.map((c: { id: string }) => c.id)).toEqual([first.value.claim.id]);
    expect(byId.value.coverage).toMatchObject({ parsedTotal: 2, matched: 1, omitted: 0 });

    const byClaim = await read({ claim: first.value.claim.id });
    expect(byClaim.value.claims.map((c: { id: string }) => c.id)).toEqual([first.value.claim.id]);

    const byBoth = await read({ id: first.value.claim.id, claim: first.value.claim.id });
    expect(byBoth.value.claims.map((c: { id: string }) => c.id)).toEqual([first.value.claim.id]);

    const repo = await read({ repo: 'ASHLRAI/Phantom' });
    expect(repo.value.claims.map((c: { id: string }) => c.id)).toEqual([first.value.claim.id]);

    const agent = await read({ agent: 'agent-b' });
    expect(agent.value.claims.map((c: { id: string }) => c.id)).toEqual([second.value.claim.id]);

    const contains = await read({ contains: 'GARDEN' });
    expect(contains.value.claims.map((c: { id: string }) => c.id)).toEqual([second.value.claim.id]);

    const containsAgent = await read({ contains: 'AGENT-B' });
    expect(containsAgent.value.claims.map((c: { id: string }) => c.id)).toEqual([second.value.claim.id]);

    const miss = await read({ id: first.value.claim.id, agent: 'agent-b' });
    expect(miss.value.state).toBe('known');
    expect(miss.value.claims).toEqual([]);
    expect(miss.value.coverage.matched).toBe(0);
  });

  it.each(['path', 'root', 'cwd', 'workingDirectory', 'limit'])('refuses caller %s', async key => {
    await expect(client.callTool({ name, arguments: { [key]: '/synthetic/private' } }))
      .rejects.toMatchObject({ code: -32602 });
  });

  it.each([
    { id: 'bad claim' },
    { id: 42 },
    { claim: 'bad claim' },
    { claim: 42 },
    { id: 'claim-1', claim: 'claim-2' },
    { repo: 'not-a-repo' },
    { agent: 'bad agent' },
    { since: 'not-a-time' },
    { before: 'whenever' },
    { contains: '' },
    { contains: 'x'.repeat(513) },
    { unknown: 'filter' },
  ])('rejects malformed filter %j before reading the ledger', async args => {
    await expect(client.callTool({ name, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
  });
});
