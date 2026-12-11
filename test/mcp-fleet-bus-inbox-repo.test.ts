/**
 * fleet_bus_inbox `repo`: the MCP raw-store read takes the same
 * busBodyRepoMatch verdict and busWorkFeedRepoKey normalization
 * `phm comms bus read --repo` and every other bus read's repo filter
 * apply — a work.post body's own repo slug equal case-insensitively, or
 * any claim key the body declares repo-scoped to it (a repo:, path: or
 * pr: key; a queue: key names no repo), every other body kind and a body
 * naming no repo never matching. Hermetic: isolated ASHLR_HOME fixture
 * dirs, in-memory MCP transports, fake envelopes, no daemon or provider
 * calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';

let root: string;
const connections: Client[] = [];
const fleetRoot = () => join(root, 'fleet');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-bus-inbox-repo-'));
  vi.stubEnv('ASHLR_HOME', root);
});
afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function connect(readers: FleetReaders = {
  status: async () => ({ pending: 2 }),
  loop: async limit => ({ limit }),
}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer(readers);
  const client = new Client({ name: 'bus-inbox-repo-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callInbox(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: 'fleet_bus_inbox', arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, text: content[0]!.text, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

interface Row { cursor: number; envelope: { id: string; body: unknown } }
const rows = (parsed: Record<string, unknown>): Row[] => parsed['messages'] as Row[];

const post = (id: string, body: unknown, fields: Record<string, unknown> = {}) =>
  appendBusInbox({
    id, from: 'fake-sender', to: 'fake-worker', priority: 'P2', ttl: 10 ** 15, body, ...fields,
  }, { root: fleetRoot(), now: () => 0 });

describe('fleet_bus_inbox repo filter', () => {
  it('exposes repo in the tool schema beside the other read filters', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find(candidate => candidate.name === 'fleet_bus_inbox');
    expect(tool?.inputSchema.properties?.['repo']).toMatchObject({ type: 'string' });
    expect(tool?.description).toContain('repo');
  });

  it.each([
    [{ repo: 'not a repo' }], [{ repo: 'a/b/c' }], [{ repo: '' }], [{ repo: '/leading' }],
    [{ repo: 'trailing/' }], [{ repo: 5 }], [{ repo: null }],
  ])('rejects invalid repo arguments before invoking the reader: %j', async args => {
    const busInbox = vi.fn();
    const client = await connect({ status: async () => ({}), loop: async () => ({}), busInbox });
    await expect(client.callTool({ name: 'fleet_bus_inbox', arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(busInbox).not.toHaveBeenCalled();
  });

  it('keeps only envelopes whose body provably scopes to the repo', async () => {
    expect(post('r-post', { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'Acme/Widgets',
      claimKeys: ['repo:acme/widgets'] }).status).toBe('posted');
    expect(post('r-release', { kind: 'work.release', claimKey: 'pr:acme/widgets#7',
      token: 'tok', outcome: 'released' }).status).toBe('posted');
    expect(post('r-path', { kind: 'work.result', jobId: 'RQ-1', claimKey: 'path:acme/widgets:src/**',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'complete' }).status).toBe('posted');
    // A queue: claim key names no repo and never matches.
    expect(post('r-queue', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy',
      owner: 'alice', leaseMs: 60_000 }).status).toBe('posted');
    expect(post('r-other', { kind: 'work.post', jobId: 'RQ-2', title: 't', repo: 'acme/other',
      claimKeys: ['path:acme/other:src/**'] }).status).toBe('posted');
    // work.status, notes and repo-less posts carry no provable repo scope.
    expect(post('r-status', { kind: 'work.status', jobId: 'RQ-1', status: 'open' }).status).toBe('posted');
    expect(post('r-note', { kind: 'note', text: 'repo:acme/widgets is busy' }).status).toBe('posted');
    expect(post('r-plain', { kind: 'work.post', jobId: 'RQ-3', title: 'no repo' }).status).toBe('posted');
    const client = await connect();

    const widgets = await callInbox(client, { repo: 'acme/widgets' });
    expect(widgets.parsed['filters']).toEqual({ repo: 'acme/widgets' });
    expect(rows(widgets.parsed).map(row => row.envelope.id)).toEqual(['r-post', 'r-release', 'r-path']);
    // The arg normalizes to the lowercase key busBodyRepoMatch compares
    // under — a mixed-case slug scopes the same repo.
    const upper = await callInbox(client, { repo: 'ACME/WIDGETS' });
    expect(rows(upper.parsed).map(row => row.envelope.id)).toEqual(['r-post', 'r-release', 'r-path']);
    const other = await callInbox(client, { repo: 'acme/other' });
    expect(rows(other.parsed).map(row => row.envelope.id)).toEqual(['r-other']);
    // An honest empty page for a repo nothing provably scopes to.
    const missing = await callInbox(client, { repo: 'acme/missing' });
    expect(missing.parsed).toMatchObject({ sourceState: 'ok', returnedMessages: 0 });
  });

  it('composes with the other read filters and advances the cursor', async () => {
    expect(post('a', { kind: 'work.post', jobId: 'RQ-1', title: 't', repo: 'acme/widgets' }).status).toBe('posted');
    expect(post('b', { kind: 'work.post', jobId: 'RQ-2', title: 't', repo: 'acme/widgets' }).status).toBe('posted');
    expect(post('c', { kind: 'work.post', jobId: 'RQ-3', title: 't', repo: 'acme/other' }).status).toBe('posted');
    const client = await connect();
    const both = await callInbox(client, { repo: 'acme/widgets', job: 'RQ-1' });
    expect(rows(both.parsed).map(row => row.envelope.id)).toEqual(['a']);
    // Filtered rows still advance nextCursor: both matching rows inside the
    // limit page through, then the out-of-repo row is scanned past unseen.
    const narrowed = await callInbox(client, { repo: 'acme/widgets', limit: 2 });
    expect(narrowed.parsed).toMatchObject({ returnedMessages: 2, nextCursor: 2 });
    const rest = await callInbox(client, { after: narrowed.parsed['nextCursor'], repo: 'acme/widgets' });
    expect(rest.parsed).toMatchObject({ messages: [], nextCursor: 3 });
  });
});
