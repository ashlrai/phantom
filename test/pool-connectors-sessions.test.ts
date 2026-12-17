import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdPools } from '../src/cli/pools.js';
import { discoverLocalPools } from '../src/core/pools/discovery.js';
import { addPool, removePool, readPoolManifest } from '../src/core/pools/manifests.js';
import { readPoolNodes, updatePoolNodes, type PoolNode } from '../src/core/pools/nodes.js';
import { placeSessionRead } from '../src/core/pools/session-placement.js';
import { discoverPools, servePoolSessions, syncPoolNode, testPool } from '../src/core/pools/session-service.js';
import { BUILTIN_SESSIONS, sessionReader } from '../src/core/pools/session-readers.js';
import type { PoolReading, ReaderContext } from '../src/core/pools/types.js';
import { openUsageBrowserSession, sessionDriver, type BrowserSession } from '../src/core/usage/live/browser.js';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const iso = new Date(NOW).toISOString();
const login = { site: 'app.devin.ai', verifiedAt: iso };
const fixtureOnly = 'fixture-metadata-must-not-leak';
const roots: string[] = [];

function root(): string {
  const home = mkdtempSync(join(tmpdir(), 'pool-session-test-'));
  roots.push(home);
  return home;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(nodeId: string, load1: number, overrides: Partial<PoolNode> = {}): PoolNode {
  return { node: nodeId, kind: 'box', reach: 'ssh', load: { load1, loadMax: 4 },
    logins: [login], clis: [], secrets: [], ...overrides };
}

const devinReading: PoolReading = { poolId: 'devin', windowId: 'usage', used: 12, limit: 100, node: 'actual-host',
  unit: 'acu', reader: 'session', resetAt: null, observedAt: iso, confidence: 'verified' };

function fakeBrowser(text: string, redirect?: string) {
  const visibleText = vi.fn(async () => text);
  const closePage = vi.fn(async () => undefined);
  let current = '';
  const goto = vi.fn(async (url: string) => { current = url; });
  const browser: BrowserSession = {
    async newPage() { return { goto, url: () => redirect ?? current, visibleText, close: closePage }; },
    close: vi.fn(async () => undefined),
  };
  return { goto, visibleText, closePage, browser };
}

function readerContext(driver: ReaderContext['session']): ReaderContext {
  return { session: driver, node: 'fixture', now: () => NOW,
    fetch: vi.fn(async () => { throw new Error('fixture network disabled'); }),
    secrets: { has: async () => false, inject: async () => null } };
}

describe('pool-nodes.v1', () => {
  it('merges independent rows and replaces only the refreshed node’s verified logins', () => {
    const home = root();
    updatePoolNodes(home, [node('this', 3, { reach: 'local' }), node('other', 1)]);
    updatePoolNodes(home, [node('this', 2, { reach: 'local', logins: [] })]);
    updatePoolNodes(home, [node('this', 0)]);
    expect(readPoolNodes(home)).toEqual({ schema: 'pool-nodes.v1',
      nodes: [node('other', 1), node('this', 2, { reach: 'local', logins: [] })] });
  });

  it('ranks verified holders by load, skips stale and overloaded nodes, and fails over', async () => {
    const run = vi.fn(async (candidate: PoolNode) => {
      if (candidate.node === 'first') throw new Error(fixtureOnly);
      return [{ ...devinReading, node: candidate.node }];
    });
    const result = await placeSessionRead({ site: login.site, now: NOW, run, nodes: [
      node('other-site', 0, { logins: [{ ...login, site: 'claude.ai' }] }),
      node('overloaded', 5), node('second', 2), node('first', 1),
      node('stale', 0, { logins: [{ ...login, verifiedAt: '2026-12-15T11:00:00.000Z' }] }),
    ] });
    expect(run.mock.calls.map(([candidate]) => candidate.node)).toEqual(['first', 'second']);
    expect(result.readings[0]?.node).toBe('second');
    expect(JSON.stringify(result)).not.toContain(fixtureOnly);
  });

  it('rechecks SSH load and accepts only typed readings during failover', async () => {
    const home = root();
    const ssh = vi.fn(async (alias: string, request: unknown) => {
      const { action } = request as { action: string };
      if (action === 'inventory') return node('actual-host', alias === 'hot' ? 6 : alias === 'first' ? 0 : 1, { reach: 'local' });
      if (alias === 'first') return [{ ...devinReading, extra: fixtureOnly }];
      return [devinReading];
    });
    const options = { home, node: 'coordinator', now: () => NOW, load: () => ({ load1: 0, loadMax: 4 }), ssh };
    await syncPoolNode('hot', options);
    await syncPoolNode('first', options);
    await syncPoolNode('second', options);
    const result = await testPool('devin', options);
    expect(ssh.mock.calls.filter(([, req]) => (req as { action: string }).action === 'read').map(([alias]) => alias))
      .toEqual(['first', 'second']);
    expect(result?.winner).toMatchObject({ node: 'second', kind: 'session' });
    expect(JSON.stringify(result)).not.toContain(fixtureOnly);
  });
});

describe('headless session boundary', () => {
  it('reads visible usage and never reads text from an off-origin sign-in page', async () => {
    const page = fakeBrowser('Usage\n12 / 100 ACUs');
    const url = BUILTIN_SESSIONS.find(site => site.id === 'devin')!.spec.url;
    expect(await sessionDriver(page.browser).visibleText(url)).toEqual({ status: 'ok', text: 'Usage\n12 / 100 ACUs' });
    expect(page.goto).toHaveBeenCalledOnce();
    expect(page.visibleText).toHaveBeenCalledOnce();
    expect(page.closePage).toHaveBeenCalledOnce();
    const redirected = fakeBrowser(fixtureOnly, 'https://login.example.test/oauth');
    expect(await sessionDriver(redirected.browser).visibleText(url)).toEqual({ status: 'needs-signin' });
    expect(redirected.visibleText).not.toHaveBeenCalled();
    expect(redirected.closePage).toHaveBeenCalledOnce();
  });

  it('refuses a symlinked browser profile before starting Chromium', async () => {
    const home = root();
    const unrelated = root();
    mkdirSync(join(home, '.ashlr-runs'));
    symlinkSync(unrelated, join(home, '.ashlr-runs', 'usage-browser'), 'junction');
    const launch = vi.fn(async () => fakeBrowser('').browser);
    expect(await openUsageBrowserSession({ home, headed: false, launch })).toEqual({ ok: false, reason: 'profile-refused' });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    ['devin', 'Included allowance\n12 / 100 ACUs\nResets in 2 hours', 12, 100, 'acu'],
    ['anthropic-org', 'Cost\nTotal cost\n$1,285.40\nDaily costs', 1285.4, null, 'usd'],
    ['openai-org', 'Spend dashboard\nTotal Spend: $41.52\nJune 4', 41.52, null, 'usd'],
  ])('reads the %s visible summary without echoing page text', async (id, text, used, limit, unit) => {
    const spec = BUILTIN_SESSIONS.find(site => site.id === id)!.spec;
    const page = fakeBrowser(`${text}\n${fixtureOnly}`);
    const result = await sessionReader(id, spec).read(readerContext(sessionDriver(page.browser)));
    expect(result).toMatchObject([{ used, limit, unit, observedAt: iso }]);
    expect(JSON.stringify(result)).not.toContain(fixtureOnly);
  });

  it('refuses ambiguous console totals and ignores unrelated dollar amounts', async () => {
    const spec = BUILTIN_SESSIONS.find(site => site.id === 'openai-org')!.spec;
    for (const text of ['$100 balance', 'Total spend $10\nTotal cost $6']) {
      const page = fakeBrowser(text);
      expect(await sessionReader('openai-org', spec).read(readerContext(sessionDriver(page.browser))))
        .toMatchObject({ state: 'unknown' });
    }
  });

  it('only opens headless on the remote endpoint, and refuses imported destinations', async () => {
    const home = root();
    const launch = vi.fn(async () => fakeBrowser('Usage\n12 / 100 ACUs').browser);
    const options = { home, node: 'fixture', now: () => NOW, load: () => ({ load1: 1, loadMax: 4 }), launch };
    const result = await servePoolSessions({ kind: 'pool-sessions', action: 'read', id: 'devin', reader: 0 }, options);
    expect(result).toMatchObject([{ node: 'fixture', used: 12 }]);
    expect(launch.mock.calls).toHaveLength(1);
    expect(launch).toHaveBeenCalledWith(expect.stringContaining('usage-browser'), { headless: true });
    await expect(servePoolSessions({ kind: 'pool-sessions', action: 'read', id: 'https://example.test', reader: 0 }, options))
      .rejects.toThrow('Unknown built-in session reader');
  });
});

describe('discovery and declarative CLI', () => {
  it('uses fake PATH and HOME, reports only names, and only probes fixed loopback endpoints', async () => {
    const home = root();
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const suffix = process.platform === 'win32' ? '.exe' : '';
    for (const name of ['claude', 'codex', 'gemini']) {
      const path = join(bin, name + suffix);
      writeFileSync(path, fixtureOnly);
      chmodSync(path, 0o700);
    }
    mkdirSync(join(home, '.cursor'));
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { claude_fixture: { env: { EXAMPLE: fixtureOnly } } } }));
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { cursor_fixture: { url: fixtureOnly } } }));
    mkdirSync(join(home, '.phantom', 'pools'), { recursive: true });
    writeFileSync(join(home, '.phantom', 'pools', 'codex-mcp.toml'), `[mcp_servers.codex_fixture]\ncommand = "${fixtureOnly}"\n`);
    const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0]) =>
      new Response(JSON.stringify(String(url).includes('11434') ? { models: [{ name: 'fixture' }] } : { data: [] })));
    const statusProbe = vi.fn(async (binary: string, _args: readonly string[], _env: NodeJS.ProcessEnv) =>
      basename(binary, suffix) === 'claude' ? 'signed_in' as const : 'signed_out' as const);
    const result = await discoverLocalPools({ home, cwd: home, fetch, brokerNames: () => ['ANTHROPIC_ADMIN_KEY'],
      env: { PATH: bin, OPENAI_API_KEY: fixtureOnly }, statusProbe });
    expect(result.clis).toEqual([
      { name: 'claude', poolId: 'claude-max', login: 'signed_in' },
      { name: 'codex', poolId: 'codex', login: 'signed_out' },
      { name: 'gemini', poolId: 'gemini', login: 'unknown' },
    ]);
    expect(result.runtimes).toEqual([{ id: 'ollama', models: 1 }, { id: 'lm-studio', models: 0 }, { id: 'omlx', models: 0 }]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1']);
    expect(result.mcp.map(server => server.name)).toEqual(['claude_fixture', 'cursor_fixture', 'codex_fixture']);
    expect(result.secrets).toEqual({ env: ['OPENAI_API_KEY'], broker: ['ANTHROPIC_ADMIN_KEY'] });
    expect(statusProbe.mock.calls.map(([, args]) => args)).toEqual([['auth', 'status', '--json'], ['login', 'status']]);
    expect(statusProbe.mock.calls.map(([, , env]) => env.OPENAI_API_KEY)).toEqual([undefined, undefined]);
    expect(JSON.stringify(result)).not.toContain(fixtureOnly);
  });

  it('refreshes visible login evidence without registering connectors', async () => {
    const home = root();
    const launch = vi.fn(async () => ({
      async newPage() {
        let url = '';
        return {
          async goto(value: string) { url = value; },
          url: () => url,
          visibleText: async () => url.includes('devin.ai') ? 'Usage\n12 / 100 ACUs' : 'Sign in to continue',
          close: async () => undefined,
        };
      },
      close: async () => undefined,
    }));
    const options = { home, cwd: home, node: 'test', now: () => NOW, load: () => ({ load1: 1, loadMax: 4 }), launch,
      env: {}, brokerNames: () => [], fetch: vi.fn(async () => new Response(null, { status: 404 })) };
    const result = await discoverPools(options);
    expect(result.inventory.nodes[0]?.logins).toEqual([login]);
    expect(result.proposals).toEqual([{ id: 'devin', registered: false, evidence: ['Visible signed-in state on test'] }]);
    expect(await testPool('devin', options)).toMatchObject({ winner: { node: 'test' } });
    expect(launch).toHaveBeenCalledWith(expect.stringContaining('usage-browser'), { headless: true });
  });

  it('adds, tests every reader, and removes a manifest through phm pools', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const home = root();
    const path = join(home, 'sample.json');
    const observedAt = new Date().toISOString();
    const operator = { kind: 'operator', windowId: 'week', unit: 'percent', used: 10, limit: 100, resetAt: null, observedAt };
    writeFileSync(path, JSON.stringify({ id: 'custom:fixture', kind: 'sdk', label: 'Fixture',
      provider: 'fixture', readers: [operator, { ...operator, windowId: 'month', used: 40 }] }));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      expect(await cmdPools(['add', path, '--json'])).toBe(0);
      expect(readPoolManifest(home, 'custom:fixture')?.readers).toHaveLength(2);
      expect(await cmdPools(['test', 'custom:fixture', '--json'])).toBe(0);
      const result = JSON.parse(consoleLog.mock.lastCall![0] as string);
      expect(result.readers.map((reader: { readings: PoolReading[] }) => reader.readings[0]?.used)).toEqual([10, 40]);
      expect(result.winner).toMatchObject({ index: 0, kind: 'operator' });
      expect(await cmdPools(['remove', 'custom:fixture', '--json'])).toBe(0);
      expect(readPoolManifest(home, 'custom:fixture')).toBeUndefined();
      expect(await cmdPools(['nodes', '--json'])).toBe(0);
      expect(JSON.parse(consoleLog.mock.lastCall![0] as string)).toMatchObject({ schema: 'pool-nodes.v1' });
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses executable reader definitions and persists private metadata only', () => {
    const home = root();
    const path = join(home, 'sample.json');
    writeFileSync(path, JSON.stringify({ id: 'fixture', label: 'Fixture', kind: 'sdk', provider: 'fixture',
      readers: [{ kind: 'cli', command: fixtureOnly }] }));
    expect(() => addPool(home, path)).toThrow();
    expect(addPool(home, 'devin').id).toBe('devin');
    expect(readFileSync(join(home, '.phantom', 'pools', 'devin.json'), 'utf8')).not.toContain(fixtureOnly);
    expect(removePool(home, 'devin')).toBe(true);
    expect(removePool(home, 'devin')).toBe(false);
  });
});
