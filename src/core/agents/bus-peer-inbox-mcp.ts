/**
 * Agent-bus peer-inbox MCP adapter: the admitted peer-mail page — the
 * session-free counterpart of `phm agentnet peers read`, the same
 * admission proofs (`peer-inbox-admission`) and post-admission filter
 * vocabulary (`peer-inbox`) that read applies, scoped to the live
 * callsigns one agent's identity denotes through the shared
 * `busWorkMinePeerCalls` join `agents bus work mine`'s `peers` section
 * and `agents bus status`'s `peerInbox` probe resolve.
 *
 * Every sibling surface shows only a slice of admitted peer mail:
 * `phm agentnet peers read` needs a `PeerSession` — the
 * `PHM_AGENTNET_LANE`/`PHM_AGENTNET_SESSION_ID`/`PHM_AGENTNET_SESSION_TOKEN`
 * env triple an MCP server does not hold — `ashlr_agent_bus_work`'s
 * `peers` section itemizes at most 20 newest-first summary rows under a
 * filter subset (no `from`/`excludeFrom`/`to`/`with`/`kind`/`bodyKind`/
 * `peerKind`/`thread`/`replyTo` dims, no cursor, no matched total),
 * `ashlr_comms_inbox`'s `peer-inbox` source flattens every admitted
 * envelope into ranked items with no paging or full-envelope read, and
 * `ashlr_agent_bus_status`'s `peerInbox` section reports only a pending
 * count — so an MCP-connected agent that needed the actual retained
 * `peer.message`/`work.result`/work envelopes its enrolled callsigns are
 * admitted for, under the full `peers read` filter set, had to shell out
 * to `phm agentnet peers read` inside a peer session or settle for the
 * digest slice.
 *
 * `agent` is required — a handle, `agent:<handle>`, stable `agt_` id or
 * alias whose resolved labels plus the literal ref select the live peer
 * bindings whose `lane` or `callsign` they name, exactly the join
 * `busWorkMinePeerCalls` applies (an unresolvable ref or unreadable
 * registry keeps exact-label matching, never a widened scope). The
 * result's `callsigns` echoes the sorted live-enrolled set the page was
 * admitted for — which `PHM_AGENTNET_*` session has each row pending —
 * and an agent denoting no live callsign gets a verified-empty page:
 * missing or unmatched bindings prove no admission is possible, so the
 * read answers `ok` with no messages rather than an unknown.
 *
 * The page contract is the channel/inbox reads', not the sessioned
 * read's fixed 100-scanned-row window: `after` resumes at a persisted
 * cursor (default 0), `limit` caps returned rows AFTER every filter
 * (1–100, default 50) and `nextCursor` is the honest resume point — the
 * newest shown row's cursor while unshown matches remain, the store
 * high-water mark once the filtered set is exhausted — through the same
 * `busPageResumeCursor` rule `ashlr_agent_bus_channel` and
 * `ashlr_agent_bus_inbox` report. One tolerant `scanBusInbox` snapshot
 * drives the whole read, so the frozen clock anchors TTL liveness, the
 * 24h ledger window, the since/before filter bounds and the digest
 * check alike — the page describes one snapshot. `matched: true`
 * additionally reports the true filtered total of admitted envelopes
 * after `after` plus `omitted`, the matched rows beyond the shown page,
 * computed in the same scan; the count is null — never an invented 0 —
 * when either admission proof is unprovable (an unreadable dispatch
 * journal leaves `work.result` mail unproven, the same verdict
 * `peers read --matched` gives) or the tolerant scan skipped damaged
 * retained rows (`skipped` then reports the verified count, so a
 * partial page never passes as complete). The ok result also carries
 * each store's own coverage — `coordination` (the private send-ledger
 * state), `workResults` (the dispatch-journal state) and `bus`
 * (missing is a verified-absent store) — mirroring the
 * `workResults`/`coordination` fields `peers read` reports, so a
 * degraded proof is named rather than silently narrowing the page: an
 * unreadable coordination ledger leaves every non-`work.result`
 * admission unprovable and fails the whole read `unavailable`, while
 * an unreadable journal still serves the ledger-admitted page with
 * `workResults: 'unavailable'` disclosed.
 *
 * Every filter takes the same value rule the matching `peers read`
 * flag shares, all validated before any store read: `from`,
 * `excludeFrom`, `to`, `with`, `id`, `kind`, `thread`, `replyTo` and
 * `job` the printable routing-label bound; `with` requires `to` — the
 * same pairwise exchange rule every bus read's `--with` enforces,
 * decided on the envelope's own verbatim `to`/`from` labels because
 * callsigns and mapped topics are peer labels, never registry-resolved
 * identities; `kind`/`bodyKind` the exact `busBodyKind` discriminator
 * (both may appear but must agree — a conflict is a usage error, never
 * a widened read); `priority` one exact P0..P3 band; `peerKind` one of
 * the closed `task|review|handoff|query|social` inner kinds a
 * `peer.message` payload carries; `result` one `WORK_RESULT_OUTCOMES`
 * code; `repo` one `owner/name` repo slug normalized through the shared
 * `busWorkFeedRepoKey` rule every other bus read's `--repo` applies,
 * keeping bodies that provably scope to it under the same
 * `busBodyRepoMatch` verdict — a `work.post` body's own `repo` slug equal
 * case-insensitively or any claim key the body declares repo-scoped to it
 * (`repo:`/`path:`/`pr:`; a `queue:` key names no repo and never matches),
 * a body naming no repo never matching; `key` one validated v2 claim key
 * under the shared
 * `parseClaimKey` grammar — wider than the printable label bound since
 * path globs carry `*`/`?`/spaces — keeping bodies whose declared claim
 * keys overlap it under the same `claimKeysOverlap` verdict every other
 * bus read's `--key` applies; `since`/`before` the shared
 * `15m|2h|1d|epoch-ms|ISO` grammar
 * resolved against the read's frozen clock into one `[since, before)`
 * window on `receivedAt`; and `contains` the bounded needle
 * `busReadContains` normalizes, matched against the shared scrubbed
 * body summary. Each returned message carries `cursor`, `receivedAt`,
 * the TTL-rewritten `envelope` every paged bus read reports and
 * `admittedFor` — the sorted subset of the agent's own callsigns the
 * admission proofs accept it for, so the caller knows which enrolled
 * session has it pending. Envelope bodies are agent-authored untrusted
 * data the caller interprets, and every native result still passes the
 * shared secret scrub.
 *
 * Served on the native `phm mcp` gateway as `ashlr_agent_bus_peer_inbox`
 * (`handleAgentBusPeerInboxTool`). Read-only: no caller root, path, cwd
 * or clock is accepted — the bindings, coordination ledger, dispatch
 * journal, bus store and identity-registry roots stay server-owned —
 * and the tool never sends, claims, acks, admits or writes; admitted
 * mail is coordination data that grants no execution, dispatch, claim,
 * merge, push, spend or reply authority, and peer labels are routing
 * data, never authenticated identity.
 */
import {
  parsePeerInboxFilters, peerInboxMessageMatches,
  type PeerInboxFilterInput, type PeerInboxMessage,
} from '../agentnet/peer-inbox.js';
import { readPeerLedgerRows } from '../agentnet/peer-ledger.js';
import {
  readWorkDispatchJournal, workDispatchResultBody,
} from '../agentnet/work-dispatch-journal.js';
import { scanBusInbox } from '../fleet/bus-inbox.js';
import type { BusEnvelope } from '../fleet/bus-envelope.js';
import { busPageResumeCursor } from './bus-unified.js';
import { busWorkMinePeerCalls } from './bus-work-mine-peers.js';
import {
  buildPeerInboxAdmission, peerInboxAdmittedCallsigns,
} from './peer-inbox-admission.js';

/** Largest `limit` the tool accepts — the shared bus page bound the channel/inbox reads use too. */
export const AGENT_BUS_PEER_INBOX_LIMIT_MAX = 100;
export const AGENT_BUS_PEER_INBOX_LIMIT_DEFAULT = 50;

/** The printable-label rule `agent` shares with every bus read's agent ref. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const PEER_INBOX_KEYS = new Set(['agent', 'after', 'limit', 'matched',
  'from', 'excludeFrom', 'to', 'with', 'since', 'before', 'contains', 'id',
  'kind', 'bodyKind', 'priority', 'peerKind', 'thread', 'replyTo', 'job',
  'result', 'repo', 'key']);

/** The `PeerInboxFilterInput` fields the flat arguments collect — the same
 * names `phm agentnet peers read` flags fill, carried as strings until the
 * read resolves them against its frozen clock. */
const FILTER_KEYS = ['from', 'excludeFrom', 'to', 'with', 'since', 'before',
  'contains', 'id', 'kind', 'bodyKind', 'priority', 'peerKind', 'thread',
  'replyTo', 'job', 'result', 'repo', 'key'] as const;

export interface AgentBusPeerInboxArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — whose denoted live peer callsigns the page admits for. */
  agent: string;
  /** Persisted cursor; retained rows at or below it are already handled. */
  after: number;
  /** Cap on returned rows after every filter. */
  limit: number;
  /** Also report `matched` — the true filtered total of admitted envelopes after `after`. */
  matched: boolean;
  /** The unparsed `peers read` filter vocabulary — resolved by `parsePeerInboxFilters` against the read's frozen clock. */
  filters: PeerInboxFilterInput;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * is required — the peer read has no meaningful default — and every
 * other key takes the same value rule the matching surface shares:
 * `after` a non-negative safe-integer cursor, `limit` an integer page
 * bound of 1–100 (default 50), `matched` a boolean, and every filter
 * field a string carried verbatim into `PeerInboxFilterInput` — the
 * label bounds, the closed `priority`/`peerKind`/`result` vocabularies,
 * the `kind`/`bodyKind` agreement rule, the `with`-requires-`to`
 * pairwise refusal, the `parseClaimKey` claim-key grammar and the
 * `since`/`before`/`contains` grammars all live
 * in the one shared `parsePeerInboxFilters` grammar this gate runs
 * against the wall clock, so a malformed value is an argument error
 * before any store read and the read can never disagree with
 * `peers read` about what a filter means. Unknown keys, wrong types,
 * caller roots, paths, cwds and clocks are all refused before any store
 * is touched.
 */
export function parseAgentBusPeerInboxArgs(args: Record<string, unknown>): AgentBusPeerInboxArgs | null {
  if (Object.keys(args).some(key => !PEER_INBOX_KEYS.has(key))) return null;
  const agent = args.agent;
  if (typeof agent !== 'string' || !BUS_LABEL.test(agent)) return null;
  const after = args.after === undefined ? 0 : args.after;
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const limit = args.limit === undefined ? AGENT_BUS_PEER_INBOX_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_PEER_INBOX_LIMIT_MAX) return null;
  const matched = args.matched === undefined ? false : args.matched;
  if (typeof matched !== 'boolean') return null;
  const filters: PeerInboxFilterInput = {};
  for (const key of FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    filters[key] = value;
  }
  // The shared `peers read` grammar is the one validator — run once here
  // against the wall clock purely as the argument gate (relative bounds
  // resolve but are discarded; grammar acceptance never depends on the
  // anchor). The read re-parses the same input against its frozen clock
  // so `15m` binds to the snapshot instant, never to call time. Every
  // grammar refusal — the printable-label bounds, the `with`-requires-`to`
  // pairwise rule, `kind`/`bodyKind` agreement, the closed
  // priority/peerKind/result vocabularies, the `parseClaimKey` claim-key
  // grammar and the since/before/contains
  // grammars — is an argument error before any store read, never a
  // silently empty page or a deferred status verdict.
  if (!parsePeerInboxFilters(filters, Date.now()).ok) return null;
  return { agent, after, limit, matched, filters };
}

/** The bus-root/clock overrides tests inject; the MCP handler passes none —
 * every root stays server-owned under the ashlr home. */
export interface AgentBusPeerInboxOptions {
  /** Fleet root the peer plane's coordination ledger, dispatch journal and
   * bus store resolve under — `agentnetPaths().busRoot` when absent, the
   * same default `busWorkMinePeerCalls` applies. */
  root?: string;
  /** The read's frozen clock — the digest's `now` every sibling work-mine
   * section shares; `Date.now` when absent. */
  now?: () => number;
}

/** One admitted peer envelope the page returns — the `peers read` row shape
 * plus `admittedFor`, the agent's own callsigns the proofs accept it for. */
export interface AgentBusPeerInboxMessage extends PeerInboxMessage {
  /** The sorted subset of the agent's live-enrolled callsigns the admission
   * proofs accept this envelope for — which `PHM_AGENTNET_*` session has it
   * pending. Peer labels are routing data, never authenticated identity. */
  admittedFor: string[];
}

interface AgentBusPeerInboxMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

interface AgentBusPeerInboxCoverage {
  /** The coordination-ledger state — `missing` a verified-absent ledger,
   * `available` read cleanly, `unavailable` the failure that leaves every
   * non-`work.result` admission unprovable (and fails the whole read). */
  coordination?: 'missing' | 'available' | 'unavailable';
  /** The dispatch-journal state — `unavailable` leaves `work.result`
   * admission unprovable: the page still serves ledger-admitted mail and
   * `matched` reports null rather than an undercount. */
  workResults?: 'missing' | 'available' | 'unavailable';
  /** The bus-store state on a served page — `missing` a verified-absent
   * store (a proven-empty page), `available` the tolerant scan's rows. */
  bus?: 'missing' | 'available';
  /** Damaged retained rows the tolerant scan skipped — `messages` and any
   * `matched` count are floors over verified rows when nonzero, never a
   * complete list passed off as one. */
  skipped?: number;
}

export type AgentBusPeerInboxResult = AgentBusPeerInboxMeta & AgentBusPeerInboxCoverage & (
  | {
      status: 'ok';
      /** The agent ref the read resolved — echoed, never widened. */
      agent: string;
      /** The sorted live-enrolled callsigns the page admitted for — the
       * `PHM_AGENTNET_*` sessions that can `peers read` each row; empty is
       * a verified-empty scope (no live binding the agent denotes). */
      callsigns: string[];
      messages: AgentBusPeerInboxMessage[];
      /** The honest resume cursor — `busPageResumeCursor`'s rule: the
       * newest shown row's cursor while unshown matches remain, else the
       * store high-water mark. */
      nextCursor: number;
      /** Present only under `matched: true` — admitted envelopes after
       * `after` the query filters keep; null when the count cannot be
       * proven (unreadable journal or skipped damaged rows). */
      matched?: number | null;
      /** The matched rows beyond the shown page — `matched - messages`,
       * present only alongside `matched` and null with it. */
      omitted?: number | null;
    }
  | {
      status: 'invalid' | 'unavailable';
      /** Why the read could not serve — `peer-inbox-filters-invalid`,
       * `peer-clock-invalid`, `peer-bindings-unavailable`,
       * `peer-ledger-unavailable`, `bus-store-unavailable` or
       * `after-beyond-store-end`. */
      reason: string;
      agent: string;
      callsigns?: string[];
    }
);

/**
 * One admitted peer-mail page for the callsigns `agent`'s identity
 * denotes — the session-free counterpart of `readPeerInbox`'s paged
 * read, sharing its admission proofs (`buildPeerInboxAdmission` +
 * `peerInboxAdmittedCallsigns` over the coordination ledger and dispatch
 * journal `busWorkMinePeerCalls` resolves under the same bus root) and
 * its post-admission filter vocabulary (`parsePeerInboxFilters` +
 * `peerInboxMessageMatches`), so the page can never disagree with
 * `phm agentnet peers read`, `agents bus work mine --peers`,
 * `agents bus status`'s `peerInbox` section or the unified inbox's
 * `peer-inbox` source about what counts as admitted or what a filter
 * means. The callsigns come from the same `busWorkMinePeerCalls` join —
 * the agent's resolved identity labels plus the literal ref selecting
 * live bindings whose `lane` or `callsign` they name — never a session
 * token, so an MCP-connected agent reads exactly the peer mail its
 * enrolled callsigns are admitted for without holding `PHM_AGENTNET_*`.
 * A missing bindings file, an agent denoting no live callsign or a
 * verified-missing bus store is a proven-empty page; an unreadable
 * bindings file, coordination ledger or bus store reports `unavailable`
 * — never an invented empty backlog — while an unreadable journal
 * degrades only the `work.result` half exactly like the sessioned read.
 * Read-only: bindings, ledger, journal, registry and bus store are read
 * through the same canonical readers the peer verbs use and nothing is
 * written, claimed, acked or sent.
 */
export async function readAgentBusPeerInbox(
  args: AgentBusPeerInboxArgs,
  options: AgentBusPeerInboxOptions = {},
): Promise<AgentBusPeerInboxResult> {
  const meta: AgentBusPeerInboxMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  const fail = (status: 'invalid' | 'unavailable', reason: string,
    coverage: AgentBusPeerInboxCoverage & { agent: string; callsigns?: string[] }): AgentBusPeerInboxResult =>
    ({ ...meta, status, reason, ...coverage });

  let nowMs: number;
  try { nowMs = (options.now ?? Date.now)(); }
  catch { return fail('unavailable', 'peer-clock-invalid', { agent: args.agent }); }
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return fail('unavailable', 'peer-clock-invalid', { agent: args.agent });
  }

  // The shared `peers read` filter grammar resolved once against the
  // read's frozen clock — the same parse the CLI runs, so `since`/`before`
  // bounds, the `with`-requires-`to` pairwise refusal, the kind/bodyKind
  // agreement rule and every closed vocabulary can never diverge. A
  // grammar failure is `invalid`, never a silently empty page.
  const query = parsePeerInboxFilters(args.filters, nowMs);
  if (!query.ok) return fail('invalid', 'peer-inbox-filters-invalid', { agent: args.agent });

  // The session-free callsigns join `agents bus work mine --peers` and
  // `agents bus status`'s peerInbox probe share — registry labels plus
  // the literal ref selecting live bindings by lane or callsign. An
  // unreadable bindings file or peer-plane path reports unavailable;
  // a missing file or unmatched agent is a verified-empty scope.
  const calls = busWorkMinePeerCalls(args.agent,
    options.root === undefined ? {} : { root: options.root }, nowMs);
  if (calls.status === 'unavailable') {
    return fail('unavailable', calls.reason, { agent: args.agent });
  }
  const { callsigns, busRoot } = calls;
  const sortedCalls = [...callsigns].sort();

  // A verified-empty scope needs no store read: with no live-enrolled
  // callsign the admission proofs can never accept a row — the ledger
  // groups by `target ∈ callsigns` and the journal proof requires
  // `callsigns.has(to)` — so the page, and a requested `matched` count of
  // exactly 0, are proven by construction rather than by reading stores
  // whose availability cannot change the answer. `nextCursor` stays at
  // `after`: nothing was consumed, so the resume point is where the caller
  // already was — the same verified-empty verdict `readBusWorkMinePeers`
  // gives its peers section.
  if (callsigns.size === 0) {
    return {
      ...meta, status: 'ok', agent: args.agent, callsigns: [],
      messages: [], nextCursor: args.after,
      ...(args.matched ? { matched: 0, omitted: 0 } : {}),
    };
  }

  const ledger = readPeerLedgerRows({ busRoot });
  const journal = readWorkDispatchJournal(busRoot);
  const coordination = ledger.status;
  const workResults = journal.status;
  // The coordination ledger is the admission proof for every non-
  // work.result peer message; unreadable, the admitted set is unprovable,
  // so the read answers unavailable — the verdict `readPeerInbox` and the
  // unified inbox's peer-inbox source give — rather than serving
  // journal-admitted mail alone. An unreadable journal degrades to
  // `workResults` coverage instead: it proves only the work.result half,
  // so the ledger-admitted page stays servable and `matched` stays null.
  if (ledger.status === 'unavailable') {
    return fail('unavailable', 'peer-ledger-unavailable',
      { agent: args.agent, callsigns: sortedCalls, coordination, workResults });
  }

  const admission = buildPeerInboxAdmission({
    callsigns,
    ledgerRows: ledger.rows,
    dispatched: new Map(journal.receipts.map(receipt => [receipt.receiptId, receipt])),
    nowMs,
  });
  const resultBodyJson = (receipt: Parameters<typeof workDispatchResultBody>[0]) =>
    JSON.stringify(workDispatchResultBody(receipt));

  // The tolerant whole-store scan every sibling bus view shares — one
  // damaged retained row is skipped and counted in `skipped` rather than
  // failing the page, so admitted mail that provably arrived still lists
  // while the result stays a floor. `row.envelope` is the unrewritten
  // stored record the send-time digest covers; the emitted envelope
  // carries the remaining TTL every paged bus read reports.
  const scan = scanBusInbox({ root: busRoot, now: () => nowMs });
  if (scan.source === 'unavailable') {
    return fail('unavailable', 'bus-store-unavailable',
      { agent: args.agent, callsigns: sortedCalls, coordination, workResults });
  }
  const bus = scan.source === 'missing' ? 'missing' as const : 'available' as const;
  const highWater = scan.highWater ?? 0;
  if (args.after > highWater) {
    return fail('invalid', 'after-beyond-store-end',
      { agent: args.agent, callsigns: sortedCalls, coordination, workResults, bus, skipped: scan.skipped });
  }

  const messages: AgentBusPeerInboxMessage[] = [];
  let matched = 0;
  let cursor = args.after;
  let completed = true;
  for (const row of scan.rows) {
    if (row.cursor <= args.after) continue;
    const original = row.envelope;
    const admittedFor = peerInboxAdmittedCallsigns(original, row.receivedAt, admission, resultBodyJson);
    if (admittedFor.length === 0) continue;
    const elapsed = Math.max(0, nowMs - row.receivedAt);
    const envelope: BusEnvelope = { ...original, ttl: original.ttl - elapsed };
    const message: AgentBusPeerInboxMessage = { cursor: row.cursor, receivedAt: row.receivedAt, envelope, admittedFor };
    if (!peerInboxMessageMatches(message, query.filters)) continue;
    matched += 1;
    if (messages.length < args.limit) messages.push(message);
    if (!args.matched && messages.length === args.limit) { cursor = row.cursor; completed = false; break; }
  }
  // A scan that reached the store tail resumes on the high-water mark —
  // the same end-of-history settle `scanBusInboxPage` and the channel
  // read report; an early page-full stop keeps the filling row's cursor
  // so the resume never skips or repeats a match.
  if (completed) cursor = highWater;
  const nextCursor = busPageResumeCursor({ nextCursor: cursor,
    ...(args.matched ? { matched } : {}), messages });

  // The matched total is provable only when both admission halves are —
  // an unreadable journal leaves work.result mail unproven, the same
  // verdict `peers read --matched` gives — and the tolerant scan skipped
  // no damaged row that might itself be admitted mail. Anything less
  // reports null: unknown, never an invented count or a silent floor.
  const countProven = workResults !== 'unavailable' && scan.skipped === 0;
  return {
    ...meta, status: 'ok', agent: args.agent, callsigns: sortedCalls,
    coordination, workResults, bus, skipped: scan.skipped,
    messages, nextCursor,
    ...(args.matched ? {
      matched: countProven ? matched : null,
      omitted: countProven ? matched - messages.length : null,
    } : {}),
  };
}

/**
 * Execute one `ashlr_agent_bus_peer_inbox` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * admitted peer-mail page — `invalid` filter/cursor verdicts, a
 * verified-empty scope and every store's own
 * missing/available/unavailable coverage stay themselves rather than an
 * invented empty inbox.
 */
export async function handleAgentBusPeerInboxTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusPeerInboxArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusPeerInbox(parsed);
}
