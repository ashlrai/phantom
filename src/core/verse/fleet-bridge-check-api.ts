/**
 * Read-only one-call bridge verdict for the desktop: the HTTP face of the MCP tool `fleet_bridge_check`.
 *   GET /api/verse/fleet/runtime-identity/bridge-check -> { v: 1, authority: 'none', check }
 * Takes no query input and never writes. A reader that throws, rejects or stalls past the timeout
 * degrades to a fixed BLOCKED body; the thrown text is never sent.
 */
import { readFleetBridgeCheck } from '../../mcp/fleet-bridge-check.js';
import { PROCESS_SNAPSHOT_MAX_AGE_MS } from '../fleet/claim-execution-evidence.js';
import { sendJson } from '../web/api-http-helpers.js';
import type { ApiModule } from './api-modules.js';

export const VERSE_FLEET_BRIDGE_CHECK_PATH = '/api/verse/fleet/runtime-identity/bridge-check';
export const BRIDGE_CHECK_TIMEOUT_MS = 8_000;

export interface FleetBridgeCheckApiDeps {
  /** Verdict reader; injected in tests. Default: readFleetBridgeCheck(). */
  read?: () => Promise<unknown> | unknown;
  /** Clock seam for the fallback asOf. */
  now?: () => Date;
}

export function createFleetBridgeCheckApi(deps: FleetBridgeCheckApiDeps = {}): ApiModule {
  const read = deps.read ?? (() => readFleetBridgeCheck());
  // Date.now() keeps the response clock on the same seam as the readers' clocks.
  const now = deps.now ?? (() => new Date(Date.now()));
  return async (_ctx, _req, res, path, method) => {
    if (path !== VERSE_FLEET_BRIDGE_CHECK_PATH) return false;
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const failed = {
      verdict: 'BLOCKED', asOf: now().toISOString(),
      missing: ['bridge-check'], reason: 'bridge-check-reader-failed',
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let check: unknown;
    try {
      const timeout = new Promise<unknown>(resolve => {
        timer = setTimeout(() => resolve(failed), BRIDGE_CHECK_TIMEOUT_MS);
      });
      check = await Promise.race([Promise.resolve().then(read), timeout]);
    } catch {
      check = failed;
    } finally {
      if (timer) clearTimeout(timer);
    }
    // Qualify retained evidence at response time, not when the read began.
    const observed = now();
    const value = check !== null && typeof check === 'object' && !Array.isArray(check)
      ? check as Record<string, unknown> : null;
    const stamp = typeof value?.asOf === 'string' ? Date.parse(value.asOf) : NaN;
    const age = observed.getTime() - stamp;
    if (!value || (value.verdict !== 'READY' && value.verdict !== 'BLOCKED') ||
        !Array.isArray(value.missing) || !value.missing.every(item => typeof item === 'string') ||
        (value.verdict === 'READY' && value.missing.length !== 0) ||
        !Number.isFinite(age) || age < 0 || age > PROCESS_SNAPSHOT_MAX_AGE_MS) {
      check = { verdict: 'BLOCKED', asOf: observed.toISOString(),
        missing: ['bridge-check'], reason: 'bridge-check-invalid-evidence' };
    }
    sendJson(res, 200, { v: 1, authority: 'none', check });
    return true;
  };
}

export const handleFleetBridgeCheckApi: ApiModule = createFleetBridgeCheckApi();
