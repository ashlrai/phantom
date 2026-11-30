import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { handleShippedApi, VERSE_SHIPPED_PATH } from '../src/core/verse/whats-new-api.js';

it('reports an unknown hour when the default reader has no local clones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recut-verse-shipped-'));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const writeHead = vi.fn();
  const end = vi.fn<(text: string) => void>();
  const req = { url: `${VERSE_SHIPPED_PATH}?since=1h` } as IncomingMessage;
  const res = { writeHead, end } as unknown as ServerResponse;
  vi.stubEnv('ASHLR_CHECKOUT_ROOT', root);
  try {
    expect(await handleShippedApi(req, res, 'GET', { now: () => now })).toBe(true);
    expect(writeHead).toHaveBeenCalledExactlyOnceWith(200, expect.any(Object));
    expect(end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(end.mock.calls[0]![0])).toMatchObject({
      schema: 'fleet.shipped.v1',
      window: '1h',
      since: '2026-01-01T11:00:00.000Z',
      generatedAt: '2026-01-01T12:00:00.000Z',
      complete: false,
      total: null,
      items: [],
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
