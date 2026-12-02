/** Local coordination only; addresses and owner labels do not grant authority. */
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { claimNextBusWork, validBusNextFilters, type BusNextRequest, type BusNextResult } from './bus-next-claim.js';
import { validBusClaimRequest } from './bus-work-claims.js';

export interface BusWaitClaimRequest extends BusNextRequest { waitMs: number }
export function validBusWaitClaimRequest(request: BusWaitClaimRequest): boolean {
  return Number.isSafeInteger(request.waitMs) && request.waitMs >= 1 && request.waitMs <= 300_000 &&
    validBusClaimRequest({ action: 'acquire', id: request.to, owner: request.owner, leaseMs: request.leaseMs, root: request.root }) &&
    validBusNextFilters(request);
}

export async function waitClaimBusWork(request: BusWaitClaimRequest, signal?: AbortSignal): Promise<BusNextResult> {
  if (!validBusWaitClaimRequest(request)) return { status: 'invalid' };
  const deadline = performance.now() + request.waitMs;
  // The freshest proven damaged-row count a completed poll reported rides the
  // wait's own end states — the same coverage qualifier `waitClaimNextBusWorkJob`
  // carries: `timeout`/`cancelled` stay bare of work totals, but the coverage of
  // the last finished scan is still store fact. Only a `retryable` poll can carry
  // `skipped` here (`empty`'s completed strict scan already proved a clean store
  // and `acquired`/refusals return before the wait ends), so a clean wait keeps
  // the count absent rather than inventing a 0.
  let lastSkipped: number | undefined;
  const end = (status: 'timeout' | 'cancelled'): BusNextResult =>
    ({ status, ...(lastSkipped === undefined ? {} : { skipped: lastSkipped }) });
  for (;;) {
    if (signal?.aborted) return end('cancelled');
    const result = claimNextBusWork(request);
    // A successful claim always wins, even if cancellation arrived during the call.
    if (result.status !== 'empty' && result.status !== 'retryable') return result;
    const skipped = 'skipped' in result ? result.skipped : undefined;
    if (skipped !== undefined) lastSkipped = skipped;
    if (signal?.aborted) return end('cancelled');
    const remaining = deadline - performance.now();
    if (remaining <= 0) return end('timeout');
    try { await delay(Math.min(250, remaining), undefined, { signal }); }
    catch (error) {
      if (signal?.aborted) return end('cancelled');
      throw error;
    }
    if (signal?.aborted) return end('cancelled');
    if (performance.now() >= deadline) return end('timeout');
  }
}
