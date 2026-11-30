/**
 * `fleet.job.bus.v1` — the retained-bus audit one fleet job label owns. The
 * read scans the same `bus-inbox` snapshot `phm comms bus read` pages and
 * keeps the rows a job label is a party to: envelopes `to` or `from` the
 * exact job id, plus broadcasts `to` `all`. `--after` is a scan cursor over
 * retained rows and `--limit` counts matching messages, so `hasMore`/
 * `truncated` report live retained rows left unscanned — a resume can still
 * find more — never an invented match count; resume with `scannedThrough`.
 *
 * The store is read through the same tolerant `scanBusInbox` every sibling
 * bus view uses: a damaged retained row is skipped and counted in `skipped`
 * rather than failing the whole job audit the way the strict paged read did,
 * while a damaged file header, unsafe path or invalid clock still answers
 * `unavailable`. Because the scan keeps the stored `ttl` unrewritten, each
 * row's `envelope.ttl` is rewritten to what remains at the read's frozen
 * instant — the same remaining-ttl rule the page read applied. The scan is
 * also what keeps the audit honest about cursor space: retained rows keep
 * their original cursors after expired rows are pruned, so the resume
 * ceiling is the store's high-water mark (`--after` past it is a usage
 * error, matching `listBusInboxAfter`'s own bound) — never the retained-row
 * count, which sparse post-pruning cursors routinely exceed.
 *
 * The read layers the shared bus page filter set (`bus-page-filters.ts`)
 * over that job scope, so a job audit answers "only P0 failures", "only what
 * agent X sent the job", "only the last hour" or "only the job↔peer
 * exchange" in the same vocabulary every other bus read speaks. The filter
 * input validates through `parseBusPageQuery` — the one rule the raw page,
 * the fleet MCP inbox read and the verse agent-bus API already share — with
 * one job-specific exception: `--with` names the peer half of the exchange
 * the JOB LABEL and that peer run, in either direction, not the `to`↔peer
 * exchange the addressed reads bind. The job label resolves through the same
 * `agentRefAddressMatcher` identity rule every address ref does (a fleet job
 * id is no registered identity, so it keeps exact-label matching), and the
 * pairwise predicate replaces nothing — it narrows the job-scoped page, so
 * broadcasts and third-party mail still drop out of the exchange. `--to`
 * stays available as a plain endpoint filter: on this bidirectional scope it
 * narrows the `to` label (the outbound leg's recipients), it does not
 * re-anchor the read. Routing labels are data resolved through the agent
 * identity registry — an unresolvable ref or unreadable registry keeps
 * exact-label matching, so unknown identity state never widens a page, and
 * filtering is never authentication.
 */
import { agentRefAddressMatcher, readAgentRegistry } from '../agents/bus-identity.js';
import { validateBusEnvelope } from './bus-envelope.js';
import {
  busPageRowMatch, parseBusPageQuery,
  type BusPageAddressRefs, type BusPageFilters, type BusPageMatchers, type BusPageQueryInput,
} from './bus-page-filters.js';
import { scanBusInbox, type BusInboxOptions, type BusInboxReceipt, type BusInboxScan } from './bus-inbox.js';

/**
 * The string-valued filter input `parseJobBusFilters` accepts — every
 * `BusPageQueryInput` key except the page cursor/limit/`matched` fields the
 * job read owns itself, plus `with`, which binds the job label rather than
 * `to` and so cannot ride the shared query parser's `with requires to` rule.
 */
export type JobBusFilterInput = Omit<BusPageQueryInput, 'after' | 'limit' | 'matched' | 'with'> & { with?: string };

/** The validated filter set `readJobBus` applies inside the job scope. */
export interface JobBusFilters {
  /** Address refs that resolved through `busPageAddressMatchers`' rule —
   * `to`/`from`/`excludeFrom` only; `with` never lands here because it binds
   * the job label, not a `to` anchor. */
  refs: BusPageAddressRefs;
  /** The scalar and body filters `busPageRowMatch` applies. */
  filters: BusPageFilters;
  /** Peer routing ref naming the other half of the job↔peer exchange. */
  with?: string;
}

export type JobBusFilterParse =
  | { ok: true; filters: JobBusFilters }
  | { ok: false; error: string };

/**
 * Validate one job-bus filter input into the shared bus page filter set.
 * Everything except `with` goes through `parseBusPageQuery` — the same
 * per-field rule the HTTP query surface applies — so a CLI flag and an API
 * parameter can never disagree about what a filter accepts. `with` takes
 * the same printable routing-label grammar every address ref does; with no
 * `to` required, because the job label is always the exchange's other half.
 * An invalid value is an argument error (`ok: false`), never a widened page.
 */
export function parseJobBusFilters(input: JobBusFilterInput): JobBusFilterParse {
  const { with: withPeer, ...page } = input;
  const parsed = parseBusPageQuery(page);
  if (!parsed.ok) return parsed;
  if (withPeer !== undefined &&
    !validateBusEnvelope({ id: withPeer, from: withPeer, to: withPeer, priority: 'P3', ttl: 1, body: null }).ok) {
    return { ok: false, error: 'Invalid with address.' };
  }
  return { ok: true, filters: { refs: parsed.refs, filters: parsed.filters, with: withPeer } };
}

export interface FleetJobBusMessage extends BusInboxReceipt {
  /** `broadcast` when the envelope was addressed `to` `all`, else `direct`. */
  category: 'direct' | 'broadcast';
}

export interface FleetJobBusResult {
  schema: 'fleet.job.bus.v1';
  job: string;
  source: 'missing' | 'available' | 'unavailable';
  scannedThrough: number;
  hasMore: boolean;
  truncated: boolean;
  messages: FleetJobBusMessage[];
  /** Damaged retained rows the tolerant scan skipped while reading — 0 on a
   * clean scan or a verified-absent store, the verified count otherwise, so
   * a partial audit never passes as complete. Absent when the store itself
   * is unreadable: an unproven coverage stays unknown, never an invented 0. */
  skipped?: number;
}

export interface JobBusReadOptions extends BusInboxOptions {
  /** Test/caller store override — the same injection the sibling bus reads take. */
  scan?: typeof scanBusInbox;
}

export type JobBusRead = { code: 0 | 1 | 2; result: FleetJobBusResult };

/**
 * The per-row predicate the validated filters describe: the job scope
 * (`to`/`from` the exact job label or `to` `all`) AND the shared
 * `busPageRowMatch` rule. Address refs and the `with` peer resolve through
 * one registry read so the page can never disagree with the inbox, follow
 * or thread reads about what a ref names; `with` builds the symmetric
 * job↔peer exchange — one endpoint a label of the job id, the other a label
 * of the peer, in either direction — the same pairwise rule `work mine
 * --with`, `phm messages --agent --with` and `agents conversations --with`
 * apply, decided on each envelope's own `to`/`from`. Returns undefined when
 * no filter is set, keeping the unfiltered scan byte-identical.
 */
function jobBusRowFilter(
  job: string,
  filters: JobBusFilters | undefined,
  options: { root?: string },
): ((row: BusInboxReceipt) => boolean) | undefined {
  if (filters === undefined) return undefined;
  const { refs, filters: page, with: withPeer } = filters;
  const anyFilter = Object.values(page).some(value => value !== undefined) ||
    refs.to !== undefined || refs.from !== undefined || refs.excludeFrom !== undefined ||
    withPeer !== undefined;
  if (!anyFilter) return undefined;
  const registryRead = readAgentRegistry({ root: options.root });
  const registry = registryRead.status === 'ok' ? registryRead.registry : undefined;
  const matchers: BusPageMatchers = {};
  if (refs.to !== undefined) matchers.to = agentRefAddressMatcher(refs.to, registry);
  if (refs.from !== undefined) matchers.from = agentRefAddressMatcher(refs.from, registry);
  if (refs.excludeFrom !== undefined) matchers.excludeFrom = agentRefAddressMatcher(refs.excludeFrom, registry);
  if (withPeer !== undefined) {
    const jobMatch = agentRefAddressMatcher(job, registry);
    const peerMatch = agentRefAddressMatcher(withPeer, registry);
    matchers.with = envelope =>
      (jobMatch(envelope.to) && peerMatch(envelope.from)) ||
      (peerMatch(envelope.to) && jobMatch(envelope.from));
  }
  return row => busPageRowMatch(row, page, matchers);
}

/**
 * Scan only the retained snapshot; cursor and hasMore refer to scanned rows,
 * not matches. The job scope is applied first and the shared filters narrow
 * inside it, so `--limit` keeps counting filtered matches exactly as it
 * counted scope matches before — a filtered-out row never consumes the page.
 * The snapshot arrives in ascending cursor order, so the walk visits every
 * live retained row once and `scannedThrough`/`hasMore` stay honest across
 * sparse post-pruning cursors.
 */
export function readJobBus(
  job: string,
  after: number,
  limit: number,
  filters: JobBusFilters | undefined,
  options: JobBusReadOptions = {},
): JobBusRead {
  // One frozen instant drives the scan's TTL liveness and the per-row
  // remaining-ttl rewrite, so the page describes a single snapshot. A bad
  // clock reaches the scan as NaN and still answers `unavailable`.
  let nowMs = Number.NaN;
  try { nowMs = (options.now ?? Date.now)(); } catch { /* the scan reports it */ }
  const scan: BusInboxScan = (options.scan ?? scanBusInbox)({ root: options.root, now: () => nowMs });
  const base: FleetJobBusResult = {
    schema: 'fleet.job.bus.v1', job, source: scan.source,
    scannedThrough: after, hasMore: false, truncated: false, messages: [],
    ...(scan.source === 'unavailable' ? {} : { skipped: scan.skipped }),
  };
  if (scan.source === 'unavailable') return { code: 1, result: base };
  // `after` resumes inside the store's own cursor space — the same
  // high-water bound `listBusInboxAfter` enforces — so a cursor past the end
  // is a usage error, never an empty page, and cursors sparse after pruning
  // stay valid where a retained-row count would have rejected them.
  if (!Number.isSafeInteger(after) || after < 0 || after > (scan.highWater ?? 0)) {
    return { code: 2, result: base };
  }
  const filter = jobBusRowFilter(job, filters, options);
  const rows = scan.rows;
  let index = 0;
  for (; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.cursor <= after) continue;
    const { envelope } = row;
    if (envelope.to !== job && envelope.from !== job && envelope.to !== 'all') continue;
    if (filter !== undefined && !filter(row)) continue;
    // The paged read rewrote ttl to what remains; the tolerant scan keeps the
    // stored value, so the same remaining-ttl rule is applied per row.
    const elapsed = Math.max(0, nowMs - row.receivedAt);
    base.messages.push({ ...row, envelope: { ...envelope, ttl: envelope.ttl - elapsed },
      category: envelope.to === 'all' ? 'broadcast' : 'direct' });
    if (base.messages.length === limit) {
      base.scannedThrough = row.cursor;
      // Live retained rows beyond the stop cursor are exactly the rows a
      // resume would still scan — the honest hasMore/truncated pair.
      base.hasMore = index + 1 < rows.length;
      break;
    }
  }
  if (base.messages.length !== limit) {
    // The whole post-`after` window was scanned: resume on the store's
    // high-water mark, the same settle point the paged read reported.
    base.scannedThrough = scan.highWater ?? after;
    base.hasMore = false;
  }
  base.truncated = base.hasMore;
  return { code: 0, result: base };
}
