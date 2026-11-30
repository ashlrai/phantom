/**
 * `agents bus thread <id>`: the reply-chain read on the unified surface —
 * the same `readBusThread` projection `phm fleet bus-thread` and
 * `fleet_bus_thread` serve, always with the live evidence every unified bus
 * read annotates (`held`/`holder` on claimable work and worker-handoff
 * bodies, `job` on job-citing bodies, `fromAgent` on every row), so an agent
 * working `agents bus` reconstructs one exchange's raw `inReplyTo` chain —
 * kindless `{inReplyTo, text}` replies included — without dropping to the
 * fleet command family. The read stays read-only: it scans the same tolerant
 * live snapshot every sibling bus view reads — a damaged retained row is
 * skipped and counted in `skipped` rather than failing the whole chain —
 * rechecks TTL before projecting and reports
 * `rootFound`/`complete`/`sourceFailure` so a proven miss never reads as an
 * unreadable walk. A `wh-…` claim-holder wake-hint id is not an envelope id
 * and reports `not-found` here exactly as it does on the fleet read — hint
 * resolution stays `show`'s alone.
 */
import { BUS_THREAD_READ_LIMIT_MAX, readBusThread, validBusThreadFilters, type BusThreadFilters, type BusThreadResult } from '../fleet/bus-thread-context.js';
import type { UnifiedBusOptions } from './bus-unified.js';

/** The printable routing-label rule every bus id filter shares. */
const THREAD = /^[\x21-\x7e]{1,128}$/;

export type AgentBusThread =
  | { status: 'invalid'; reason: string }
  | { status: 'ok'; thread: BusThreadResult };

/**
 * Resolve the reply chain rooted at one retained envelope id. An id that is
 * not a printable routing label is `invalid` before any store read; a valid
 * id returns the `fleet.bus-thread.v1` result verbatim — `rootFound` false
 * is a proven miss (expired, reclaimed or never posted), `complete` false
 * with `sourceFailure` naming why means the store scan could not finish,
 * never an invented empty thread, and `skipped` counts the damaged
 * retained rows the tolerant scan passed over — absent when the store
 * itself is unreadable, so unproven coverage never reads as a verified
 * zero. `filters` is the shared bus-read filter
 * set `fleet bus-thread`, `fleet_bus_thread` and `agents bus inbox` apply —
 * validated here like every other read's filters, so a malformed value is
 * `invalid` before the store is touched and a valid one narrows `messages`
 * to the matching chain members while `rootFound`/`total`/`scannedThrough`/
 * `complete`/`sourceFailure` keep describing the whole chain — `total` is
 * the unfiltered member count, so a filtered read's shown-of-total count
 * never reads as a chain that was genuinely small. `limit` pages the
 * filtered members the way every other bounded bus list does — the first
 * `limit` rows of cursor order with `matched` the filtered total before
 * the slice and `omitted` the members beyond the shown page — and an
 * out-of-range value is `invalid` before the store is touched, the same
 * usage split the filters keep.
 */
export function readAgentBusThread(id: string, options: UnifiedBusOptions = {},
  filters?: BusThreadFilters, limit?: number): AgentBusThread {
  if (typeof id !== 'string' || !THREAD.test(id)) {
    return { status: 'invalid', reason: 'Invalid message id.' };
  }
  if (!validBusThreadFilters(filters)) {
    return { status: 'invalid', reason: 'Invalid thread filter.' };
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_THREAD_READ_LIMIT_MAX)) {
    return { status: 'invalid', reason: 'Invalid thread limit.' };
  }
  return { status: 'ok', thread: readBusThread(id, { ...options, liveEvidence: true, filters, limit }) };
}
