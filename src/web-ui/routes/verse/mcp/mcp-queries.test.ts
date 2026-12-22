/**
 * mcp-queries.test.ts — the MCP panel's public contract: a missing or failing
 * read degrades the panel with a reason instead of throwing, an expired read
 * session (401) or an abort still throws, writes refuse before the network
 * without a held token, and apply carries the proposal digest back with an
 * explicit confirm, refreshing the snapshot only once the write landed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiGet = vi.fn();
const apiPost = vi.fn();
const getMutationToken = vi.fn<() => string | null>();
const touchMutationHold = vi.fn();
const invalidate = vi.fn();

vi.mock('../../../data/client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../data/client.js')>(),
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiPost: (...args: unknown[]) => apiPost(...args),
}));
vi.mock('../../../data/auth-store.js', () => ({
  getMutationToken: () => getMutationToken(),
  touchMutationHold: () => touchMutationHold(),
}));
vi.mock('../../../data/cache.js', () => ({ invalidate: (key: string) => invalidate(key) }));

import { ApiError } from '../../../data/client.js';
import {
  MCP_CLI_HEALTH_KEY, MCP_SNAPSHOT_KEY, McpLockedError,
  applyMcpServer, mcpCliHealthQuery, mcpSnapshotQuery, proposeMcpServer,
} from './mcp-queries.js';

const server = { name: 'docs', command: 'npx', args: ['docs-mcp'], env: { DOCS_HOME: '/tmp/docs' } };

beforeEach(() => {
  getMutationToken.mockReturnValue('held');
  apiPost.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('MCP panel reads', () => {
  it('keys the two reads apart and hits their routes', async () => {
    apiGet.mockResolvedValue({ seats: [] });
    expect(mcpSnapshotQuery.key).toBe(MCP_SNAPSHOT_KEY);
    expect(mcpCliHealthQuery.key).toBe(MCP_CLI_HEALTH_KEY);
    expect(MCP_SNAPSHOT_KEY).not.toBe(MCP_CLI_HEALTH_KEY);

    const { signal } = new AbortController();
    await expect(mcpSnapshotQuery.fetch(signal)).resolves.toEqual({ raw: { seats: [] }, available: true, reason: null });
    await mcpCliHealthQuery.fetch(signal);
    expect(apiGet.mock.calls).toEqual([['/api/verse/mcp', signal], ['/api/verse/mcp/cli-health', signal]]);
  });

  it('reads a 404 as a degraded panel that names the missing route', async () => {
    apiGet.mockRejectedValue(new ApiError('GET failed (HTTP 404)', 404, '/api/verse/mcp'));
    await expect(mcpSnapshotQuery.fetch()).resolves.toEqual({
      raw: null, available: false,
      reason: 'This server does not expose /api/verse/mcp, so this panel has no source.',
    });
  });

  it('reads other HTTP failures and network errors as degraded, with the cause', async () => {
    apiGet.mockRejectedValueOnce(new ApiError('GET failed (HTTP 503)', 503, '/api/verse/mcp/cli-health'));
    await expect(mcpCliHealthQuery.fetch()).resolves.toMatchObject({
      available: false, reason: '/api/verse/mcp/cli-health answered HTTP 503.',
    });
    apiGet.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(mcpCliHealthQuery.fetch()).resolves.toMatchObject({
      available: false, reason: '/api/verse/mcp/cli-health could not be reached.',
    });
  });

  it('still throws an expired read session and an abort instead of degrading', async () => {
    const unauthorized = new ApiError('GET failed (HTTP 401)', 401, '/api/verse/mcp');
    apiGet.mockRejectedValueOnce(unauthorized);
    await expect(mcpSnapshotQuery.fetch()).rejects.toBe(unauthorized);

    const aborted = new DOMException('The operation was aborted.', 'AbortError');
    apiGet.mockRejectedValueOnce(aborted);
    await expect(mcpSnapshotQuery.fetch()).rejects.toBe(aborted);
  });
});

describe('MCP panel writes', () => {
  it('refuses a proposal and an apply before the network when writes are locked', async () => {
    getMutationToken.mockReturnValue(null);
    await expect(proposeMcpServer('claude', server)).rejects.toBeInstanceOf(McpLockedError);
    await expect(applyMcpServer('claude', server, 'a'.repeat(64))).rejects.toThrow(
      'Unlock actions with the mutation token before changing MCP configuration.',
    );
    expect(apiPost).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('proposes with the held token and writes nothing else', async () => {
    apiPost.mockResolvedValue({ digest: 'd1', note: null });
    await expect(proposeMcpServer('claude', server)).resolves.toEqual({ digest: 'd1', note: null });
    expect(apiPost.mock.calls).toEqual([['/api/verse/mcp/proposal', { target: 'claude', server }, 'held']]);
    expect(touchMutationHold).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('applies with the proposal digest and an explicit confirm, then refreshes the snapshot', async () => {
    apiPost.mockResolvedValue({ applied: true });
    await expect(applyMcpServer('codex', server, 'd1')).resolves.toEqual({ applied: true });
    expect(apiPost.mock.calls).toEqual([
      ['/api/verse/mcp/apply', { target: 'codex', server, digest: 'd1', confirm: true }, 'held'],
    ]);
    expect(invalidate.mock.calls).toEqual([[MCP_SNAPSHOT_KEY]]);
  });

  it('leaves the snapshot cached when the server refuses the apply', async () => {
    const refused = new ApiError('POST failed (HTTP 409)', 409, '/api/verse/mcp/apply');
    apiPost.mockRejectedValue(refused);
    await expect(applyMcpServer('codex', server, 'stale')).rejects.toBe(refused);
    expect(invalidate).not.toHaveBeenCalled();
    expect(touchMutationHold).not.toHaveBeenCalled();
  });
});
