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
async function read() {
  const result = await client.callTool({ name, arguments: {} });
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
    expect(tool?.inputSchema).toMatchObject({ type: 'object', additionalProperties: false,
      properties: { claim: {}, repo: {}, agent: {}, since: {}, before: {}, contains: {} } });
    expect((await read()).value).toMatchObject({ state: 'unknown', expiredClaims: null });
    const result = claimFleetWork({ repo: 'ashlrai/phantom', task: 'example work', agent: 'dot-example' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('fixture claim failed');
    const before = readFileSync(path, 'utf8');
    const output = await read();
    expect(output.value).toMatchObject({ v: 1, source: 'coordination-ledger', state: 'known', expiredClaims: 0,
      claims: [{ id: result.value.claim.id, repo: 'ashlrai/phantom', task: 'example work', agent: 'dot-example' }],
      coverage: { matched: 1, omitted: 0 } });
    expect(output.value.claims).toHaveLength(1);
    expect(Number.isFinite(Date.parse(output.value.asOf))).toBe(true);
    for (const forbidden of [result.value.lease, 'leaseHash', 'lease', 'messages', 'proposals']) expect(output.text).not.toContain(forbidden);
    expect(readFileSync(path, 'utf8')).toBe(before);
    chmodSync(path, 0o644);
    expect((await read()).value).toMatchObject({ state: 'unknown', claims: [], expiredClaims: null });
    chmodSync(path, 0o600);
    expect((await read()).value.claims).toHaveLength(1);
  });

  it('applies the shared claims filters and refuses malformed ones', async () => {
    expect(claimFleetWork({ repo: 'ashlrai/phantom', task: 'alpha work', agent: 'agent-a' }).ok).toBe(true);
    const second = claimFleetWork({ repo: 'other/repo', task: 'beta work', agent: 'agent-b' });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('fixture claim failed');

    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as Array<{ text: string }>)[0]!.text;
      return JSON.parse(text);
    };
    const all = await call({});
    expect(all.claims).toHaveLength(2);
    expect(all.coverage).toMatchObject({ matched: 2, omitted: 0 });

    const byAgent = await call({ agent: 'agent-b' });
    expect(byAgent.claims.map((c: any) => c.id)).toEqual([second.value.claim.id]);
    expect(byAgent.coverage.matched).toBe(1);

    const byRepo = await call({ repo: 'ASHLRAI/Phantom' });
    expect(byRepo.claims).toHaveLength(1);
    expect(byRepo.claims[0].task).toBe('alpha work');

    const miss = await call({ contains: 'no such text' });
    expect(miss.claims).toEqual([]);
    expect(miss.coverage.matched).toBe(0);

    for (const args of [{ agent: 'bad agent' }, { repo: 'no-slash' }, { since: 'bogus' },
      { contains: '   ' }, { unknown: 'x' }, { agent: 42 }]) {
      await expect(client.callTool({ name, arguments: args }))
        .rejects.toMatchObject({ code: -32602 });
    }
  });

  it.each(['path', 'root', 'cwd', 'workingDirectory', 'limit'])('refuses caller %s', async key => {
    await expect(client.callTool({ name, arguments: { [key]: '/synthetic/private' } }))
      .rejects.toMatchObject({ code: -32602 });
  });
});
