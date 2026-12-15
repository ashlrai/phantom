import { setTimeout as sleep } from 'node:timers/promises';
import type { acquireNodeApp } from '../drive/nodes/app-lifecycle.js';
import { pooledModelMac } from '../drive/nodes/pool-config.js';
import { validateLocalBaseUrl } from './local-inference.js';

export const OLLAMA_KEEP_ALIVE = '2m';
export const AIR_OLLAMA_MODEL = 'qwen3:4b';

function standardEndpoint(base: string): string | null {
  const checked = validateLocalBaseUrl(base);
  if (!checked.ok) return null;
  const url = new URL(checked.baseUrl);
  if (url.protocol !== 'http:' || url.port !== '11434' || url.pathname !== '/') return null;
  return url.origin;
}

export function coldPoolOllamaModel(base: string, requested: string | undefined): string | null {
  if (process.platform !== 'darwin' || !standardEndpoint(base)) return null;
  const node = pooledModelMac();
  return node === 'main' ? requested?.trim() || null : node === 'air' ? requested?.trim() || AIR_OLLAMA_MODEL : null;
}

interface OllamaLifecycleDeps {
  role?: typeof pooledModelMac;
  admit?: () => boolean;
  fetch?: typeof fetch;
  acquire?: typeof acquireNodeApp;
}

async function defaultModelAdmission(): Promise<() => boolean> {
  const [{ allocatableMemoryHeadroom, readNodeCapacity }, { killSwitchOn }] = await Promise.all([
    import('../drive/nodes/capacity.js'), import('../sandbox/policy.js'),
  ]);
  return () => {
    if (killSwitchOn()) return false;
    const capacity = readNodeCapacity(false, { resourceHint: 'cpu-bound' });
    const memory = allocatableMemoryHeadroom();
    return !capacity.held && memory !== null && memory.pressureLevel === 1 &&
      memory.swapGb <= 1 && memory.freePercent / 100 * capacity.ramBytes >= 4 * 1024 ** 3;
  };
}

/** Lease the desktop runtime for the whole call, including streaming response consumption. */
export async function leaseOllamaModel(base: string, model: string, signal?: AbortSignal,
  deps: OllamaLifecycleDeps = {}): Promise<() => void> {
  signal?.throwIfAborted();
  const local = validateLocalBaseUrl(base);
  if (!local.ok) return () => {};
  const role = (deps.role ?? pooledModelMac)();
  if (role === null) return () => {};
  if (role === 'unverified') throw new Error('Local inference is held until the node pool configuration can be verified');
  if (role === 'muse') throw new Error('Local inference is disabled on muse');
  const root = standardEndpoint(base);
  if (role === 'air' && (model !== AIR_OLLAMA_MODEL || !root)) {
    throw new Error(`Air permits only ${AIR_OLLAMA_MODEL} on local Ollama when host headroom allows`);
  }
  if (!root) return () => {};
  const admit = deps.admit ?? await defaultModelAdmission();
  if (role === 'air' && !admit()) throw new Error('Air local inference is held by host headroom');
  const request = (path: string, body?: object) => {
    const timeout = AbortSignal.timeout(1_000);
    return (deps.fetch ?? fetch)(`${root}${path}`, { redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  };
  const ready = async () => {
    try {
      const response = await request('/api/version');
      await response.body?.cancel();
      return response.ok;
    } catch { signal?.throwIfAborted(); return false; }
  };
  const alreadyUp = await ready();
  const acquire = deps.acquire ?? (await import('../drive/nodes/app-lifecycle.js')).acquireNodeApp;
  signal?.throwIfAborted();
  const release = acquire('ollama', () => !alreadyUp && admit());
  const cleanup = () => { try { release?.(); } catch { /* Keep ownership conservative when storage is unavailable. */ } };
  try {
    if (!alreadyUp && release) {
      const until = Date.now() + 8_000;
      while (!(await ready())) {
        if (Date.now() >= until) throw new Error('Ollama did not become ready');
        await sleep(250, undefined, { signal });
      }
    }
    if (role === 'air') {
      const show = await request('/api/show', { model });
      if (!show.ok) throw new Error('Air could not verify its decision model');
      const detail = await show.json() as { details?: { parameter_size?: string }; capabilities?: string[] };
      const size = Number(/^(\d+(?:\.\d+)?)B$/i.exec(detail.details?.parameter_size ?? '')?.[1]);
      if (!(size > 0 && size <= 4) || !detail.capabilities?.includes('tools')) throw new Error('Air needs a tool-capable model of at most 4B');
      const ps = await request('/api/ps');
      if (!ps.ok) throw new Error('Air could not verify model residency');
      const current = await ps.json() as { models?: Array<{ name?: string }> };
      if (!Array.isArray(current.models) || current.models.length > 1 || current.models.some(row => row.name !== model) || !admit()) {
        throw new Error('Air local inference is held by model residency or host pressure');
      }
    }
    return cleanup;
  } catch (error) { cleanup(); throw error; }
}
