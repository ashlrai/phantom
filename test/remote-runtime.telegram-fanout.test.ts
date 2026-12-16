import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NEEDS_YOU_SOURCES } from '../src/core/verse/workbench-types.js';

const mocks = vi.hoisted(() => ({
  push: vi.fn(async () => ({ attempted: 1, delivered: 1, retired: 0 })),
  telegram: vi.fn(async (_text: string, _opts?: unknown, _cfg?: unknown): Promise<{ ok: boolean }> => { throw new Error('Telegram unavailable'); }),
  assets: '',
}));
vi.mock('../src/core/config.js', async (original) => ({
  ...await original<typeof import('../src/core/config.js')>(),
  loadConfigReadOnly: () => ({ comms: { enabled: true, channel: 'telegram', telegram: { chatId: '12345', botToken: 'fake-token-123' } } }),
}));
vi.mock('../src/core/integrations/telegram.js', () => ({ sendTelegramMessage: mocks.telegram }));
// The fan-out contract does not depend on real asynchronous email-config I/O.
vi.mock('../src/core/fleet/operator-glance-read.js', async (original) => ({
  ...await original<typeof import('../src/core/fleet/operator-glance-read.js')>(),
  writeSignificantEmail: vi.fn(async () => undefined),
}));
vi.mock('../src/core/web/server.js', () => ({ assetsDir: () => mocks.assets }));
vi.mock('../src/core/web/remote-device-store.js', () => ({ createRemoteDeviceStore: () => ({}) }));
vi.mock('../src/core/web/remote-pairing.js', () => ({ createRemotePairing: () => ({}) }));
vi.mock('../src/core/web/remote-push-vapid.js', () => ({ loadOrCreateRemoteVapid: () => ({}) }));
vi.mock('../src/core/web/remote-push.js', () => ({ createRemotePush: () => ({ send: mocks.push, close: vi.fn() }) }));
vi.mock('../src/core/web/remote-gateway.js', () => ({ startRemoteReadGateway: async () => ({ close: async () => undefined }) }));
vi.mock('../src/core/web/remote-admin.js', () => ({ startRemoteAdminSocket: async () => ({ close: async () => undefined }) }));

import { startRemoteRuntime } from '../src/core/web/remote-runtime.js';

async function listenEphemeral(): Promise<number> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    return address.port;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('remote runtime Telegram fan-out', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  it('delivers a watcher intent to both sinks even when Telegram rejects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fleet-fanout-'));
    mocks.assets = root;
    mkdirSync(join(root, 'next'));
    writeFileSync(join(root, 'next', 'index.html'), 'phone');
    const [hubPort, gatewayPort] = await Promise.all([listenEphemeral(), listenEphemeral()]);
    const path = join(root, 'remote.json');
    writeFileSync(path, JSON.stringify({ gatewayPort, access: {
      publicOrigin: 'https://phone.example.com', teamDomain: 'https://team.cloudflareaccess.com',
      audience: 'a'.repeat(64), allowedSubjects: ['fake-user-123'],
    } }), { mode: 0o600 });
    let held = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.endsWith('/fleet/runs') ? {
      mergesLastHour: { items: [] }, lanes: [{ lane: 'codex-personal', held: false, heldReason: null }], claudeLane: held ? 'down' : 'up',
    } : { cursor: 'c1', needsYou: [], completions: [],
      sources: Object.fromEntries(NEEDS_YOU_SOURCES.map((source) => [source, 'ok'])) })));
    vi.useFakeTimers();
    let runtime: Awaited<ReturnType<typeof startRemoteRuntime>> | undefined;
    try {
      runtime = await startRemoteRuntime(path, { port: hubPort, readToken: 'fake-read', token: 'fake-token' }, { root, gatewayPort: 0 });
      await vi.advanceTimersByTimeAsync(0);
      held = true;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.push).toHaveBeenCalledExactlyOnceWith('fleet-lane-held', { detail: 'claude: down' });
      expect(mocks.telegram).toHaveBeenCalledOnce();
      expect(mocks.telegram.mock.calls[0]?.[0]).toBe('Claude lane is down. It needs you.');
    } finally {
      await runtime?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
