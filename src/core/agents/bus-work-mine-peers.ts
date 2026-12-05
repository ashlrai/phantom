/**
 * The `peers` section of `agents bus work mine`: peer mail this
 * agent's enrolled callsigns are admitted — the same admission proofs
 * `phm agentnet peers read`, `agents bus status`'s `peerInbox` section and
 * the unified inbox's `peer-inbox` source share through
 * `peer-inbox-admission`, narrowed to the callsigns the agent denotes.
 *
 * The join is the peer binding's own `lane`: an enrolled peer's callsign is
 * bound to the bus lane its session runs as, and bus lane names are agent
 * aliases, so the agent's resolved labels — plus the literal ref — select
 * the live bindings whose `lane` or `callsign` they name. Mail admitted for
 * those callsigns is pending work for this agent exactly like addressed bus
 * mail; an agent denoting no enrolled callsign has a verified-empty section,
 * never an unknown one. Peer `to`/`from` labels are callsigns and mapped
 * topics, not registry agent identities, so the section applies the body,
 * time, citation and band filters every bus read shares — including
 * `thread`, matched through the same `peerBodyThread` rule `phm agentnet
 * peers read --thread` applies (a `note`/`context` body's v2 `thread` or a
 * `peer.message` payload's `threadId`, the label `peers send --thread`
 * stamps) — and leaves the agent-addressed dims (`channel`, `topic`,
 * `from`, `excludeFrom`, `with`) whole — the same "unsupported dims stay
 * unfiltered" rule the `seats` and `forum` sections follow, never a
 * widened or guessed match. `thread` is a body citation, not an address
 * dim, so it filters here exactly like it does on every other
 * work-mine envelope section.
 * Feed-owned body kinds (`work.post`/`work.status`/`work.claim`/
 * `work.release`/`wake`, claimable work and worker-handoff assignments)
 * stay under their own sections, so one pending thing lists once.
 *
 * Read-only like every digest section: the bindings, coordination ledger,
 * dispatch journal and bus store are read through the same canonical
 * readers the peer verbs use, the digest's frozen clock is the read's
 * instant, and a throwing or unverifiable input reports `unavailable`,
 * never an empty backlog passed off as fact. Peer labels are routing data,
 * never authenticated identity; admitted mail grants no execution,
 * dispatch, claim or send authority.
 */
import { lstatSync } from 'node:fs';
import { agentLabels, readAgentRegistry, resolveAgent } from './bus-identity.js';
import {
  busBodyFallbackSummary, busBodyInReplyToMatch, busBodyJobIds, busBodyJobMatch, busBodySummary,
  busReadContainsMatch,
} from './bus-unified.js';
import { busBodyKind, busBodyResultOutcome } from './bus-v2-schema.js';
import type { BusPriority } from '../fleet/bus-envelope.js';
import { isClaimableWork } from '../fleet/bus-envelope.js';
import { isWorkerHandoffBody } from '../fleet/handoff-body.js';
import { scanBusInbox } from '../fleet/bus-inbox.js';
import { agentnetPaths, readPeerBindings } from '../agentnet/slack-identities.js';
import { readPeerLedgerRows } from '../agentnet/peer-ledger.js';
import { peerBodyThread } from '../agentnet/peer-inbox.js';
import { readWorkDispatchJournal, workDispatchResultBody } from '../agentnet/work-dispatch-journal.js';
import {
  buildPeerInboxAdmission, peerInboxAdmittedCallsigns, peerInboxLiveCallsigns,
} from './peer-inbox-admission.js';
import type { BusWorkMineOptions } from './bus-work-mine.js';

/** Peer mail items a digest shows, newest receipt first; `matched` keeps the true total. */
const WORK_MINE_PEERS_MAX = 20;
/** Display clip for one peer-mail summary; the digest carries no raw body. */
const WORK_MINE_PEER_SUMMARY_MAX = 200;

/** One admitted peer envelope the agent's callsigns provably receive. */
export interface BusWorkMinePeerItem {
  /** Bus envelope wire id — `agents bus show <id>` resolves it without a peer session. */
  id: string;
  /** Sender callsign — a peer label, never an authenticated identity. */
  from: string;
  /** Recipient label — the addressed callsign or mapped topic. */
  to: string;
  priority: BusPriority;
  /** Receipt instant, epoch ms — the `since`/`before` match field. */
  receivedAt: number;
  /** Receipt instant plus envelope TTL, epoch ms; null when the sum leaves the safe Date range — unknown, never an invalid timestamp. */
  expiresAt: number | null;
  /** Scrubbed one-line body summary — never the raw body. */
  summary: string;
  /** The agent's own callsigns the admission proofs accept this envelope for, sorted — which `PHM_AGENTNET_*` session has it pending. */
  admittedFor: string[];
  /** Job ids the body provably cites (`busBodyJobMatch`) — empty on peer.message mail that names none. */
  jobIds: string[];
}

export type BusWorkMinePeers =
  | { status: 'ok'; matched: number; items: BusWorkMinePeerItem[]; truncated: boolean; skipped: number }
  | { status: 'unavailable'; reason: string };

/** Body kinds the bus/work-feed projection already owns — an admitted peer
 * envelope carrying one lists under that source, so the section drops the
 * covered kinds exactly like the unified inbox's peer-inbox items do. */
const PEER_SECTION_FEED_KINDS: ReadonlySet<string> = new Set(
  ['work.post', 'work.status', 'work.claim', 'work.release', 'wake']);

const clipSummary = (text: string): string =>
  text.length > WORK_MINE_PEER_SUMMARY_MAX ? `${text.slice(0, WORK_MINE_PEER_SUMMARY_MAX - 1)}…` : text;

/**
 * The `peers` section alone: resolves the agent's identity labels exactly
 * as the synchronous sections do — the literal ref or any label of the
 * resolved identity, never widened on an unreadable registry — then keeps
 * the live peer bindings whose `lane` or `callsign` those labels name. A
 * missing bindings file is a verified-empty peer plane; an unreadable one,
 * ledger, journal or bus store reports `unavailable`, never an invented
 * empty backlog. The bus scan's `skipped` count rides the ok result so a
 * partially damaged store never passes as complete coverage.
 */
export function readBusWorkMinePeers(agent: string, options: BusWorkMineOptions = {}): BusWorkMinePeers {
  const unavailable = (reason: string): BusWorkMinePeers => ({ status: 'unavailable', reason });
  const nowMs = (options.now ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable('peer-clock-invalid');

  // The agent's denoted labels: every label of the resolved identity plus
  // the literal ref, so a callsign or lane registered under any spelling —
  // or the ref itself — selects the same bindings. An unresolvable ref or
  // unreadable registry keeps exact-label matching, never a widened join.
  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const labels = identity === undefined ? [agent] : [...agentLabels(identity), agent];
  const denoted = new Set(labels);

  // The peer plane is host-enrolled and never relocated by the bus `root`
  // override: bindings resolve through `agentnetPaths()` exactly like the
  // peer verbs, while the coordination ledger, dispatch journal and bus
  // store the admissions prove against live under the digest's own fleet
  // root — the same `<root>/agentnet/` layout `readPeerLedgerRows`,
  // `readWorkDispatchJournal` and `scanBusInbox` read.
  let bindingsPath: string;
  try { bindingsPath = agentnetPaths().bindings; }
  catch { return unavailable('peer-bindings-unavailable'); }
  try { lstatSync(bindingsPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 };
    }
    return unavailable('peer-bindings-unavailable');
  }
  let bindings;
  try { bindings = readPeerBindings(bindingsPath); }
  catch { return unavailable('peer-bindings-unavailable'); }
  // A binding belongs to this agent when its bus lane or its callsign is a
  // label the agent denotes; only live bindings hold admitted mail.
  const mine = bindings.filter(binding => denoted.has(binding.lane) || denoted.has(binding.callsign));
  const callsigns = peerInboxLiveCallsigns(mine, nowMs);
  if (callsigns.size === 0) {
    return { status: 'ok', matched: 0, items: [], truncated: false, skipped: 0 };
  }

  // The journal reader takes a resolved root where the ledger and inbox
  // scans default their own; resolve once through `agentnetPaths().busRoot`
  // — the same `<realHome>/.ashlr/fleet` bus-status's peer-dispatch probe
  // uses — so all three admission inputs provably read one store.
  let busRoot: string;
  try { busRoot = options.root ?? agentnetPaths().busRoot; }
  catch { return unavailable('peer-home-unavailable'); }
  const ledger = readPeerLedgerRows({ busRoot });
  if (ledger.status === 'unavailable') return unavailable('peer-ledger-unavailable');
  const journal = readWorkDispatchJournal(busRoot);
  if (journal.status === 'unavailable') return unavailable('peer-dispatch-journal-unavailable');

  const admission = buildPeerInboxAdmission({
    callsigns,
    ledgerRows: ledger.rows,
    dispatched: new Map(journal.receipts.map(receipt => [receipt.receiptId, receipt])),
    nowMs,
  });
  const resultBodyJson = (receipt: Parameters<typeof workDispatchResultBody>[0]) =>
    JSON.stringify(workDispatchResultBody(receipt));
  const scan = scanBusInbox({ root: busRoot, now: () => nowMs });
  if (scan.source === 'unavailable') return unavailable('bus-store-unavailable');
  if (scan.source === 'missing') {
    return { status: 'ok', matched: 0, items: [], truncated: false, skipped: scan.skipped };
  }

  const containsNeedle = options.contains === undefined ? undefined
    : options.contains.toLowerCase().replace(/\s+/g, ' ').trim();
  const admitted: BusWorkMinePeerItem[] = [];
  for (const row of scan.rows) {
    const original = row.envelope;
    const forAgent = peerInboxAdmittedCallsigns(original, row.receivedAt, admission, resultBodyJson);
    if (forAgent.length === 0) continue;
    const body = original.body;
    const kind = busBodyKind(body);
    if (isClaimableWork(body) || isWorkerHandoffBody(body) ||
        (kind !== null && PEER_SECTION_FEED_KINDS.has(kind))) continue;
    if (options.job !== undefined && !busBodyJobMatch(body, options.job)) continue;
    if (options.id !== undefined && original.id !== options.id) continue;
    if (options.inReplyTo !== undefined && !busBodyInReplyToMatch(body, options.inReplyTo)) continue;
    if (options.bodyKind !== undefined && kind !== options.bodyKind) continue;
    if (options.result !== undefined && busBodyResultOutcome(body) !== options.result) continue;
    // `--thread` matches the peer-aware label `peers read --thread` applies —
    // a note/context body's v2 `thread` or a peer.message payload's
    // `threadId` — never the bus-only `busBodyThread`, which would miss the
    // peer.message stamp and disagree with the peer read it complements.
    if (options.thread !== undefined && peerBodyThread(body) !== options.thread) continue;
    if (options.since !== undefined && row.receivedAt < options.since) continue;
    if (options.before !== undefined && row.receivedAt >= options.before) continue;
    if (options.priority !== undefined && original.priority !== options.priority) continue;
    // --contains matches the shared unclipped summary haystack every other
    // bus-envelope section applies — never the 200-char display clip, which
    // would hide a needle a long note/context, kindless-text or fallback
    // body carries past it while `inbox`, `next` and the thread sections
    // still find it.
    if (containsNeedle !== undefined && containsNeedle !== '' &&
        !busReadContainsMatch(body, containsNeedle)) continue;
    const summary = clipSummary(busBodySummary(body) ?? busBodyFallbackSummary(body));
    const expiry = row.receivedAt + original.ttl;
    admitted.push({
      id: original.id, from: original.from, to: original.to, priority: original.priority,
      receivedAt: row.receivedAt,
      expiresAt: Number.isSafeInteger(expiry) && expiry <= 8_640_000_000_000_000 ? expiry : null,
      summary, admittedFor: forAgent, jobIds: busBodyJobIds(body).sort(),
    });
  }
  admitted.sort((a, b) => b.receivedAt - a.receivedAt || a.id.localeCompare(b.id));
  const items = admitted.slice(0, WORK_MINE_PEERS_MAX);
  return { status: 'ok', matched: admitted.length, items,
    truncated: admitted.length > items.length, skipped: scan.skipped };
}
