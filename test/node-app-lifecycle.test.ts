import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createNodeAppLifecycle, nodeAppIdleMs, type AppOwnership, type NodeAppDriver } from '../src/core/drive/nodes/app-lifecycle.js';
import { isNodeAppList } from '../src/core/drive/nodes/app-status.js';
import { AIR_OLLAMA_MODEL, leaseOllamaModel } from '../src/core/run/ollama-lifecycle.js';
import { openLifecycleUsageBrowser } from '../src/core/usage/live/browser-lifecycle.js';

const launched = { path: '/Applications/Ollama.app', pid: 42, startedAt: 1 };
const minute = 60_000;
function appsFixture() {
  let now = 0;
  const running: ReturnType<NodeAppDriver['list']> = [];
  const state: AppOwnership = {};
  const focus = vi.fn<NodeAppDriver['lastFocused']>().mockReturnValue(null);
  const launch = vi.fn(() => { running.push(launched); return launched; });
  const quit = vi.fn(() => true);
  const driver = { list: () => running, launch, quit, lastFocused: focus };
  const manager = createNodeAppLifecycle({ driver, transaction: fn => fn(state), now: () => now, idleMs: 10 * minute });
  return { running, state, focus, launch, quit, manager, advance: (ms: number) => { now += ms; } };
}

describe('node application lifecycle', () => {
  it('starts on demand and idles from the last of overlapping leases', () => {
    const { manager, state, launch, quit, advance } = appsFixture();
    expect(nodeAppIdleMs(8 * 1024 ** 3)).toBe(3 * minute);
    expect(nodeAppIdleMs(16 * 1024 ** 3)).toBe(10 * minute);
    expect(manager.status(state)).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
    const first = manager.acquire('ollama', () => true)!;
    const second = manager.acquire('ollama', () => true)!;
    first();
    advance(11 * minute);
    manager.sweep();
    expect(quit).not.toHaveBeenCalled();
    second();
    advance(9 * minute);
    expect(launch).toHaveBeenCalledOnce();
    expect(manager.status(state)).toEqual([{ id: 'ollama', launchedByPhantom: true, idleSeconds: 540 }]);
    manager.sweep();
    expect(quit).not.toHaveBeenCalled();
    advance(minute);
    manager.sweep();
    expect(quit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(launched));
  });

  it('keeps external apps and does not transfer ownership on PID reuse', () => {
    const { manager, state, running, launch, quit, advance } = appsFixture();
    running.push(launched);
    expect(manager.acquire('ollama', () => true)).toBeNull();
    advance(11 * minute);
    manager.sweep();
    expect(manager.status(state)).toEqual([{ id: 'ollama', launchedByPhantom: false, idleSeconds: null }]);
    expect(launch).not.toHaveBeenCalled();
    running.length = 0;
    manager.acquire('ollama', () => true)!();
    running[0] = { ...launched, startedAt: 2 };
    advance(11 * minute);
    manager.sweep();
    expect(state).toEqual({});
    expect(quit).not.toHaveBeenCalled();
  });

  it('holds on recent or unmeasured focus and leaves a refused quit eligible for a later check', () => {
    const { manager, running, focus, quit, advance } = appsFixture();
    expect(manager.acquire('ollama', () => false)).toBeNull();
    manager.acquire('ollama', () => true)!();
    advance(11 * minute);
    focus.mockReturnValue(10 * minute);
    manager.sweep();
    focus.mockReturnValue(undefined);
    manager.sweep();
    expect(quit).not.toHaveBeenCalled();
    focus.mockReturnValue(10 * minute);
    advance(9 * minute + 1_000);
    running[0] = { ...launched, frontmost: true };
    manager.sweep();
    expect(quit).not.toHaveBeenCalled();
    running[0] = launched;
    quit.mockReturnValueOnce(false); // Driver rechecks frontmost before asking the app to quit.
    manager.sweep();
    manager.sweep();
    expect(quit).toHaveBeenCalledTimes(2);
  });

  it('accepts only closed, credential-free app telemetry', () => {
    const row = { id: 'ollama', launchedByPhantom: true, idleSeconds: null };
    expect(isNodeAppList([row])).toBe(true);
    expect(isNodeAppList([row, row])).toBe(false);
    expect(isNodeAppList([{ ...row, path: launched.path }])).toBe(false);
    expect(isNodeAppList([{ ...row, id: 'arbitrary' }])).toBe(false);
  });
});

describe('pool Ollama placement', () => {
  const base = 'http://localhost:11434';
  const fetchFixture = (loaded: string[] = [], size = '4.0B') => vi.fn<typeof fetch>(async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/version') return Response.json({ version: 'fixture' });
    if (path === '/api/show') return Response.json({ details: { parameter_size: size }, capabilities: ['tools'] });
    if (path === '/api/ps') return Response.json({ models: loaded.map(name => ({ name })) });
    throw new Error('Unexpected fixture request');
  });

  it('blocks Muse and holds the Air without admission or for large models before contacting Ollama', async () => {
    const fetch = fetchFixture();
    await expect(leaseOllamaModel(base, AIR_OLLAMA_MODEL, undefined, { role: () => 'muse', fetch })).rejects.toThrow('muse');
    for (const [model, admit] of [['qwen3:30b', true], [AIR_OLLAMA_MODEL, false]] as const) {
      await expect(leaseOllamaModel(base, model, undefined, { role: () => 'air', admit: () => admit, fetch })).rejects.toThrow('headroom');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('verifies the Air model and loaded set, and releases ownership on a failed check', async () => {
    const release = vi.fn();
    const acquire = vi.fn((_id: string, mayLaunch: () => boolean) => { expect(mayLaunch()).toBe(false); return release; });
    const role = () => 'air' as const, admit = () => true;
    const done = await leaseOllamaModel(base, AIR_OLLAMA_MODEL, undefined, { role, admit, acquire, fetch: fetchFixture() });
    expect(release).not.toHaveBeenCalled();
    done();
    await expect(leaseOllamaModel(base, AIR_OLLAMA_MODEL, undefined,
      { role, admit, acquire, fetch: fetchFixture(['different:3b']) })).rejects.toThrow('residency');
    await expect(leaseOllamaModel(base, AIR_OLLAMA_MODEL, undefined,
      { role, admit, acquire, fetch: fetchFixture([], '7B') })).rejects.toThrow('at most 4B');
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('launches on demand on main and waits for the local server', async () => {
    const release = vi.fn();
    const acquire = vi.fn((_id: string, mayLaunch: () => boolean) => { expect(mayLaunch()).toBe(true); return release; });
    const fetch = fetchFixture().mockRejectedValueOnce(new Error('unavailable'));
    const done = await leaseOllamaModel(base, 'qwen3:30b', undefined, { role: () => 'main', admit: () => true, acquire, fetch });
    expect(fetch).toHaveBeenCalledTimes(2);
    done();
    expect(release).toHaveBeenCalledOnce();
  });
});

it('opens the hidden profile for a real read and closes only after the final page idles', async () => {
  const home = await mkdtemp(join(tmpdir(), 'phantom-browser-lifecycle-'));
  const close = vi.fn(async () => {});
  const page = { goto: vi.fn(async () => {}), url: () => 'https://example.test', visibleText: async () => '', close: vi.fn(async () => {}) };
  const launch = vi.fn(async () => ({ newPage: async () => page, close }));
  vi.useFakeTimers();
  try {
    const opened = await openLifecycleUsageBrowser({ home, headed: false, launch, idleMs: minute });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('Browser fixture unavailable');
    expect(launch).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([opened.session.newPage(), opened.session.newPage()]);
    expect(launch).toHaveBeenCalledExactlyOnceWith(join(home, '.ashlr-runs', 'usage-browser'), { headless: true });
    await first.close();
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(close).not.toHaveBeenCalled();
    await second.close();
    await vi.advanceTimersByTimeAsync(minute);
    expect(close).toHaveBeenCalledOnce();
    await (await opened.session.newPage()).close();
    expect(launch).toHaveBeenCalledTimes(2);
    await opened.session.close();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    await rm(home, { recursive: true, force: true });
  }
});
